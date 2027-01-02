/**
 * HM-198's console half — Settings: Readability (this device's text size,
 * density, motion, contrast, shortcuts and theme), signing this browser out,
 * notification rules (HM-183) and read-only mode (HM-187). Plugins have
 * their own page (`views/plugins.js`).
 *
 * Two deliberate choices show up here as UI:
 *
 *   - Every rule ships OFF except parked approvals, and the screen says so,
 *     because a product that decides what deserves to interrupt you is a
 *     product you stop trusting.
 *   - The read-only toggle is labelled with what it actually protects. It
 *     prevents accidents during a demo; signing in is the security
 *     boundary. Claiming more would be a lie a screen-share could disprove.
 *
 * This screen does NOT read `GET /api/notifications` itself. That GET is the
 * rules evaluation (HM-183), so a second caller consumes deliveries the app's
 * poll would otherwise have toasted — the state comes from the one shared
 * poll in `notify.js`, and the PUT's answer is folded back into it.
 */

import { api } from "../api.js";
import { readAssistant } from "../assistant/ask.js";
import { providerWords, stateWords } from "../assistant/model.js";
import { clear, copyBtn, dot, el, emptyState, scrollRegion, skeleton, toast } from "../dom.js";
import { notifications } from "../notify.js";
import {
  applyPrefs,
  applyTheme,
  readPrefs,
  readTheme,
  takeFocusRequest,
  writePrefs,
  writeTheme,
} from "../prefs.js";
import { hrefFleet, hrefHarness } from "../router.js";
import { signOut } from "../sign-in.js";
import { fmtRelativeTime } from "../util.js";
import { createAction, call as v1Call, wasMade, whyNotMade } from "../v1.js";
import { renderYourAccess } from "./access.js";
import { assistantActionsCard } from "./assistant-actions.js";
import { HOME_WIDE, writeTwin } from "./control.js";

/** kind → the sentence the rule row shows. Mirrors the server's KIND_LABELS;
 *  an unknown kind falls back to its slug rather than disappearing. */
const KIND_LABELS = {
  "approval-parked": "an approval is parked on a human",
  "exit-30": "a run exited 30 (policy refusal)",
  "exit-31": "a run exited 31 (provider funding)",
  "exit-33": "a run exited 33 (unrecoverable config)",
  "eval-gate-failed": "an eval gate failed against its baseline",
  "incident-opened": "an incident was opened",
  "dream-overdue": "a dream is overdue by more than two windows",
  "budget-80": "spend passed 80% of the declared budget",
  "crash-looping": "a daemon is crash-looping",
  "credential-probe-failed": "a credential probe failed",
};

/** What a held notice is, when no rule has a word for it: never the slug it is kept under. */
const HELD_WORDS = {
  digest: "your daily summary",
  "runs-unreadable": "a harness's run records or spec cannot be read",
};

const SINKS = ["in-app", "os", "webhook"];

/** Each sink in the words a person reads. */
const SINK_WORDS = {
  "in-app": "In Home",
  os: "This computer",
  webhook: "Home's webhook (shared)",
  email: "Email",
  slack: "Slack",
};

/** Where a test went, as the end of a sentence. */
const SENT_TO = {
  "in-app": "your list in Home",
  os: "this computer",
  webhook: "Home's webhook",
  email: "your email",
  slack: "Slack",
};

/** Why an event did not notify — the sentence beside the reason slug. */
const SUPPRESSED_REASONS = {
  "rule-off": "the rule is off",
  "group-muted": "the harness is in a muted group",
  "quiet-hours": "held until quiet hours end",
  "already-delivered": "already sent to you",
  "harness-off": "you turned notices from this harness off",
  "sink-unavailable": "no sink this manager can deliver on was selected",
};

/** The legacy kinds a person is asked about as "a decision needs me"; the rest break. */
const DECISION_KINDS = ["approval-parked"];

/** Quiet days, as the schedule names them, with the word a person reads. */
const DAYS = [
  ["mon", "Mon"],
  ["tue", "Tue"],
  ["wed", "Wed"],
  ["thu", "Thu"],
  ["fri", "Fri"],
  ["sat", "Sat"],
  ["sun", "Sun"],
];

/** A harness's notices for one person: every one, only in the daily summary, or none. */
const HARNESS_CHOICES = [
  ["all", "all"],
  ["digest", "summary only"],
  ["off", "off"],
];

/**
 * Readability (`#/settings/readability`). The first-run card's Adjust lands
 * here, with focus on the current choice.
 */
export async function renderReadabilitySettings(root) {
  const readability = readabilityCard();
  clear(root).appendChild(readability);
  if (takeFocusRequest("readability")) {
    const first = readability.querySelector("input:checked") ?? readability.querySelector("input");
    if (first instanceof HTMLElement) first.focus();
  }
}

/**
 * Notifications (`#/settings/notifications`): your own preferences, then Home's rules,
 * both from the shared poll.
 */
export async function renderNotificationSettings(root) {
  clear(root).appendChild(skeleton(6));
  const [notifRes, groupsRes, fleetRes] = await Promise.allSettled([
    // The shared poll's state — never a second GET of the notifications from here.
    notifications.current(),
    api.groups(),
    api.harnesses(),
  ]);
  clear(root);
  for (const card of notificationCards(
    settled(notifRes),
    settled(groupsRes),
    settled(fleetRes),
    () => renderNotificationSettings(root),
  )) {
    root.appendChild(card);
  }
}

/**
 * Both notification cards from one poll payload: yours, then Home's. What is saved on
 * Home's card reaches yours too, since your boxes show Home's rules where you set nothing.
 * Exported for the unit tests.
 */
export function notificationCards(state, groupsPayload, fleetPayload, reload) {
  const yours = yourNotificationsCard(state, fleetPayload, reload);
  return [yours.card, notificationCard(state, groupsPayload, yours.takeStored)];
}

/**
 * Home settings (`#/settings/home`): read-only mode, the model Home asks, and, where this
 * release has them, its assistant and what that may carry out. Plugins have their own page.
 */
export async function renderHomeSettings(root) {
  clear(root).appendChild(skeleton(6));
  const [readOnlyRes, catalog, status, me] = await Promise.all([
    Promise.allSettled([api.readOnly()]),
    v1Call("creation.catalog"),
    readAssistant({ call: v1Call }),
    v1Call("me.get"),
  ]);
  clear(root);
  root.appendChild(readOnlyCard(settled(readOnlyRes[0])));
  root.appendChild(modelCard(catalog));
  if (status !== null && status.state !== "unavailable") {
    const manages = me.ok === true && me.body?.can?.["home.settings.manage"] === true;
    root.appendChild(assistantCard(status, manages));
    if (status.actsReleased === true) root.appendChild(await assistantActionsCard());
  }
}

/** What the switch does, naming who the questions go to. Pure. */
export function assistantConsent(provider) {
  return `Let members ask questions about what they're viewing. Questions and the records shown with them are sent to ${providerWords(provider)}. Nothing is sent to CrewHaus.`;
}

/** The assistant's state for whoever can change it here: what to do, not whom to ask. Pure. */
function ownerWords(status) {
  if (status.state === "off") return { text: "The assistant is off." };
  if (status.state === "provider-changed") {
    return { text: "Home's model provider changed. Turn the assistant on again to use it." };
  }
  return stateWords(status);
}

/**
 * The assistant's card: its state in words for everyone; the switch and the daily limits for
 * who manages Home's settings. Turning it on sends the provider the switch named, so
 * another one is never agreed to unseen. Exported for the unit tests.
 */
export function assistantCard(status, manages, deps = { createAction, readAssistant }) {
  const card = el("section", { class: "card assistant-card" });
  const said = el("p", { class: "muted", role: "status", "aria-live": "polite", tabindex: "-1" });
  const draw = (now) => {
    const words = manages ? ownerWords(now) : stateWords(now);
    const on = now.state === "on" || now.state === "no-credential";
    const provider = typeof now.provider === "string" ? now.provider : null;
    // `keeps`: a refusal leaves the form, and what was typed in it, as it is.
    const send = async (body, control, { keeps = false } = {}) => {
      control.disabled = true;
      said.textContent = "Saving…";
      const answer = await deps.createAction("assistant.settings.set", { body }).run();
      const made = wasMade(answer);
      if (!made && keeps) {
        control.disabled = false;
        said.textContent = whyNotMade(answer) ?? "Not saved.";
        said.focus();
        return;
      }
      const next = await deps.readAssistant();
      draw(next ?? now);
      said.textContent = made ? "Saved." : (whyNotMade(answer) ?? "Not saved.");
      said.focus();
    };
    const parts = [
      el("h2", { class: "card-title", text: "Assistant" }),
      el("p", { text: words === null ? "The assistant is on." : words.text }),
    ];
    if (words?.command !== undefined && manages) {
      parts.push(
        el("div", { class: "twin" }, [
          el("code", { class: "twin-cmd", tabindex: "0", text: words.command }),
          copyBtn(words.command),
        ]),
      );
    }
    if (manages && provider !== null) {
      parts.push(el("p", { class: "muted", text: assistantConsent(provider) }));
      const toggle = el("button", {
        class: on ? "btn" : "btn btn-primary",
        type: "button",
        text: on ? "Turn the assistant off" : "Turn the assistant on",
        onClick: () => void send(on ? { enabled: false } : { enabled: true, provider }, toggle),
      });
      parts.push(el("div", { class: "editor-actions" }, [toggle]));
      if (on) parts.push(limitsForm(now.caps ?? {}, send));
    }
    card.replaceChildren(...parts, said);
  };
  draw(status);
  return card;
}

/** The two daily limits, for each member. */
function limitsForm(caps, send) {
  const usd = el("input", {
    class: "input",
    id: "assistant-cap-usd",
    type: "number",
    min: "0.01",
    max: "100",
    step: "0.01",
    required: true,
    value: String(caps.dailyCapUsd ?? 1),
  });
  const answers = el("input", {
    class: "input",
    id: "assistant-cap-answers",
    type: "number",
    min: "1",
    max: "500",
    step: "1",
    required: true,
    value: String(caps.dailyCapAnswers ?? 20),
  });
  const save = el("button", { class: "btn", type: "submit", text: "Save limits" });
  const form = el("form", { class: "assistant-limits" }, [
    el("div", { class: "field" }, [
      el("label", {
        for: "assistant-cap-usd",
        text: "Daily limit for each member (US dollars)",
      }),
      usd,
    ]),
    el("div", { class: "field" }, [
      el("label", {
        for: "assistant-cap-answers",
        text: "Daily limit for each member, in answers, when the cost is unknown",
      }),
      answers,
    ]),
    save,
  ]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const limits = { dailyCapUsd: Number(usd.value), dailyCapAnswers: Number(answers.value) };
    void send(limits, save, { keeps: true });
  });
  return form;
}

/**
 * What the model card says: the model's name and how the owner changes it, never the key
 * and never where it is kept. Exported for the unit tests. Pure.
 */
export function modelLines(answer) {
  if (answer?.ok !== true) return { text: "Home could not say which model it uses.", note: null };
  const r = answer.body?.reflection ?? {};
  return {
    text: typeof r.model === "string" ? r.model : "No model is set.",
    note: typeof r.reason === "string" ? r.reason : null,
  };
}

/** Read only here: naming where a key is kept is the owner's, from the terminal. */
function modelCard(answer) {
  const { text, note } = modelLines(answer);
  const command = "crewhaus create model set <model>";
  return el("div", { class: "card" }, [
    el("h2", { class: "card-title", text: "Home's model" }),
    el("p", {}, [el("code", { text })]),
    note === null ? null : el("p", { class: "muted", text: note }),
    el("p", {
      class: "muted",
      text: "The owner changes it from a terminal, naming the provider and the model, such as anthropic/claude-sonnet-5:",
    }),
    el("div", { class: "twin" }, [
      el("code", { class: "twin-cmd", tabindex: "0", text: command }),
      copyBtn(command),
    ]),
  ]);
}

/**
 * Your account (`#/settings/account`): signing this browser out, and the way to
 * allow a sign-in from another computer (`#/device`).
 */
export function renderAccountSettings(root) {
  clear(root);
  root.appendChild(signOutCard());
  root.appendChild(otherComputerCard());
  const access = el("div", { class: "your-access" });
  root.appendChild(access);
  void renderYourAccess(access);
}

// ---------------------------------------------------------------------------
// Readability (this device)
// ---------------------------------------------------------------------------

/** The Readability choices, in display order. `pref` names the field in the
 *  preferences record; `theme` is stored on its own key. Pure data. */
export const READABILITY_GROUPS = [
  {
    pref: "textSize",
    legend: "Text size",
    options: [
      ["default", "Default"],
      ["large", "Large"],
      ["larger", "Larger"],
    ],
  },
  {
    pref: "density",
    legend: "Density",
    options: [
      ["comfortable", "Comfortable"],
      ["compact", "Compact"],
    ],
  },
  {
    pref: "motion",
    legend: "Motion",
    options: [
      ["system", "System"],
      ["reduce", "Reduce"],
    ],
  },
  {
    pref: "contrast",
    legend: "Contrast",
    options: [
      ["system", "System"],
      ["more", "More"],
    ],
  },
  {
    pref: "singleKeys",
    legend: "Single-key shortcuts",
    options: [
      ["on", "On"],
      ["off", "Off"],
    ],
  },
  {
    pref: "theme",
    legend: "Theme",
    options: [
      ["dark", "Dark"],
      ["light", "Light"],
    ],
  },
];

/** The current value of one Readability group, as its radio value. */
function readabilityValue(pref, prefs, theme) {
  if (pref === "theme") return theme;
  if (pref === "singleKeys") return prefs.singleKeys ? "on" : "off";
  return prefs[pref];
}

/**
 * Readability: native radios in a fieldset per choice, applied the moment
 * one is picked. Stored in this browser only; nothing here is sent anywhere.
 */
function readabilityCard() {
  const prefs = readPrefs();
  const theme = readTheme();
  const groups = READABILITY_GROUPS.map((group) => {
    const current = readabilityValue(group.pref, prefs, theme);
    return el("fieldset", null, [
      el("legend", { text: group.legend }),
      ...group.options.map(([value, label]) => {
        const radio = el("input", {
          type: "radio",
          name: `readability-${group.pref}`,
          value,
          checked: value === current,
        });
        radio.addEventListener("change", () => {
          if (!radio.checked) return;
          const root = document.documentElement;
          if (group.pref === "theme") applyTheme(root, writeTheme(value));
          else if (group.pref === "singleKeys") writePrefs({ singleKeys: value === "on" });
          else applyPrefs(root, writePrefs({ [group.pref]: value }));
        });
        return el("label", { class: "read-choice" }, [radio, el("span", { text: label })]);
      }),
    ]);
  });
  return el(
    "section",
    { class: "card", id: "readability", "aria-labelledby": "readability-title" },
    [
      el("h3", { class: "card-title", id: "readability-title", text: "Readability" }),
      el("p", {
        class: "muted",
        text: "How this browser shows the console. Each choice applies at once and stays on this device.",
      }),
      el("div", { class: "read-grid" }, groups),
    ],
  );
}

function settled(res) {
  return res.status === "fulfilled" ? res.value : null;
}

// ---------------------------------------------------------------------------
// This browser
// ---------------------------------------------------------------------------

/**
 * Sign out ends this tab's session at Home and keeps this browser's key, so
 * the next visit signs in by itself. Forget this browser also deletes the
 * key: the next visit needs a new link from `crewhaus hangar open`.
 */
function signOutCard() {
  const leave = async (forget, button) => {
    button.disabled = true;
    await signOut({ forget });
    window.location.reload();
  };
  const out = el("button", { class: "btn", type: "button", text: "Sign out" });
  out.addEventListener("click", () => leave(false, out));
  const forget = el("button", {
    class: "btn btn-danger",
    type: "button",
    text: "Forget this browser",
  });
  forget.addEventListener("click", () => leave(true, forget));
  return el("section", { class: "card" }, [
    el("h3", { class: "card-title", text: "This browser" }),
    el("p", {
      class: "muted",
      text: "Sign out ends this tab's session. Forget this browser also removes its key, so signing in again needs a new link from crewhaus hangar open.",
    }),
    el("div", { class: "editor-actions" }, [out, forget]),
  ]);
}

/** The command that shows a code on another computer, and the one that allows it here. */
export const DEVICE_LOGIN_VERB = "crewhaus login --server <url>";
export const DEVICE_APPROVE_VERB = "crewhaus access approve <code>";

function otherComputerCard() {
  return el("section", { class: "card" }, [
    el("h3", { class: "card-title", text: "Another computer" }),
    el("p", { class: "muted" }, [
      "To use this Home from another computer, run ",
      el("code", { text: DEVICE_LOGIN_VERB }),
      " there, with this Home's address. It shows a code to allow here.",
    ]),
    el("p", {}, [el("a", { href: hrefFleet("device"), text: "Allow a sign-in" })]),
    el("p", { class: "muted" }, [
      "On Home's own computer, ",
      el("code", { text: DEVICE_APPROVE_VERB }),
      " does the same.",
    ]),
  ]);
}

// ---------------------------------------------------------------------------
// Read-only mode
// ---------------------------------------------------------------------------

function readOnlyCard(state) {
  const enabled = state?.enabled === true;
  const locked = state?.locked === true;
  const card = el("section", { class: "card" }, [
    el("h3", { class: "card-title", text: "Read-only mode" }),
    el("p", { class: "muted", text: String(state?.note ?? "") }),
    el("div", { class: "add-form" }, [
      dot(enabled ? "warn" : "ok", enabled ? "engaged — writes refused" : "off — writes allowed"),
      locked ? el("span", { class: "chip chip-warn", text: "locked at startup" }) : null,
    ]),
  ]);
  const button = el("button", {
    class: enabled ? "btn" : "btn btn-danger",
    type: "button",
    text: enabled ? "Turn read-only off" : "Turn read-only on",
    onClick: async () => {
      button.disabled = true;
      const res = await api.setReadOnly(!enabled);
      button.disabled = false;
      if (res.ok !== true) {
        toast(
          `${String(res.body?.message ?? "refused")} — ${String(res.body?.remedy ?? "")}`,
          "error",
        );
        return;
      }
      window.location.reload();
    },
  });
  if (locked && enabled) {
    button.disabled = true;
    button.title = "this manager was started with the mode locked — restart it without --read-only";
  }
  card.appendChild(button);
  card.appendChild(
    el("p", { class: "muted note" }, [
      el("span", { text: "Exempt while engaged: " }),
      el("code", {
        class: "mono exempt-list",
        text: (Array.isArray(state?.exempt) ? state.exempt : []).join(", ") || "—",
      }),
    ]),
  );
  card.appendChild(writeTwin("setReadOnly", HOME_WIDE, "Read-only"));
  return card;
}

// ---------------------------------------------------------------------------
// Notification rules
// ---------------------------------------------------------------------------

/**
 * The one line that says notifications stop when this window closes, with the command
 * that keeps them going, when Home is not running as the installed service. Said in
 * words, never by colour alone.
 */
function notificationServiceLine(service) {
  if (service === null || typeof service !== "object" || service.state === "running") return null;
  const note =
    typeof service.note === "string" && service.note !== ""
      ? service.note
      : "Install the service to get notifications while this window is closed";
  const verb = typeof service.verb === "string" && service.verb !== "" ? service.verb : null;
  return el("p", { class: "muted note notification-service" }, [
    el("span", { text: note }),
    ...(verb !== null ? [" ", el("code", { class: "mono", text: verb }), " ", copyBtn(verb)] : []),
  ]);
}

/** Said when an answer moved a box nobody touched: its meaning changed with Home's rules. */
const BOXES_MOVED = " Home's rules changed meanwhile, so some boxes above changed too.";

/** This browser's time zone, the one a new summary or quiet window is set in. */
function localZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** A checkbox inside its label, so the words are its name. */
function labelled(box, words) {
  return el("label", { class: "field-inline" }, [box, el("span", { text: ` ${words}` })]);
}

function plainBox(checked, disabled = false) {
  const node = el("input", { type: "checkbox" });
  node.checked = checked === true;
  node.disabled = disabled === true;
  return node;
}

/**
 * What Home has stored for a person, from any answer that carries `rules` and `mine`: which
 * kinds Home's rules tell (`homeOn`), which tell this person (`on`: their own choice, else
 * Home's), and whether this computer shows their notices (`os`: the same way).
 */
function storedChoices(answer) {
  const rules = Array.isArray(answer?.rules) ? answer.rules : [];
  const mine = answer?.mine ?? null;
  const homeOn = new Map(rules.map((r) => [String(r?.kind ?? ""), r?.enabled === true]));
  const on = new Map(homeOn);
  for (const r of Array.isArray(mine?.rules) ? mine.rules : []) {
    on.set(String(r?.kind ?? ""), r?.enabled === true);
  }
  const homeNamesOs = rules.some(
    (r) => r?.enabled === true && Array.isArray(r?.sinks) && r.sinks.includes("os"),
  );
  return {
    homeOn,
    on,
    os: typeof mine?.sinks?.os === "boolean" ? mine.sinks.os : homeNamesOs,
  };
}

/**
 * Your notifications: what tells you, on top of Home's rules, and where. Everyone signed
 * in has this card; what it saves is theirs alone. The address an email goes to is shown
 * only here, to the person it belongs to. Save sends `{mine}` on the same write the card
 * below uses; a preview and a test notice go through the versioned API by operation id.
 * Answers the card, and `takeStored`, which hands it any other answer that says what Home
 * has stored.
 */
function yourNotificationsCard(state, fleetPayload, _reload) {
  const mine = state?.mine !== null && typeof state?.mine === "object" ? state.mine : {};
  const sinkRows = Array.isArray(state?.sinkAvailability) ? state.sinkAvailability : [];
  const rowOf = (sink) => sinkRows.find((row) => row?.sink === sink) ?? null;
  const owner = state?.you?.owner === true;
  const zone = localZone();
  const card = el("section", { class: "card", "aria-labelledby": "your-notifications-title" }, [
    el("h3", { class: "card-title", id: "your-notifications-title", text: "Your notifications" }),
    el("p", {
      class: "muted",
      text: "What tells you, on top of Home's rules. These are yours: they change nothing for anyone else.",
    }),
  ]);
  const serviceLine = notificationServiceLine(state?.service);
  if (serviceLine !== null) card.appendChild(serviceLine);
  if (state === null) {
    card.appendChild(emptyState("Your notifications could not be read", "crewhaus notify status"));
    return { card, takeStored: () => false };
  }

  // Tell me right away when…
  /** What Home has stored, as its last answer said it: a save is measured against this. */
  let stored = storedChoices(state);
  /**
   * Take what Home has stored from any answer that says it, and show it in every box the
   * person left alone: one that still has the value it was drawn with, or, for a save, the
   * value that was `sent`. A box they changed since keeps their choice. Whether a box moved.
   */
  const takeStored = (answer, sent = null) => {
    if (!Array.isArray(answer?.rules)) return false;
    const before = stored;
    stored = storedChoices(answer);
    let moved = false;
    for (const [box, valueIn] of storedBoxes()) {
      const now = valueIn(stored);
      if (box.checked !== (sent?.get(box) ?? valueIn(before)) || box.checked === now) continue;
      box.checked = now;
      moved = true;
    }
    return moved;
  };
  const kinds = [...stored.homeOn.keys()].filter((kind) => kind !== "");
  const ruleBoxes = new Map();
  const ruleSet = (legend, list) =>
    el("fieldset", { class: "notif-set" }, [
      el("legend", { text: legend }),
      ...list.map((kind) => {
        const box = plainBox(stored.on.get(kind) === true);
        ruleBoxes.set(kind, box);
        return labelled(box, KIND_LABELS[kind] ?? kind);
      }),
    ]);
  card.appendChild(
    el("fieldset", { class: "notif-set" }, [
      el("legend", { text: "Tell me right away when" }),
      ruleSet(
        "A decision needs me",
        kinds.filter((kind) => DECISION_KINDS.includes(kind)),
      ),
      ruleSet(
        "Something breaks",
        kinds.filter((kind) => !DECISION_KINDS.includes(kind)),
      ),
      el("p", {
        class: "muted note",
        text: "Work given to you, and anything that waits too long for someone of your role, reaches you from every harness you have not turned off.",
      }),
    ]),
  );

  // Daily summary.
  const digest = mine.digest !== null && typeof mine.digest === "object" ? mine.digest : null;
  const digestOn = plainBox(digest !== null);
  const digestAt = el("input", {
    class: "input",
    type: "time",
    value: typeof digest?.at === "string" ? digest.at : "09:00",
    "aria-label": "Daily summary time",
  });
  const digestZone = el("input", {
    class: "input mono",
    type: "text",
    value: typeof digest?.timezone === "string" ? digest.timezone : zone,
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Daily summary time zone",
  });
  const preview = el("div", { class: "notif-preview", role: "status", "aria-live": "polite" });
  card.appendChild(
    el("fieldset", { class: "notif-set" }, [
      el("legend", { text: "Daily summary" }),
      labelled(digestOn, "Send me a daily summary"),
      el("div", { class: "add-form" }, [
        el("label", { class: "field-inline" }, [el("span", { text: "at " }), digestAt]),
        el("label", { class: "field-inline" }, [el("span", { text: "time zone " }), digestZone]),
        el("button", {
          class: "btn btn-ghost",
          type: "button",
          text: "Preview",
          onClick: async () => {
            preview.replaceChildren(
              el("p", { class: "muted note", text: "Reading your summary…" }),
            );
            const answer = await v1Call("notifications.digest");
            preview.replaceChildren(
              answer.ok
                ? el("pre", { class: "notif-digest", text: String(answer.body?.text ?? "") })
                : el("p", { class: "note", text: answer.error?.message ?? "No preview." }),
            );
          },
        }),
      ]),
      preview,
    ]),
  );

  // Quiet hours.
  const quiet = mine.quiet !== null && typeof mine.quiet === "object" ? mine.quiet : null;
  const first = Array.isArray(quiet?.quietWindows) ? (quiet.quietWindows[0] ?? null) : null;
  const quietOn = plainBox(quiet !== null);
  const quietStart = el("input", {
    class: "input",
    type: "time",
    value: typeof first?.start === "string" ? first.start : "22:00",
    "aria-label": "Quiet hours start",
  });
  const quietEnd = el("input", {
    class: "input",
    type: "time",
    value: typeof first?.end === "string" ? first.end : "07:00",
    "aria-label": "Quiet hours end",
  });
  const quietZone = el("input", {
    class: "input mono",
    type: "text",
    value: typeof quiet?.timezone === "string" ? quiet.timezone : zone,
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Quiet hours time zone",
  });
  const chosenDays = Array.isArray(first?.days) ? first.days.map(String) : [];
  const dayBoxes = new Map(DAYS.map(([day]) => [day, plainBox(chosenDays.includes(day))]));
  const urgent = plainBox(mine.letUrgentThrough === true);
  card.appendChild(
    el("fieldset", { class: "notif-set" }, [
      el("legend", { text: "Quiet hours" }),
      labelled(quietOn, "Hold notices during quiet hours"),
      el("div", { class: "add-form" }, [
        el("label", { class: "field-inline" }, [el("span", { text: "from " }), quietStart]),
        el("label", { class: "field-inline" }, [el("span", { text: "to " }), quietEnd]),
        el("label", { class: "field-inline" }, [el("span", { text: "time zone " }), quietZone]),
      ]),
      el("fieldset", { class: "notif-set" }, [
        el("legend", { text: "Days they start on (none ticked: every day)" }),
        ...DAYS.map(([day, word]) => labelled(dayBoxes.get(day), word)),
      ]),
      labelled(urgent, "Let urgent items through: decisions, work given to me, escalations"),
      el("p", {
        class: "muted note",
        text: "A held notice goes when your quiet hours end. Your list in Home is never held.",
      }),
    ]),
  );

  // Where.
  const reasonOf = (sink) => {
    const row = rowOf(sink);
    return row !== null && row.available !== true && typeof row.reason === "string"
      ? row.reason
      : null;
  };
  const osReason = reasonOf("os");
  const osBox = plainBox(stored.os && osReason === null, osReason !== null);
  const slackReason = reasonOf("slack");
  const slackBox = plainBox(mine.sinks?.slack === true, slackReason !== null);
  const emailField = el("input", {
    class: "input mono grow",
    type: "email",
    value: typeof mine.sinks?.email === "string" ? mine.sinks.email : "",
    autocomplete: "email",
    "aria-label": "Email address for notices",
  });
  const emailReason = reasonOf("email");
  const why = (reason) =>
    reason === null ? null : el("span", { class: "muted note", text: ` ${reason}` });
  /** Whether the address is confirmed, and while it is not, the way to confirm it. */
  const emailState = el("div", { class: "notif-email-state" });
  const emailStatus = el("p", { class: "muted note", role: "status", "aria-live": "polite" });
  const showEmailState = (current) => {
    const address = typeof current?.sinks?.email === "string" ? current.sinks.email : null;
    if (address === null) {
      emailState.replaceChildren();
      return;
    }
    if (current?.emailConfirmed === true) {
      emailState.replaceChildren(el("p", { class: "muted note", text: "Address confirmed." }));
      return;
    }
    const code = el("input", {
      class: "input mono num-input",
      type: "text",
      inputmode: "numeric",
      autocomplete: "one-time-code",
      maxlength: "6",
      "aria-label": "Code from the email",
    });
    emailState.replaceChildren(
      el("p", {
        class: "muted note",
        text: "Not confirmed yet: Home sends nothing to this address until you enter the code it mails there.",
      }),
      el("div", { class: "add-form" }, [
        el("button", {
          class: "btn btn-ghost",
          type: "button",
          text: "Email me a code",
          onClick: async (event) => {
            const button = event.currentTarget;
            button.disabled = true;
            emailStatus.textContent = "Sending your code…";
            const answer = await createAction("notifications.test", {
              body: { sink: "email" },
            }).run();
            emailStatus.textContent =
              answer.ok && answer.body?.sent === true
                ? "Sent. Enter the code from the email below."
                : (answer.error?.message ?? answer.body?.error ?? "The code was not sent.");
            button.disabled = false;
          },
        }),
        el("label", { class: "field-inline" }, [el("span", { text: "Code " }), code]),
        el("button", {
          class: "btn btn-ghost",
          type: "button",
          text: "Confirm address",
          onClick: async (event) => {
            const button = event.currentTarget;
            button.disabled = true;
            try {
              const updated = await api.setNotifications({
                mine: { emailCode: code.value.trim() },
              });
              notifications.accept(updated);
              const moved = takeStored(updated);
              showEmailState(updated?.mine);
              emailStatus.textContent = `Your address is confirmed.${moved ? BOXES_MOVED : ""}`;
              emailField.focus();
            } catch (err) {
              emailStatus.textContent = err instanceof Error ? err.message : String(err);
              button.disabled = false;
            }
          },
        }),
      ]),
    );
  };
  showEmailState(mine);
  card.appendChild(
    el("fieldset", { class: "notif-set" }, [
      el("legend", { text: "Where" }),
      el("div", null, [labelled(plainBox(true, true), "In Home (always)")]),
      el("div", null, [labelled(osBox, "This computer"), why(osReason)]),
      el("div", { class: "add-form" }, [
        el("label", { class: "field-inline" }, [el("span", { text: "Email " }), emailField]),
        mine.emailConfirmed === false ? null : why(emailReason),
      ]),
      emailState,
      emailStatus,
      el("div", null, [labelled(slackBox, "Slack"), why(slackReason)]),
      el("p", {
        class: "muted note",
        text: "Email and other notices carry what happened and a link that needs sign-in, never what a harness was asked or said.",
      }),
    ]),
  );

  // Muted groups and per harness.
  const mutedField = el("input", {
    class: "input mono grow",
    type: "text",
    value: Array.isArray(mine.mutedGroups) ? mine.mutedGroups.join(", ") : "",
    placeholder: "group-a, group-b",
    "aria-label": "Groups you hear nothing from",
  });
  card.appendChild(
    el("div", { class: "add-form" }, [
      el("label", { class: "field-inline" }, [el("span", { text: "Mute groups " }), mutedField]),
    ]),
  );
  const fleet = Array.isArray(fleetPayload?.harnesses) ? fleetPayload.harnesses : [];
  const chosen =
    mine.harnesses !== null && typeof mine.harnesses === "object" ? mine.harnesses : {};
  const harnessSelects = new Map();
  if (fleet.length > 0) {
    const rows = fleet.map((h) => {
      const id = String(h?.id ?? "");
      const name = String(h?.specName ?? id);
      const select = el(
        "select",
        { class: "input", "aria-label": `Notices from ${name}` },
        HARNESS_CHOICES.map(([value, word]) => el("option", { value, text: word })),
      );
      select.value = typeof chosen[id] === "string" ? chosen[id] : "all";
      harnessSelects.set(id, select);
      return el("tr", null, [el("td", { text: name }), el("td", null, [select])]);
    });
    card.appendChild(
      scrollRegion("Notices per harness", [
        el("table", { class: "table" }, [
          el("thead", null, [
            el("tr", null, [el("th", { text: "Harness" }), el("th", { text: "Notices" })]),
          ]),
          el("tbody", null, rows),
        ]),
      ]),
    );
  }

  const minePayload = () => {
    const days = DAYS.map(([day]) => day).filter((day) => dayBoxes.get(day).checked);
    const harnesses = {};
    for (const [id, select] of harnessSelects) {
      if (select.value !== "all") harnesses[id] = select.value;
    }
    const email = emailField.value.trim();
    return {
      // Only where you differ from Home's rule, so Home's later changes still reach you.
      rules: kinds
        .filter((kind) => ruleBoxes.get(kind).checked !== (stored.homeOn.get(kind) === true))
        .map((kind) => ({ kind, enabled: ruleBoxes.get(kind).checked })),
      mutedGroups: splitList(mutedField.value),
      harnesses,
      quiet: quietOn.checked
        ? {
            timezone: quietZone.value.trim(),
            quietWindows: [
              {
                start: quietStart.value,
                end: quietEnd.value,
                ...(days.length > 0 ? { days } : {}),
              },
            ],
          }
        : null,
      letUrgentThrough: urgent.checked,
      digest: digestOn.checked ? { at: digestAt.value, timezone: digestZone.value.trim() } : null,
      sinks: {
        // Sent only when it differs from what is stored: saying nothing keeps that. A box
        // that is off because this computer shows no notifications says nothing either.
        ...(owner && !osBox.disabled && osBox.checked !== stored.os ? { os: osBox.checked } : {}),
        email: email === "" ? null : email,
        slack: slackBox.checked,
      },
    };
  };

  /** The boxes that show a stored choice, each with where that is among what is stored. */
  const storedBoxes = () => [
    ...kinds.map((kind) => [ruleBoxes.get(kind), (from) => from.on.get(kind) === true]),
    ...(osBox.disabled ? [] : [[osBox, (from) => from.os]]),
  ];

  const status = el("p", { class: "muted note", role: "status", "aria-live": "polite" });
  /** The raw reason a send failed, kept out of the sentence above it. */
  const detail = el("p", { class: "muted mono note", hidden: true });
  const say = (sentence, raw = null) => {
    status.textContent = sentence;
    detail.textContent = raw ?? "";
    detail.hidden = raw === null || raw === "";
  };
  const testSink = el(
    "select",
    { class: "input", "aria-label": "Where to send a test notice" },
    sinkRows
      .filter((row) => row?.available === true)
      .map((row) =>
        el("option", {
          value: String(row.sink),
          text: SINK_WORDS[row.sink] ?? String(row.sink),
        }),
      ),
  );
  card.appendChild(
    el("div", { class: "add-form" }, [
      el("button", {
        class: "btn btn-primary",
        type: "button",
        text: "Save my notifications",
        onClick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          try {
            // A box changed while the save is on its way keeps the person's newer choice.
            const sent = new Map(storedBoxes().map(([box]) => [box, box.checked]));
            const updated = await api.setNotifications({ mine: minePayload() });
            notifications.accept(updated);
            const moved = takeStored(updated, sent);
            showEmailState(updated?.mine);
            say(
              [
                "Your notifications are saved.",
                moved ? BOXES_MOVED : "",
                updated?.mine?.emailConfirmed === false
                  ? " Confirm your email address above before Home sends to it."
                  : "",
              ].join(""),
            );
          } catch (err) {
            say(err instanceof Error ? err.message : String(err));
          }
          button.disabled = false;
        },
      }),
      el("label", { class: "field-inline" }, [el("span", { text: "Test on " }), testSink]),
      el("button", {
        class: "btn btn-ghost",
        type: "button",
        text: "Send a test",
        onClick: async (event) => {
          const button = event.currentTarget;
          const sink = testSink.value;
          const where = SENT_TO[sink] ?? sink;
          button.disabled = true;
          say("Sending a test…");
          const answer = await createAction("notifications.test", { body: { sink } }).run();
          if (!answer.ok) say(answer.error?.message ?? "The test was not sent.");
          else if (answer.body?.sent === true) say(`Sent a test to ${where}.`);
          else say(`The test to ${where} did not go.`, answer.body?.error ?? null);
          button.disabled = false;
        },
      }),
    ]),
  );
  card.appendChild(status);
  card.appendChild(detail);

  // What reached you, what waits for quiet hours to end, and what did not go. Clearing
  // swaps only these lists, so focus, the status line and unsaved choices above stay.
  const lists = el("div", { class: "notif-lists" });
  const fillLists = (snapshot) => {
    lists.replaceChildren(
      ...[pendingList(snapshot), heldList(snapshot), suppressedList(snapshot)].filter(
        (node) => node !== null,
      ),
    );
  };
  fillLists(state);
  card.appendChild(lists);
  const clearStatus = el("p", { class: "muted note", role: "status", "aria-live": "polite" });
  card.appendChild(
    el("div", { class: "add-form" }, [
      el("button", {
        class: "btn btn-ghost",
        type: "button",
        text: "Clear my list",
        onClick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          let cleared = false;
          try {
            await api.clearNotifications();
            cleared = true;
            // Empty here and on the badge at once, whatever a read on its way still says.
            notifications.accept({
              ...(notifications.snapshot() ?? state),
              inApp: [],
              badge: 0,
              inAppTruncated: false,
            });
            fillLists(notifications.snapshot());
            clearStatus.textContent = "Your list is cleared.";
          } catch (err) {
            clearStatus.textContent = err instanceof Error ? err.message : String(err);
          }
          button.disabled = false;
          button.focus();
          if (!cleared) return;
          // Then one read from after the clear; when it fails, the empty list stands.
          await notifications.refresh();
          fillLists(notifications.snapshot());
        },
      }),
    ]),
  );
  card.appendChild(clearStatus);
  // Your list is your own: its Clear is not one of Home's writes.
  card.appendChild(writeTwin("clearNotifications", {}, "Clear"));
  return { card, takeStored };
}

/**
 * Home's notifications: the rules everyone gets unless they set their own, quiet hours,
 * muted groups and the webhook. Only whoever manages Home's settings changes them; anyone
 * else reads them here, with no control that would be refused. `onStored` is handed each
 * answer that says what Home has stored now, and says whether it moved a box elsewhere.
 */
function notificationCard(state, groupsPayload, onStored) {
  const rules = Array.isArray(state?.rules) ? state.rules : [];
  const manages = state?.you?.manage === true;
  /** Every control, so a reader who cannot change Home's rules sees them all disabled. */
  const controls = [];
  const track = (node) => {
    controls.push(node);
    return node;
  };
  const card = el("section", { class: "card", "aria-labelledby": "home-notifications-title" }, [
    el("h3", { class: "card-title", id: "home-notifications-title", text: "Home's notifications" }),
    el("p", {
      class: "muted",
      text: "Only parked approvals notify by default — everything else is visible on a screen you already open, so it waits for you to ask for it.",
    }),
  ]);
  if (!manages) {
    card.appendChild(
      el("p", {
        class: "muted note",
        text: "Only whoever manages Home's settings changes these. Your own choices are above.",
      }),
    );
  }
  if (rules.length === 0) {
    card.appendChild(emptyState("No rules loaded", "crewhaus hangar serve"));
    return card;
  }
  const groups = Array.isArray(groupsPayload?.groups)
    ? groupsPayload.groups.map((g) => String(g?.name ?? ""))
    : [];
  const draft = {
    rules: rules.map((r) => ({
      kind: String(r?.kind ?? ""),
      enabled: r?.enabled === true,
      sinks: Array.isArray(r?.sinks) ? r.sinks.map(String) : ["in-app"],
      mutedGroups: Array.isArray(r?.mutedGroups) ? r.mutedGroups.map(String) : [],
    })),
    quietHours: {
      enabled: state?.quietHours?.enabled === true,
      startHour: Number(state?.quietHours?.startHour ?? 22),
      endHour: Number(state?.quietHours?.endHour ?? 7),
      utcOffsetMinutes: Number(state?.quietHours?.utcOffsetMinutes ?? 0),
    },
    mutedGroups: Array.isArray(state?.mutedGroups) ? state.mutedGroups.map(String) : [],
    webhookUrl: typeof state?.webhookUrl === "string" ? state.webhookUrl : "",
  };

  const table = el("table", { class: "table rules-table" });
  table.appendChild(
    el("thead", null, [
      el("tr", null, [
        el("th", { text: "Notify when" }),
        el("th", { text: "On" }),
        ...SINKS.map((s) => el("th", { text: s })),
      ]),
    ]),
  );
  const tbody = el("tbody");
  for (const rule of draft.rules) {
    const row = el("tr", null, [
      el("td", null, [
        el("span", { text: KIND_LABELS[rule.kind] ?? rule.kind }),
        el("div", { class: "muted mono note", text: rule.kind }),
      ]),
      el("td", null, [
        track(
          checkbox(
            rule.enabled,
            (on) => {
              rule.enabled = on;
            },
            `enable ${rule.kind}`,
          ),
        ),
      ]),
      ...SINKS.map((sink) =>
        el("td", null, [
          track(
            checkbox(
              rule.sinks.includes(sink),
              (on) => {
                rule.sinks = on
                  ? [...new Set([...rule.sinks, sink])]
                  : rule.sinks.filter((s) => s !== sink);
              },
              `${sink} for ${rule.kind}`,
            ),
          ),
        ]),
      ),
    ]);
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  card.appendChild(scrollRegion("Notification rules", [table]));

  // Quiet hours + muting + webhook.
  const start = track(numberField(draft.quietHours.startHour, "quiet hours start (0–23)"));
  const end = track(numberField(draft.quietHours.endHour, "quiet hours end (0–23)"));
  const offset = track(numberField(draft.quietHours.utcOffsetMinutes, "UTC offset in minutes"));
  const quietOn = track(
    checkbox(
      draft.quietHours.enabled,
      (on) => {
        draft.quietHours.enabled = on;
      },
      "quiet hours",
    ),
  );
  card.appendChild(
    el("div", { class: "add-form" }, [
      el("label", { class: "field-inline" }, [quietOn, el("span", { text: " Quiet hours" })]),
      el("label", { class: "field-inline" }, [el("span", { text: "from " }), start]),
      el("label", { class: "field-inline" }, [el("span", { text: "to " }), end]),
      el("label", { class: "field-inline" }, [el("span", { text: "UTC offset (min) " }), offset]),
    ]),
  );
  card.appendChild(
    el("p", {
      class: "muted note",
      text: "Quiet hours hold notices to this computer, email, Slack and the webhook until they end. Your list in Home is never held.",
    }),
  );

  const mutedField = track(
    el("input", {
      class: "input mono grow",
      type: "text",
      value: draft.mutedGroups.join(", "),
      placeholder: groups.length > 0 ? groups.join(", ") : "group-a, group-b",
      "aria-label": "muted groups",
    }),
  );
  /** Whether the field was edited since it was drawn or last saved: only then is it sent. */
  let webhookEdited = false;
  const webhookField = track(
    el("input", {
      class: "input mono grow",
      type: "url",
      value: draft.webhookUrl,
      placeholder: "https://hooks.example.com/hangar",
      "aria-label": "webhook URL",
      "aria-describedby": "home-webhook-reason",
      onInput: () => {
        webhookEdited = true;
      },
    }),
  );
  /** Why Home's webhook carries nothing now, in words, for whoever can change it. */
  const webhookReason = el("p", { class: "muted note", id: "home-webhook-reason" });
  const showWebhookReason = (answer) => {
    const rows = Array.isArray(answer?.sinkAvailability) ? answer.sinkAvailability : [];
    const row = rows.find((r) => r?.sink === "webhook");
    const reason =
      manages && row?.available !== true && typeof row?.reason === "string" ? row.reason : "";
    // A URL is stored and not shown to someone who may see it: Home keeps it and does not use it.
    const kept = reason !== "" && answer?.webhookSet === true && answer?.webhookUrl === null;
    webhookReason.textContent = [
      /webhook/i.test(reason) || reason === "" ? "" : "Webhook: ",
      reason,
      kept ? " Enter a new URL to replace it, or remove it." : "",
    ].join("");
    webhookReason.hidden = webhookReason.textContent === "";
    removeWebhook.hidden = !kept;
  };
  const saved = el("p", { class: "muted note", role: "status", "aria-live": "polite" });
  /** Take the answer of a write to Home's block, and say `done`. */
  const showSaved = (updated, done) => {
    showWebhookReason(updated);
    // The PUT answers with the same view the GET does, deliveries included. Fold it into the
    // shared poll so nothing it answered goes unseen, and so the badge follows the save.
    notifications.accept(updated);
    const moved = onStored(updated);
    saved.textContent = `${done}${moved ? " Your own boxes above follow them where you set nothing else." : ""}`;
  };
  const removeWebhook = el("button", {
    class: "btn btn-ghost",
    type: "button",
    text: "Remove the stored URL",
    onClick: async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        showSaved(
          await api.setNotifications({ webhookUrl: null }),
          "The stored webhook URL is removed.",
        );
        // The button goes with the URL; what comes next is the field.
        webhookField.focus();
      } catch (err) {
        saved.textContent = err instanceof Error ? err.message : String(err);
      }
      button.disabled = false;
    },
  });
  showWebhookReason(state);
  card.appendChild(
    el("div", { class: "add-form" }, [
      el("label", { class: "field-inline" }, [el("span", { text: "Mute groups " }), mutedField]),
      el("label", { class: "field-inline" }, [el("span", { text: "Webhook " }), webhookField]),
      removeWebhook,
    ]),
  );
  card.appendChild(webhookReason);
  card.appendChild(
    el("p", {
      class: "muted note",
      text: "Home refuses a webhook URL that carries a name or password.",
    }),
  );
  if (!manages) {
    for (const control of controls) control.disabled = true;
    if (state?.webhookSet === true) {
      webhookField.placeholder = "set; shown only to whoever manages Home's settings";
    }
    return card;
  }
  card.appendChild(
    el("div", { class: "add-form" }, [
      el("button", {
        class: "btn btn-primary",
        type: "button",
        text: "Save rules",
        onClick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          const webhook = webhookField.value.trim();
          const namesWebhook = webhookEdited;
          try {
            const updated = await api.setNotifications({
              rules: draft.rules,
              quietHours: {
                enabled: draft.quietHours.enabled,
                startHour: Number(start.value),
                endHour: Number(end.value),
                utcOffsetMinutes: Number(offset.value),
              },
              mutedGroups: splitList(mutedField.value),
              // Left alone, the stored URL stays as it is; edited to empty, it is removed.
              ...(namesWebhook ? { webhookUrl: webhook === "" ? null : webhook } : {}),
            });
            if (webhookField.value.trim() === webhook) webhookEdited = false;
            showSaved(updated, "Home's rules are saved.");
          } catch (err) {
            saved.textContent = err instanceof Error ? err.message : String(err);
            toast(saved.textContent, "error");
          }
          button.disabled = false;
        },
      }),
    ]),
  );
  card.appendChild(saved);
  card.appendChild(writeTwin("setNotifications", HOME_WIDE, "Save"));
  return card;
}

/**
 * What the badge is COUNTING. A number an operator cannot open is a number
 * they learn to ignore, and the in-app queue is the only record of a
 * delivery there is — the dedupe set means the server will not report it a
 * second time.
 */
function pendingList(state) {
  const inApp = Array.isArray(state?.inApp) ? state.inApp : [];
  const box = el("div", { class: "notif-queue" }, [
    el("h4", { class: "sheet-section", text: "Waiting for you" }),
  ]);
  if (inApp.length === 0) {
    box.appendChild(el("p", { class: "muted note", text: "Nothing pending." }));
    return box;
  }
  if (state?.inAppTruncated === true) {
    box.appendChild(el("p", { class: "muted note", text: "Older notices are not shown." }));
  }
  const now = Date.now();
  box.appendChild(
    el(
      "ul",
      { class: "check-list" },
      inApp.map((d) => {
        const id = String(d?.harnessId ?? "");
        const label = String(d?.label ?? d?.kind ?? "");
        return el("li", null, [
          dot("warn", label),
          el("span", { class: "muted", text: ` ${fmtRelativeTime(String(d?.at ?? ""), now)}` }),
          id === ""
            ? null
            : el("a", { class: "chip", href: hrefHarness(id, "overview"), text: "open →" }),
        ]);
      }),
    ),
  );
  return box;
}

/**
 * …and what did NOT notify, with the reason. A silent rule has to be
 * explainable from the screen, or the operator's only model of the feature
 * is "it sometimes tells me things".
 */
function suppressedList(state) {
  const suppressed = (Array.isArray(state?.suppressed) ? state.suppressed : []).filter(
    (s) => s?.held !== true,
  );
  if (suppressed.length === 0) return null;
  const counts = new Map();
  for (const s of suppressed) {
    const reason = String(s?.reason ?? "unknown");
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return el("div", { class: "notif-suppressed" }, [
    el("h4", { class: "sheet-section", text: "Seen, but not notified" }),
    el(
      "ul",
      { class: "check-list" },
      [...counts.entries()].map(([reason, n]) =>
        el("li", null, [
          dot("off", `${n} × ${reason}`),
          el("span", { class: "muted", text: ` — ${SUPPRESSED_REASONS[reason] ?? reason}` }),
        ]),
      ),
    ),
  ]);
}

/**
 * What quiet hours hold: each goes when they end, unless it is settled first. Apart from
 * what was not sent, because these will arrive.
 */
function heldList(state) {
  const held = (Array.isArray(state?.suppressed) ? state.suppressed : []).filter(
    (s) => s?.held === true,
  );
  if (held.length === 0) return null;
  const until = (iso) => {
    const at = Date.parse(String(iso ?? ""));
    return Number.isFinite(at)
      ? `held until ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}, then sent`
      : "held until quiet hours end, then sent";
  };
  return el("div", { class: "notif-held" }, [
    el("h4", { class: "sheet-section", text: "Held for quiet hours" }),
    el(
      "ul",
      { class: "check-list" },
      held.map((h) =>
        el("li", null, [
          dot("warn", KIND_LABELS[h?.kind] ?? HELD_WORDS[h?.kind] ?? "an item that needs you"),
          el("span", { class: "muted", text: ` — ${until(h?.nextAllowed)}` }),
        ]),
      ),
    ),
  ]);
}

function checkbox(checked, onChange, label) {
  const node = el("input", { type: "checkbox", "aria-label": label });
  node.checked = checked === true;
  node.addEventListener("change", () => onChange(node.checked));
  return node;
}

function numberField(value, label) {
  const node = el("input", {
    class: "input num-input",
    type: "number",
    value: String(value),
    "aria-label": label,
  });
  return node;
}

/** "a, b ,, c" → ["a","b","c"]. Exported for the unit tests. */
export function splitList(text) {
  return String(text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}
