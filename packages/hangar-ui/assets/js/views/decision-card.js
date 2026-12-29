/**
 * One decision card, everywhere a decision is shown: what is asked, in which harness,
 * which run asked (an object link), the full input when the caller may read it, the
 * places it acts on, what it supersedes, who may decide, what it is bound to, its
 * deadline and fallback, its state in words, and who decided it, in the server's own
 * words (`decidedByText`), shown as they are. The client never composes "decided by".
 *
 * A request for the settings of a new harness lists each one, as it would be and as it is
 * now, and offers Grant only where they are shown.
 *
 * Choosing sends the decision's binding digest as `expect`: a 412 says "This changed
 * since you opened it" with the record as it is now, and `already_decided` says who
 * decided and through which door. Any other refusal is the server's sentence. Once it is
 * decided, the card is read again and drawn as it is now, in the same place, with focus on
 * the sentence that says what came of it. A one-key choice only arms its button; Enter confirms.
 *
 * `decisionCardModel` is pure; `renderDecisionCard` builds DOM with `el` only.
 */

import { el } from "../dom.js";
import { hrefFleet, hrefHarness } from "../router.js";
import { announce } from "../ui/live.js";
import { call, createAction } from "../v1.js";

/** A decision's state, in words. */
export const DECISION_STATE_WORDS = Object.freeze({
  pending: "Waiting",
  granted: "Granted",
  denied: "Denied",
  expired: "Expired",
  superseded: "Superseded",
  consumed: "Used",
});

/** The door a decision came through, in words. */
const DOOR_WORDS = Object.freeze({
  home: "in Home",
  cli: "from the command line",
  slack: "in Slack",
  sdk: "through the API",
  github: "on GitHub",
  resident: "by the harness's resident",
  system: "by Home",
});

const CLASS_WORDS = Object.freeze({
  operator: "Needs an Operator",
  maintainer: "Needs a Maintainer",
  owner: "Needs an Owner",
});

const FALLBACK_WORDS = Object.freeze({
  deny: "If no one answers in time, it is denied.",
  "carry-on": "If no one answers in time, it carries on with other work.",
  grant: "If no one answers in time, it goes ahead.",
});

const KIND_WORDS = Object.freeze({
  "deploy-quorum": "Vote on a deployment",
  merge: "Merge",
  rollout: "Roll out",
  "change-adoption": "Adopt a change",
  "standing-rule-proposal": "Allow it from now on",
  "agreement-approval": "Approve what this harness may do",
});

const text = (value) => (typeof value === "string" && value !== "" ? value : null);

/**
 * What stands for text withheld because a conversation used private profile notes, as an
 * answer's `hidden` says; `null` when it does not. `waits` says it can still be decided. Pure.
 */
export function privateNotesWords(hidden, waits) {
  if (!Array.isArray(hidden) || !hidden.includes("people")) return null;
  const words = "Used private profile notes, so what it sent is hidden.";
  return waits ? `${words} It can still be allowed or refused.` : words;
}

/** A deadline as a person reads it: `14 Nov, 14:00`. Pure. */
export function deadlineWords(iso) {
  const at = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(at)) return "its deadline";
  return new Date(at).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const strings = (value) => (Array.isArray(value) ? value.map(String) : []);

/** Each row of an agreement by its label, for who is not shown what the rows say. */
const SETTING_LABELS = Object.freeze({
  preset: "How much it does on its own",
  publish: "Open pull requests and post updates",
  checks: "Checks before a pull request",
  "local-checks": "Where the checks run",
  budget: "Spending limit",
  schedule: "When it runs on its own",
  tools: "Tools",
  intent: "What it is for",
});

/** A setting by its label; one kept as the spec has it, by where it is. Pure. */
export function settingLabel(id) {
  if (Object.hasOwn(SETTING_LABELS, id)) return SETTING_LABELS[id];
  return `A setting kept as written (${String(id).replace(/^as-written:/, "")})`;
}

/**
 * What a request for settings asks: each setting as it would be beside what it is now, to
 * who may decide it, or why they are not shown. Everyone else reads which settings. Pure.
 */
function settingsAsked(subject, state) {
  const asked = subject && typeof subject === "object" ? subject : {};
  const open = state === "pending" || state === "granted";
  const crs = text(asked.crs);
  const stale = text(asked.outOfDate);
  const shown = stale === null && Array.isArray(asked.settings) ? asked.settings : null;
  return {
    labels: strings(asked.rows).map(settingLabel),
    settings:
      shown?.map((s) => ({
        label: String(s.label ?? settingLabel(s.id)),
        consequence: String(s.consequence ?? ""),
        before: String(s.beforeConsequence ?? ""),
        details: strings(s.details),
        beforeDetails: strings(s.beforeDetails),
      })) ?? null,
    note:
      !open || shown !== null
        ? null
        : stale !== null
          ? `Out of date, so it cannot be granted. ${stale}`
          : (text(asked.settingsUnavailable) ?? "The owner sees each value."),
    /** Only someone who may decide it is told that it is out of date or cannot be read. */
    decides:
      asked.undecidable !== true &&
      (shown !== null || stale !== null || text(asked.settingsUnavailable) !== null),
    setupHref: crs === null ? null : hrefFleet("harnesses", "new", { session: crs }),
  };
}

/**
 * What may be answered. Settings are granted only where they are shown, and an owner's grant
 * that was not written yet is granted again to write them; a deployment's vote is cast in
 * the inbox. One that nobody can decide now offers neither.
 */
function choicesOf(kind, state, asked) {
  if (asked !== null) {
    if (!asked.decides) return [];
    return [
      ...(asked.settings !== null && (state === "pending" || state === "granted") ? ["grant"] : []),
      ...(state === "pending" ? ["deny"] : []),
    ];
  }
  return state === "pending" && kind !== "deploy-quorum" ? ["grant", "deny"] : [];
}

/** The card's model. Pure: no DOM, no clock but `nowMs`. */
export function decisionCardModel(decision, nowMs = Date.now()) {
  const d = decision && typeof decision === "object" ? decision : {};
  const harness = text(d.harness);
  const id = text(d.id) ?? "";
  const ref = text(d.ref) ?? (harness !== null ? `${harness}/decision/${id}` : null);
  const state = text(d.state) ?? "pending";
  const tool = text(d.toolName);
  const kind = text(d.kind);
  const title =
    tool !== null
      ? `Approve or deny: ${tool}`
      : kind !== null && Object.hasOwn(KIND_WORDS, kind)
        ? KIND_WORDS[kind]
        : "A decision";
  const runId = text(d.runId);
  const places = Array.isArray(d.places) ? d.places.filter((p) => p && typeof p === "object") : [];
  const supersedes = d.supersedes && typeof d.supersedes === "object" ? d.supersedes : null;
  const expires = Date.parse(String(d.expiresAt ?? ""));
  const asked = kind === "agreement-approval" ? settingsAsked(d.subject, state) : null;
  const bound =
    typeof d.bindingDigest === "string" && d.bindingDigest !== ""
      ? "Bound to this run and this spec revision"
      : tool !== null
        ? "Resource version not bound"
        : null;
  return {
    id,
    ref,
    harness,
    title,
    state,
    stateWords:
      kind === "agreement-approval" && state === "granted"
        ? "Granted, not written yet"
        : (DECISION_STATE_WORDS[state] ?? state),
    pending: state === "pending",
    runHref: runId !== null && harness !== null ? `#/i/${harness}/run/${runId}` : null,
    runId,
    input:
      d.inputWithheld === true
        ? {
            shown: false,
            note:
              privateNotesWords(d.hidden, state === "pending") ??
              "You may not read this harness's content, so the input is hidden.",
          }
        : Object.hasOwn(d, "input")
          ? { shown: true, value: d.input }
          : null,
    places,
    supersedes,
    classNeeded: CLASS_WORDS[text(d.requiredClass) ?? ""] ?? null,
    asked,
    binding: asked !== null ? "For the settings as they were chosen." : bound,
    deadline: Number.isFinite(expires) ? new Date(expires).toISOString() : null,
    overdue:
      d.overdue === true || (Number.isFinite(expires) && expires <= nowMs && state === "pending"),
    fallback: FALLBACK_WORDS[text(d.fallback) ?? text(d.ifUnanswered) ?? ""] ?? null,
    // The server's words, shown as they are.
    decidedByText: text(d.decidedByText),
    door: DOOR_WORDS[text(d.decidedVia) ?? ""] ?? null,
    decidedAt: text(d.decidedAt),
    expect: text(d.bindingDigest),
    // A deployment's vote is cast on its own item in the inbox, where its version and
    // environment are shown: this card links there and offers no choice of its own.
    choices: choicesOf(kind, state, asked),
    voteHref:
      kind === "deploy-quorum" && state === "pending" && harness !== null
        ? `#/home/needs-you?harness=${encodeURIComponent(harness)}&kind=deploy-approval`
        : null,
  };
}

/** What a refused choice says, from the API's answer. Pure. */
export function choiceRefusalWords(answer) {
  const error = answer?.error ?? {};
  if (answer?.status === 412 && error.reason !== "expired") {
    return "This changed since you opened it.";
  }
  if (error.code === "already_decided") {
    const current = error.current && typeof error.current === "object" ? error.current : {};
    const who = text(current.decidedByText);
    const door = DOOR_WORDS[text(current.surface) ?? ""] ?? null;
    return [
      "Someone already decided this.",
      ...(who !== null ? [`${who}.`] : []),
      ...(door !== null ? [`It was decided ${door}.`] : []),
    ].join(" ");
  }
  return typeof error.message === "string" ? error.message : "That choice was not made.";
}

/**
 * Send one choice: one action, so a retry sends the same key. Answers the API's answer.
 * `deps.createAction` is injected by a test.
 */
export function chooseDecision(model, choice, deps = { createAction }) {
  const action = deps.createAction("decisions.resolve", {
    params: { ref: model.ref ?? "" },
    body: { choice, ...(model.expect !== null ? { expect: model.expect } : {}) },
  });
  return action.run();
}

const CHOICE_LABEL = Object.freeze({ grant: "Grant", deny: "Deny" });

/**
 * What an accepted choice came to, from the decision's model as it is now (`null` when it
 * could not be read). Settings are saved once their grant is used. Pure.
 */
export function choiceMadeWords(choice, now) {
  if (choice === "deny") return "Denied.";
  if (now === null || now.asked === null) return "Granted.";
  return now.state === "consumed"
    ? "Granted. The settings are saved."
    : "Granted. The settings are not saved yet.";
}

/**
 * Whether a refusal says that the card shows what is no longer so. A grant that could not be
 * written is kept, so it can be granted again and not refused.
 */
const outdated = (answer) =>
  answer.status === 412 ||
  answer.error?.code === "already_decided" ||
  answer.error?.reason === "not_written";

/** The settings a request asks for, with their raw values under Technical details. */
function settingsNodes(asked) {
  const lines = (title, rows) =>
    rows.length === 0
      ? null
      : el("li", null, [
          `${title}: `,
          el(
            "ul",
            null,
            rows.map((row) => el("li", null, [el("code", { text: row })])),
          ),
        ]);
  const raw = (asked.settings ?? []).flatMap((s) => [
    lines(s.label, s.details),
    lines(`${s.label}, now`, s.beforeDetails),
  ]);
  return [
    el(
      "ul",
      { class: "decision-settings", "aria-label": "What it asks for" },
      asked.settings !== null
        ? asked.settings.map((s) =>
            el("li", null, [
              el("strong", { text: `${s.label}: ` }),
              s.consequence,
              el("p", { class: "muted", text: `Now: ${s.before}` }),
            ]),
          )
        : asked.labels.map((label) => el("li", { text: label })),
    ),
    asked.note === null ? null : el("p", { text: asked.note }),
    raw.some((node) => node !== null)
      ? el("details", null, [el("summary", { text: "Technical details" }), el("ul", null, raw)])
      : null,
    asked.setupHref === null
      ? null
      : el("p", null, [el("a", { href: asked.setupHref, text: "Open the setup" })]),
  ];
}

/**
 * The card, built with `el` only. `opts.onDecided(answer)` hears each answer, and
 * `opts.deps` stands in for the API in a test.
 */
export function renderDecisionCard(decision, opts = {}) {
  return drawCard(decision, opts).card;
}

/** One card with the line that says what came of a choice, which starts with `said`. */
function drawCard(decision, opts, said = "") {
  const model = decisionCardModel(decision, opts.nowMs ?? Date.now());
  const deps = { createAction, call, announce, ...opts.deps };
  const status = el("p", {
    class: "decision-status",
    role: "status",
    "aria-live": "polite",
    tabindex: "-1",
    text: said,
  });
  let sending = false;
  const choose = async (choice) => {
    if (sending) return;
    sending = true;
    status.textContent = "Sending…";
    const answer = await chooseDecision(model, choice, deps);
    const refusal = answer.ok ? null : choiceRefusalWords(answer);
    if (answer.ok || outdated(answer)) await redraw(choice, answer, refusal);
    else status.textContent = refusal;
    sending = false;
    opts.onDecided?.(answer);
  };
  /** Draw the decision as it is now in this card's place, and say what came of the choice. */
  const redraw = async (choice, answer, refusal) => {
    const one = await deps.call("decisions.get", { params: { ref: model.ref ?? "" } });
    const now = one.ok ? one.body : null;
    const words =
      refusal ?? choiceMadeWords(choice, now === null ? null : decisionCardModel(now, opts.nowMs));
    status.textContent = words;
    const on = document.activeElement;
    const here = on === null || on === document.body || card.contains(on);
    let line = status;
    if (now !== null) {
      const next = drawCard(now, opts, words);
      card.replaceWith(next.card);
      line = next.status;
    } else if (answer.ok || answer.error?.code === "already_decided") {
      // It is decided, so nothing here can be pressed again.
      for (const { button } of buttons) button.remove();
    }
    if (here) line.focus();
    else deps.announce(words);
  };
  let armed = null;
  const buttons = model.choices.map((choice) => {
    const button = el("button", {
      class: `btn ${choice === "grant" ? "btn-primary" : "btn-danger"}`,
      type: "button",
      text: CHOICE_LABEL[choice] ?? choice,
      onClick: () => void choose(choice),
    });
    return { choice, button };
  });
  const card = el("article", { class: "card decision-card", "aria-label": model.title }, [
    el("div", { class: "decision-head" }, [
      el("h3", { class: "decision-title", text: model.title }),
      el("span", { class: "chip", text: model.stateWords }),
      model.harness !== null
        ? el("a", { href: hrefHarness(model.harness), text: opts.harnessName ?? model.harness })
        : null,
    ]),
    model.runHref !== null
      ? el("p", null, [
          el("span", { text: "Asked by run " }),
          el("a", { class: "mono", href: model.runHref, text: model.runId }),
        ])
      : null,
    ...(model.asked === null ? [] : settingsNodes(model.asked)),
    model.input === null
      ? null
      : model.input.shown
        ? el("pre", {
            class: "json decision-input",
            tabindex: "0",
            text: JSON.stringify(model.input.value, null, 2),
          })
        : el("p", { class: "muted", text: model.input.note }),
    model.places.length > 0
      ? el(
          "ul",
          { class: "decision-places", "aria-label": "Where it acts" },
          model.places.map((place) =>
            el("li", {
              class: "mono",
              text: String(place.path ?? place.target ?? place.ref ?? JSON.stringify(place)),
            }),
          ),
        )
      : null,
    model.supersedes !== null
      ? el("p", {
          class: "muted",
          text: `It takes the place of ${String(model.supersedes.id ?? "an earlier request")}.`,
        })
      : null,
    model.classNeeded !== null ? el("p", { class: "muted", text: model.classNeeded }) : null,
    model.binding !== null ? el("p", { class: "muted", text: model.binding }) : null,
    model.deadline !== null && model.pending
      ? el("p", {
          class: "muted",
          text: `${model.overdue ? "Past its deadline of" : "Answer by"} ${deadlineWords(model.deadline)}`,
        })
      : null,
    model.fallback !== null && model.pending
      ? el("p", { class: "muted", text: model.fallback })
      : null,
    model.decidedByText !== null
      ? el("p", { class: "decision-decided-by", text: model.decidedByText })
      : null,
    model.door !== null && !model.pending
      ? el("p", { class: "muted", text: `Decided ${model.door}.` })
      : null,
    buttons.length > 0
      ? el(
          "div",
          { class: "inbox-actions" },
          buttons.map((b) => b.button),
        )
      : null,
    model.voteHref !== null
      ? el("p", null, [el("a", { href: model.voteHref, text: "Vote in the inbox" })])
      : null,
    status,
  ]);
  // A one-key choice arms its button; Enter confirms the armed one.
  card.addEventListener?.("keydown", (event) => {
    if (opts.singleKeys === false) return;
    const key = String(event.key ?? "").toLowerCase();
    const pick = key === "g" ? "grant" : key === "d" ? "deny" : null;
    if (pick !== null && model.choices.includes(pick)) {
      armed = pick;
      buttons.find((b) => b.choice === pick)?.button.focus?.();
      status.textContent = `${CHOICE_LABEL[pick]}? Press Enter to confirm.`;
      event.preventDefault?.();
    } else if (
      key === "enter" &&
      armed !== null &&
      event.target === buttons.find((b) => b.choice === armed)?.button
    ) {
      armed = null;
    }
  });
  return { card, status };
}
