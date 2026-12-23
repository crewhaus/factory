/**
 * Work › Work items: what this harness is working on, what's next, and what it proposes
 * (#516). The feed's groups in order: Needs you, Working now, Up next, Proposed (grouped by
 * why it matters), Scheduled, Delivered, Goals, From Thredz. A group with nothing in it is
 * hidden, unless its empty state says something useful (why, and what fills it).
 *
 * The item page (`#/h/<id>/work/items/<wi>`): its title and status, What's asked, Done
 * when, Why (a proposal's evidence, each labelled in words), its runs and its history, and
 * the actions its state allows: Accept or Decline a proposal, Start now or Cancel an open
 * item, Reopen a closed one, Edit, and "Move above…" to correct the ranking (a form, never
 * a drag). Every action shows its CLI twin where one exists. A quote in the evidence is shown
 * as a quotation that says whether it was found where it points. An item whose pull request was
 * declined asks why, once; answering is optional. What the item delivered (its
 * pull request, where its last publish stands) and its workspace are `./work-delivery.js`.
 *
 * Status is a word beside a mark, never colour alone. A refresh never moves focus or
 * scrolls, and keeps a half-typed note. Every call goes through `v1.js` by operation id;
 * DOM by `createElement` and `textContent` only. The models are pure, so the tests read
 * them without a DOM.
 */

import { clear, el, statusBadge } from "../dom.js";
import { hrefHarness, hrefInspect } from "../router.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { call, createAction, wasMade, whyNotMade } from "../v1.js";
import {
  deliveredModel,
  deliverySections,
  mergeModel,
  publishModel,
  rowDelivery,
  workspaceModel,
} from "./work-delivery.js";

/** The words the screen says, in one place. */
export const WORK_COPY = Object.freeze({
  title: "Work items",
  addWork: "Add work",
  added: "Added. It's up next.",
  accepted: "Accepted. It's up next.",
  declined: "Declined.",
  started: "Started.",
  cancelled: "Cancelled.",
  reopened: "Reopened.",
  saved: "Saved.",
  moved: "Moved.",
  tracked: "Tracking it here. Changes in Thredz don't update this item.",
  noContent: "You can see this harness but not its work details. Ask an owner for access.",
  usageUnknown: "Usage unknown",
  impactUnknown: "Impact not measured",
  quoteFound: "Found in that message when the owner's policy accepted it",
  quoteUnchecked: "Quoted by the harness, not verified",
  openSession: "Open the session",
  whyDeclined: "Why was this declined?",
  whyDeclinedHelp: "Optional. Your answer is kept with this item and shown in the weekly report.",
  answerSaved: "Saved.",
  answerSkipped: "Skipped.",
  notDone: (message) => `Not done: ${message ?? "Something went wrong."}`,
  back: "Back to work items",
});

/** The feed's groups, in the order the screen shows them. */
export const GROUPS = Object.freeze([
  { id: "needsYou", heading: "Needs you" },
  { id: "workingNow", heading: "Working now" },
  { id: "upNext", heading: "Up next" },
  { id: "proposed", heading: "Proposed" },
  { id: "scheduled", heading: "Scheduled" },
  { id: "delivered", heading: "Delivered" },
  { id: "goals", heading: "Goals" },
  { id: "fromThredz", heading: "From Thredz" },
]);

/** Why a proposal matters, as the Proposed group's sub-headings say it. */
export const BASIS_HEADINGS = Object.freeze({
  "compatibility-security": "Keeps it safe and working",
  "user-pain": "People ran into this",
  speculative: "Ideas",
});

/** The mark beside each status word. The word is the message; the mark repeats it. */
export const STATUS_TONES = Object.freeze({
  merged: "ok",
  done: "ok",
  "closed-unmerged": "off",
  reverted: "warn",
  declined: "off",
  cancelled: "off",
  superseded: "off",
  failed: "bad",
  "waiting-approval": "warn",
  "needs-input": "warn",
  working: "info",
  "in-review": "info",
  "changes-requested": "warn",
  "publish-unfinished": "warn",
  interrupted: "warn",
  paused: "warn",
  disabled: "off",
  "waiting-budget": "warn",
  proposed: "info",
  queued: "info",
  "up-next": "off",
});

/** How a piece of evidence is known, in words. A hypothesis is never shown as demand. */
export const EVIDENCE_WORDS = Object.freeze({
  observed: "observed",
  reported: "reported",
  hypothesis: "hypothesis — not observed",
});

/** A 0–3 level in words. */
export const LEVEL_WORDS = Object.freeze(["none", "low", "medium", "high"]);

/** Why a person declines a proposal: the reasons the API takes, in words. */
export const DECLINE_CHOICES = Object.freeze([
  { value: "out-of-scope", label: "Out of scope" },
  { value: "duplicate", label: "Duplicate" },
  { value: "not-now", label: "Not now" },
  { value: "wont-fix", label: "Won't fix" },
  { value: "needs-evidence", label: "Needs more evidence" },
  { value: "other", label: "Other" },
]);

/** How far a ranking correction reaches. */
export const SCOPE_CHOICES = Object.freeze([
  { value: "item", label: "Just this item" },
  { value: "similar", label: "Items like it" },
  { value: "all", label: "Everything with the same reason" },
]);

/** The kinds of work, in words. */
export const KIND_CHOICES = Object.freeze([
  { value: "fix", label: "Fix" },
  { value: "feature", label: "Feature" },
  { value: "maintenance", label: "Maintenance" },
  { value: "research", label: "Research" },
  { value: "report", label: "Report" },
  { value: "request", label: "Request" },
  { value: "other", label: "Other" },
]);

const WI_RE = /^wi_[0-9a-hjkmnp-tv-z]{26}$/;
const GOAL_RE = /^goal-\d{4}$/;

/**
 * The wire's empty reason, as the screen's own cause. Unreachable Thredz is a service that
 * did not answer (try again); anything else unreachable is a read that failed (goals, or
 * the harness's own folder), which trying again does not fix.
 */
export function causeOf(reason, group = "fromThredz") {
  switch (reason) {
    case "no-access":
      return "no-access";
    case "unreachable":
      return group === "fromThredz" ? "connection-failed" : "unreachable";
    case "unsupported":
      return "unsupported";
    case "filtered":
      return "filtered";
    case "not-indexed":
      return "not-indexed";
    default:
      return "no-data";
  }
}

/** One row of a group: its words, its status, its link and its one primary action. */
function rowOf(entry, hrn, workspaces) {
  const label = typeof entry?.label === "string" ? entry.label : "";
  const status = typeof entry?.status === "string" ? entry.status : null;
  const word = typeof entry?.statusWord === "string" ? entry.statusWord : null;
  const base = {
    key: `${entry?.kind}:${entry?.id}`,
    kind: String(entry?.kind ?? ""),
    id: String(entry?.id ?? ""),
    label,
    word,
    tone: STATUS_TONES[status] ?? "off",
    href: null,
    primary: null,
    detail: null,
  };
  if (entry?.kind === "item" && WI_RE.test(String(entry.id))) {
    const item = entry.item ?? {};
    const delivery = rowDelivery(workspaces?.get(entry.id) ?? null);
    return {
      ...base,
      href: hrefHarness(hrn, "work", "items", entry.id),
      detail:
        delivery ??
        (item.corrected !== undefined
          ? "Placed by a person"
          : item.ranking === "weights"
            ? "Ranked by your weights"
            : null),
      primary: {
        label: item.state === "proposed" ? "Review" : "Open",
        href: hrefHarness(hrn, "work", "items", entry.id),
      },
    };
  }
  if (entry?.kind === "runs") {
    const count = Number.isSafeInteger(entry.count) ? entry.count : 0;
    return { ...base, detail: count === 1 ? "1 run" : `${count} runs`, tone: "info" };
  }
  if (entry?.kind === "goal") {
    const source = `continuity-goal:${base.id}`;
    const p = entry.progress ?? {};
    const progress =
      Number.isFinite(p.current) && Number.isFinite(p.target)
        ? `${p.current} of ${p.target}${typeof p.unit === "string" ? ` ${p.unit}` : ""}`
        : null;
    return {
      ...base,
      detail: progress,
      primary: GOAL_RE.test(base.id)
        ? {
            label: "Track as work",
            op: "work.adopt",
            body: { source },
            twin: `crewhaus work adopt --from ${source} --harness ${hrn}`,
          }
        : null,
    };
  }
  if (entry?.kind === "plan") {
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    return { ...base, detail: steps.map((s) => `${s.title}: ${s.status}`).join(" · ") || null };
  }
  if (entry?.kind === "task") {
    return {
      ...base,
      // Home reads Thredz for the harness; the CLI cannot, so there is no twin.
      primary: {
        label: "Track as work",
        op: "work.adopt",
        body: { source: `thredz-task:${base.id}` },
        twin: null,
      },
    };
  }
  if (entry?.kind === "schedule") {
    // A row about ticks shows the command that runs its lane now; Home has no button for it.
    const twin = typeof entry.verb === "string" && entry.verb !== "" ? entry.verb : null;
    return {
      ...base,
      href: hrefHarness(hrn, "work", "schedule"),
      ...(twin !== null ? { twin } : {}),
    };
  }
  return base;
}

/**
 * The feed as the screen draws it: each group with its rows, the Proposed group split by
 * basis, and an empty state only where it says something useful. `workspaces` is the
 * `workspaces.list` answer's items, when the harness has any: a row says its pull request.
 */
export function feedModel(feed, hrn, workspaces = []) {
  const byWork = new Map(
    (Array.isArray(workspaces) ? workspaces : []).map((w) => [String(w?.work ?? ""), w]),
  );
  const sections =
    feed && typeof feed.sections === "object" && feed.sections !== null ? feed.sections : {};
  const nothing = GROUPS.every(
    (g) => !Array.isArray(sections[g.id]?.items) || sections[g.id].items.length === 0,
  );
  const groups = [];
  for (const group of GROUPS) {
    const section = sections[group.id] ?? {};
    const items = Array.isArray(section.items) ? section.items : [];
    if (items.length > 0) {
      const rows = items.map((entry) => rowOf(entry, hrn, byWork));
      const parts =
        group.id === "proposed" && Array.isArray(section.groups) && section.groups.length > 0
          ? section.groups.map((g) => ({
              heading: BASIS_HEADINGS[g.basis] ?? "Other",
              rows: rows.filter((r) => Array.isArray(g.items) && g.items.includes(r.id)),
            }))
          : [{ heading: null, rows }];
      const note =
        typeof section.note?.reason === "string"
          ? {
              reason: section.note.reason,
              verb: typeof section.note.verb === "string" ? section.note.verb : null,
            }
          : null;
      groups.push({
        id: group.id,
        heading: group.heading,
        parts,
        empty: null,
        truncated: section.truncated === true,
        ...(note !== null ? { note } : {}),
      });
      continue;
    }
    const empty = section.empty;
    if (empty === undefined) continue;
    const useful = empty.reason !== "no-data" || (group.id === "upNext" && nothing);
    if (!useful) continue;
    const cause = causeOf(empty.reason, group.id);
    // What `emptyFor` takes, not what it draws: it builds the words once, from these.
    groups.push({
      id: group.id,
      heading: group.heading,
      parts: [],
      empty: {
        cause,
        subject: group.id === "fromThredz" ? "Thredz" : group.heading.toLowerCase(),
        ...(typeof empty.remedy === "string" ? { detail: empty.remedy } : {}),
        ...(typeof empty.verb === "string" ? { verb: empty.verb } : {}),
        ...(cause === "connection-failed" ? { action: "Try again", retry: true } : {}),
      },
      truncated: false,
    });
  }
  return {
    groups,
    hidden: Array.isArray(feed?.hidden) && feed.hidden.includes("content"),
    anomalies: Number.isSafeInteger(feed?.anomalies) ? feed.anomalies : 0,
  };
}

/** A ref to one line of a conversation, whole: anything else is text and never a link. */
const SESSION_REF_RE = /^session:(sess_[0-9a-f]{16})#[1-9][0-9]{0,8}$/;

/**
 * The words an observed piece of evidence quotes, whether they were found in the message it
 * names, and the conversation that message is in. Null when it quotes nothing.
 */
export function quoteModel(e, hrn) {
  if (e?.label !== "observed" || typeof e.quote !== "string" || e.quote === "") return null;
  const session = typeof e.ref === "string" ? SESSION_REF_RE.exec(e.ref)?.[1] : undefined;
  return {
    text: e.quote,
    label: e.found === true ? WORK_COPY.quoteFound : WORK_COPY.quoteUnchecked,
    href: session === undefined ? null : hrefInspect(`${hrn}/session/${session}`),
  };
}

/** One piece of evidence: its line, and what it quotes. */
const evidenceItem = (hrn) => (e) => ({ line: evidenceLine(e), quote: quoteModel(e, hrn) });

/**
 * The one question a declined pull request asks: `ask` with the choices, for a caller who may
 * answer; the answer in words; or null when there is nothing to ask or it was skipped.
 */
export function declineReasonModel(asked, item, can, hrn) {
  if (asked?.state === "answered") {
    const label = DECLINE_CHOICES.find((c) => c.value === asked.reason)?.label;
    return label === undefined ? null : { answer: label };
  }
  if (asked?.state !== "ask" || can?.["h.run.submit"] !== true) return null;
  const wi = String(item?.id ?? "");
  return {
    ask: {
      choices: DECLINE_CHOICES,
      twinFor: (reason) => `crewhaus work decline-reason ${wi} --reason ${reason} --harness ${hrn}`,
      skipTwin: `crewhaus work decline-reason ${wi} --skip --harness ${hrn}`,
    },
  };
}

function evidenceLine(e) {
  const how = EVIDENCE_WORDS[e?.label] ?? "hypothesis — not observed";
  const when = typeof e?.observedAt === "string" ? ` (${e.observedAt.slice(0, 10)})` : "";
  const where = typeof e?.ref === "string" ? ` — ${e.ref}` : "";
  return `${how}${when}: ${String(e?.note ?? "")}${where}`;
}

/**
 * An item's page as the screen draws it: header, what's asked, done when, why, runs, history.
 * `hrn` is the harness its links are in.
 */
export function itemModel(detail, hrn = "") {
  const item = detail?.item ?? {};
  const content = detail?.content;
  const a = content?.assessment;
  const why =
    a === undefined
      ? null
      : {
          problem: String(a.problem ?? ""),
          audience: typeof a.audience === "string" ? a.audience : null,
          evidence:
            Array.isArray(a.evidence) && a.evidence.length > 0
              ? a.evidence.map(evidenceItem(hrn))
              : [{ line: WORK_COPY.usageUnknown, quote: null }],
          counter: Array.isArray(a.counterEvidence) ? a.counterEvidence.map(evidenceItem(hrn)) : [],
          impact: measured(a) ? null : WORK_COPY.impactUnknown,
          fit: [a.intentFit?.supports, a.intentFit?.conflicts].filter((s) => typeof s === "string"),
          doNothing: typeof a.doNothing === "string" ? a.doNothing : null,
          alternatives: Array.isArray(a.alternatives) ? a.alternatives.map(String) : [],
          levels: ["cost", "upkeep", "uncertainty", "reversibility"]
            .filter((k) => Number.isInteger(a[k]))
            .map((k) => `${k[0].toUpperCase()}${k.slice(1)}: ${LEVEL_WORDS[a[k]] ?? a[k]}`),
          measure: typeof a.measure === "string" ? a.measure : null,
        };
  return {
    id: String(item.id ?? ""),
    title: String(item.title ?? ""),
    state: String(item.state ?? ""),
    word: String(item.statusWord ?? ""),
    tone: STATUS_TONES[item.status] ?? "off",
    rev: Number.isSafeInteger(item.rev) ? item.rev : 1,
    facts: [
      typeof item.kind === "string"
        ? (KIND_CHOICES.find((k) => k.value === item.kind)?.label ?? item.kind)
        : null,
      Number.isInteger(item.priority) ? `Priority ${item.priority}` : null,
      typeof item.basis === "string" ? (BASIS_HEADINGS[item.basis] ?? null) : null,
      content?.source?.kind === "thredz-task" ? "From a Thredz task" : null,
      content?.source?.kind === "continuity-goal" ? "From a goal" : null,
    ].filter((f) => f !== null),
    hidden: Array.isArray(detail?.hidden) && detail.hidden.includes("content"),
    goal: typeof content?.goal === "string" ? content.goal : null,
    acceptance: Array.isArray(content?.acceptance) ? content.acceptance.map(String) : [],
    why,
    notes: Array.isArray(content?.notes)
      ? content.notes.map((n) => ({ at: String(n.at ?? ""), text: String(n.text ?? "") }))
      : [],
    delivered: Array.isArray(content?.delivered)
      ? content.delivered.map((d) => `${d.kind}: ${d.ref}`)
      : [],
    runs: Array.isArray(item.runs) ? item.runs.map(String) : [],
    history: Array.isArray(detail?.history) ? detail.history.map(historyLine) : [],
  };
}

/** Whether anything measured how many times this happened: usage, and nothing a person said. */
const measured = (a) =>
  Array.isArray(a?.evidence) &&
  a.evidence.some((e) => e?.label === "observed" && e?.kind === "observed-usage");

const VIA_WORDS = Object.freeze({
  home: "in Home",
  cli: "from the command line",
  sdk: "from the app",
  slack: "in Slack",
  tool: "by the harness",
  system: "by the system",
});
const EVENT_WORDS = Object.freeze({
  opened: "Opened",
  accepted: "Accepted",
  declined: "Declined",
  updated: "Changed",
  linked: "Run linked",
  ranked: "Moved",
  delivered: "Delivered",
  closed: "Closed",
  reopened: "Reopened",
});

function historyLine(h) {
  const what = EVENT_WORDS[h?.event] ?? String(h?.event ?? "");
  const where = VIA_WORDS[h?.via] ?? "";
  const outcome = typeof h?.outcome === "string" ? ` (${h.outcome})` : "";
  return `${String(h?.at ?? "")
    .slice(0, 16)
    .replace("T", " ")} · ${what}${outcome} ${where}`.trim();
}

/** "Add note"'s twin: the revision the page shows, and the note as the one placeholder. */
export function editTwin(wi, rev, hrn) {
  return `crewhaus work edit ${wi} --expect ${rev} --note <text> --harness ${hrn}`;
}

/** Decline's twin, with the reason the person picked. */
export function declineTwin(wi, reason, hrn) {
  return `crewhaus work decline ${wi} --reason ${reason} --harness ${hrn}`;
}

/** "Move above…"'s twin, with the item and the scope the person picked. */
export function rankTwin(wi, above, scope, hrn) {
  return `crewhaus work rank ${wi} --above ${above} --scope ${scope} --harness ${hrn}`;
}

/**
 * The actions an item's state allows, for a caller who may take them (`can` is `me.get`'s
 * answer). Each names its operation and its exact CLI twin, for the choices the page starts
 * with; the page renders it again as the person changes them. Home decides again.
 */
export function actionsFor(item, can, hrn) {
  const submit = can?.["h.run.submit"] === true;
  const control = can?.["h.control"] === true;
  const wi = String(item?.id ?? "");
  const shown = Number.isSafeInteger(item?.rev) && item.rev >= 1 ? item.rev : null;
  const rev = shown ?? 1;
  // Each twin spelled whole, so it reads as the command it is.
  const twins = {
    accept: `crewhaus work accept ${wi} --expect ${rev} --harness ${hrn}`,
    decline: declineTwin(wi, DECLINE_CHOICES[0].value, hrn),
    start: `crewhaus work start ${wi} --harness ${hrn}`,
    cancel: `crewhaus work cancel ${wi} --harness ${hrn}`,
    reopen: `crewhaus work reopen ${wi} --expect ${rev} --harness ${hrn}`,
    edit: editTwin(wi, rev, hrn),
  };
  const twin = (verb) => twins[verb];
  const out = [];
  if (item?.state === "proposed" && submit) {
    // An accept endorses the revision this read showed, so it sends that one; without a
    // revision there is nothing it could name, and no accept is offered.
    if (shown !== null)
      out.push({
        id: "accept",
        label: "Accept",
        op: "work.accept",
        twin: twin("accept"),
        body: { expect: shown },
        primary: true,
      });
    out.push({
      id: "decline",
      label: "Decline",
      op: "work.decline",
      twin: twin("decline"),
    });
  }
  if (item?.state === "open") {
    if (submit)
      out.push({
        id: "start",
        label: "Start now",
        op: "work.start",
        twin: twin("start"),
        primary: true,
      });
    if (control)
      out.push({ id: "cancel", label: "Cancel", op: "work.cancel", twin: twin("cancel") });
  }
  // A reopen endorses the revision this read showed too, and is offered only with one.
  if (item?.state === "closed" && submit && shown !== null) {
    out.push({
      id: "reopen",
      label: "Reopen",
      op: "work.reopen",
      twin: twin("reopen"),
      body: { expect: shown },
      primary: true,
    });
  }
  if (item?.state !== "closed" && submit) {
    out.push({
      id: "edit",
      label: "Edit",
      op: "work.update",
      twin: twin("edit"),
    });
  }
  return out;
}

/** The longest title a "Move above…" choice shows; the whole title is the option's tooltip. */
export const RANK_LABEL_MAX = 80;

/** "Move above…": the items it can be moved above (same state, not itself), and the scopes. */
export function rankControlModel(item, candidates, hrn) {
  const wi = String(item?.id ?? "");
  const options = (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c?.id !== wi && c?.state === item?.state && item?.state !== "closed")
    .map((c) => {
      const title = String(c.title ?? c.id);
      const chars = [...title];
      return {
        value: String(c.id),
        label:
          chars.length > RANK_LABEL_MAX ? `${chars.slice(0, RANK_LABEL_MAX - 1).join("")}…` : title,
        title,
      };
    });
  return {
    available: options.length > 0,
    label: "Move above…",
    options,
    scopes: SCOPE_CHOICES,
    twin: options.length > 0 ? rankTwin(wi, options[0].value, SCOPE_CHOICES[0].value, hrn) : null,
  };
}

function twinLine(command) {
  if (typeof command !== "string" || command === "") return null;
  return el("div", { class: "twin" }, [
    el("span", { class: "twin-label", text: "CLI" }),
    el("code", { class: "twin-cmd", tabindex: "0", text: command }),
  ]);
}

function errorText(answer) {
  return WORK_COPY.notDone(whyNotMade(answer));
}

/**
 * Run `go` once at a time. The buttons are held with aria-disabled and never `disabled`, which
 * would drop the reader's focus: a refused action leaves them where they were.
 */
async function once(buttons, go) {
  if (buttons.some((button) => button.getAttribute("aria-disabled") === "true")) return;
  for (const button of buttons) button.setAttribute("aria-disabled", "true");
  try {
    await go();
  } finally {
    for (const button of buttons) button.removeAttribute("aria-disabled");
  }
}

/** Half-typed text, kept across a redraw by where it was typed. */
const drafts = new Map();

function draftField(key, attrs, multiline = false) {
  const field = el(multiline ? "textarea" : "input", { class: "input", ...attrs });
  field.value = drafts.get(key) ?? "";
  field.addEventListener("input", () => drafts.set(key, field.value));
  return field;
}

function select(id, choices) {
  return el(
    "select",
    { id, class: "input" },
    choices.map((c) =>
      el("option", {
        value: c.value,
        text: c.label,
        ...(typeof c.title === "string" && c.title !== c.label ? { title: c.title } : {}),
      }),
    ),
  );
}

/** Set a twin line's command to what the controls beside it now say. */
function retwin(line, command) {
  const code = line?.querySelector(".twin-cmd");
  if (code) code.textContent = command;
}

/** Evidence as a list: each line, and what it quotes as a quotation with its label. */
function evidenceList(items, id) {
  return el(
    "ul",
    {},
    items.map((item, i) =>
      el("li", {}, [item.line, item.quote === null ? null : quoteBlock(item.quote, `${id}-${i}`)]),
    ),
  );
}

function quoteBlock(quote, id) {
  return el("figure", { class: "project-quote" }, [
    el("blockquote", { "aria-labelledby": id, text: quote.text }),
    el("figcaption", {}, [
      el("span", { id, class: "muted", text: quote.label }),
      quote.href === null
        ? null
        : [" · ", el("a", { href: quote.href, text: WORK_COPY.openSession })],
    ]),
  ]);
}

/** The card that asks why a pull request was declined, or says what was answered. */
/**
 * The question, its answer, or nothing, from {@link declineReasonModel}. An answer Home did
 * not keep stays typed, says why, and leaves the reader on the button they pressed.
 */
export function declineReasonCard(model, { wi, ref, after }) {
  if (model === null) return null;
  if (model.ask === undefined) {
    return el("p", { text: `Declined because: ${model.answer.toLowerCase()}` });
  }
  const { ask } = model;
  const name = `work-why-${wi}`;
  const key = `${wi}:why-note`;
  const radios = ask.choices.map((c) =>
    el("input", { type: "radio", name, id: `${name}-${c.value}`, value: c.value }),
  );
  const kept = drafts.get(`${wi}:why`);
  for (const radio of radios) radio.checked = radio.value === kept;
  const note = draftField(key, { id: `${name}-note`, type: "text", maxlength: "4096" });
  const status = el("p", { class: "muted", role: "status" });
  const twins = el("div", {}, [twinLine(ask.twinFor(kept ?? "<reason>")), twinLine(ask.skipTwin)]);
  const save = el("button", { class: "btn btn-primary", type: "submit", text: "Save" });
  const skip = el("button", { class: "btn", type: "button", text: "Skip" });
  const send = (body, words) =>
    once([save, skip], async () => {
      const done = await createAction("work.declineReason", { params: { ref } }).run({ body });
      if (!wasMade(done)) {
        status.textContent = errorText(done);
        announce(status.textContent);
        return;
      }
      drafts.delete(key);
      drafts.delete(`${wi}:why`);
      await after(done, words);
    });
  const form = el("form", { class: "work-why", "aria-labelledby": name }, [
    el("fieldset", {}, [
      el("legend", { id: name, text: WORK_COPY.whyDeclined }),
      el("p", { class: "muted", text: WORK_COPY.whyDeclinedHelp }),
      el(
        "p",
        { class: "work-scope" },
        ask.choices.map((c, i) =>
          el("label", { for: `${name}-${c.value}` }, [radios[i], " ", c.label]),
        ),
      ),
      el("p", {}, [el("label", { for: `${name}-note`, text: "Note (optional)" }), " ", note]),
      el("p", {}, [save, " ", skip]),
    ]),
    status,
    twins,
  ]);
  form.addEventListener("change", (event) => {
    const reason = event.target?.value;
    if (event.target?.name !== name) return;
    drafts.set(`${wi}:why`, reason);
    retwin(twins, ask.twinFor(reason));
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const reason = radios.find((radio) => radio.checked)?.value;
    if (reason === undefined) {
      status.textContent = "Choose a reason, or skip.";
      radios[0].focus();
      return;
    }
    const said = note.value.trim();
    await send({ reason, ...(said !== "" ? { note: note.value } : {}) }, WORK_COPY.answerSaved);
  });
  skip.addEventListener("click", () => void send({ reason: "skipped" }, WORK_COPY.answerSkipped));
  return form;
}

function drawGroups(host, model, refresh) {
  clear(host);
  if (model.hidden) host.appendChild(el("p", { class: "muted", text: WORK_COPY.noContent }));
  for (const group of model.groups) {
    const section = el("section", { class: "work-group", "aria-labelledby": `work-${group.id}` }, [
      el("h3", { id: `work-${group.id}`, text: group.heading }),
    ]);
    if (group.empty !== null) {
      const { retry, ...empty } = group.empty;
      section.appendChild(
        emptyFor(retry === true && refresh !== undefined ? { ...empty, onAction: refresh } : empty),
      );
    }
    for (const part of group.parts) {
      if (part.heading !== null) section.appendChild(el("h4", { text: part.heading }));
      section.appendChild(
        el(
          "ul",
          { class: "work-rows" },
          part.rows.map((row) =>
            el("li", { class: "work-row", dataset: { key: row.key } }, [
              row.href !== null
                ? el("a", { href: row.href, text: row.label })
                : el("span", { text: row.label }),
              row.word !== null ? [" ", statusBadge(row.tone, row.word)] : null,
              row.detail !== null ? el("span", { class: "muted", text: ` · ${row.detail}` }) : null,
              row.primary !== null && row.primary.op !== undefined ? actionButton(row) : null,
              row.twin !== undefined ? twinLine(row.twin) : null,
            ]),
          ),
        ),
      );
    }
    if (group.note !== undefined) {
      section.appendChild(el("p", { class: "muted", text: group.note.reason }));
      const twin = twinLine(group.note.verb);
      if (twin !== null) section.appendChild(twin);
    } else if (group.truncated)
      section.appendChild(el("p", { class: "muted", text: "Showing the first hundred." }));
    host.appendChild(section);
  }
}

let currentHarness = null;

function actionButton(row) {
  const status = el("span", { class: "muted", role: "status" });
  const button = el("button", { class: "btn", type: "button", text: row.primary.label });
  button.addEventListener("click", () =>
    once([button], async () => {
      const done = await createAction(row.primary.op, { params: { h: currentHarness } }).run({
        body: row.primary.body,
      });
      status.textContent = wasMade(done) ? WORK_COPY.tracked : errorText(done);
      announce(status.textContent);
    }),
  );
  return el("span", { class: "row-actions" }, [
    " ",
    button,
    " ",
    status,
    twinLine(row.primary.twin),
  ]);
}

function addForm(ctx, onAdded) {
  const key = (name) => `${ctx.id}:add:${name}`;
  const title = draftField(key("title"), {
    id: "work-add-title",
    type: "text",
    maxlength: "200",
    autocomplete: "off",
  });
  const goal = draftField(key("goal"), { id: "work-add-goal", rows: "3", maxlength: "8192" }, true);
  const done = draftField(key("done"), { id: "work-add-done", rows: "3" }, true);
  const kind = select("work-add-kind", KIND_CHOICES);
  kind.value = "request";
  const status = el("p", { class: "muted", role: "status" });
  const newAction = () => createAction("work.create", { params: { h: ctx.id } });
  let action = newAction();
  const submit = el("button", {
    class: "btn btn-primary",
    type: "submit",
    text: WORK_COPY.addWork,
  });
  const form = el("form", { class: "work-add", "aria-labelledby": "work-add-heading" }, [
    el("h3", { id: "work-add-heading", text: WORK_COPY.addWork }),
    el("p", {}, [el("label", { for: "work-add-title", text: "What should it do?" }), " ", title]),
    el("p", {}, [
      el("label", { for: "work-add-goal", text: "What's asked (optional)" }),
      " ",
      goal,
    ]),
    el("p", {}, [
      el("label", { for: "work-add-done", text: "Done when, one per line (optional)" }),
      " ",
      done,
    ]),
    el("p", {}, [el("label", { for: "work-add-kind", text: "Kind" }), " ", kind]),
    el("p", {}, [submit]),
    status,
    twinLine(`crewhaus work add --title <title> --harness ${ctx.id}`),
  ]);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (title.value.trim() === "") {
      status.textContent = "Give it a title.";
      title.focus();
      return;
    }
    await once([submit], async () => {
      const criteria = done.value
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "");
      const answer = await action.run({
        body: {
          title: title.value.trim(),
          kind: kind.value,
          ...(goal.value.trim() !== "" ? { goal: goal.value } : {}),
          ...(criteria.length > 0 ? { acceptance: criteria } : {}),
        },
      });
      // Home has answered this one for good, so the next press is another request.
      if (answer.ok) action = newAction();
      if (wasMade(answer)) {
        for (const name of ["title", "goal", "done"]) drafts.delete(key(name));
        title.value = "";
        goal.value = "";
        done.value = "";
        status.textContent = WORK_COPY.added;
        announce(WORK_COPY.added);
        onAdded();
        return;
      }
      status.textContent = errorText(answer);
    });
  });
  return form;
}

async function canOf() {
  const me = await call("me.get");
  return me.ok && typeof me.body?.can === "object" && me.body.can !== null ? me.body.can : {};
}

export async function renderWork(root, ctx) {
  const wi = ctx?.route?.workItem;
  if (typeof wi === "string") return renderWorkItem(root, ctx, wi);
  currentHarness = ctx.id;
  clear(root);
  const heading = el("h2", { tabindex: "-1", text: WORK_COPY.title });
  const groups = el("div", { class: "work-groups" });
  root.appendChild(heading);
  root.appendChild(groups);
  const can = await canOf();
  const refresh = async (retried = false) => {
    const [feed, workspaces] = await Promise.all([
      call("work.feed", { params: { h: ctx.id } }),
      call("workspaces.list", { params: { h: ctx.id }, query: { limit: "500" } }),
    ]);
    // Never redraw under the reader's focus: the next refresh catches up. "Try again" is
    // the reader asking for the redraw, so it redraws and puts focus back on the heading.
    if (!retried && groups.contains(document.activeElement) && groups.childElementCount > 0) return;
    if (retried) heading.focus();
    if (!feed.ok) {
      clear(groups);
      groups.appendChild(
        emptyFor({
          cause: feed.status === 403 ? "no-access" : "connection-failed",
          subject: "Home",
          detail: feed.error?.message,
        }),
      );
      return;
    }
    const delivered = workspaces.ok ? workspaces.body?.items : [];
    drawGroups(groups, feedModel(feed.body, ctx.id, delivered), () => refresh(true));
  };
  await refresh();
  if (can["h.run.submit"] === true) root.appendChild(addForm(ctx, () => refresh()));
  return undefined;
}

export async function renderWorkItem(root, ctx, wi) {
  currentHarness = ctx.id;
  clear(root);
  // In the crumb line the run and session pages use, never a bare inline link.
  const back = el("div", { class: "crumb-line" }, [
    el("a", { href: hrefHarness(ctx.id, "work", "items"), text: WORK_COPY.back }),
  ]);
  if (!WI_RE.test(wi)) {
    root.appendChild(back);
    root.appendChild(el("p", { text: "There is no such work item." }));
    return undefined;
  }
  const ref = `${ctx.id}/work/${wi}`;
  const [detail, can, list, workspaces] = await Promise.all([
    call("work.get", { params: { ref } }),
    canOf(),
    call("work.list", { params: { h: ctx.id } }),
    call("workspaces.list", { params: { h: ctx.id }, query: { limit: "500" } }),
  ]);
  // Only an item the list names has a workspace to read; one past the list is asked for.
  const listed = workspaces.ok && Array.isArray(workspaces.body?.items) ? workspaces.body : null;
  const known =
    listed === null || listed.truncated !== undefined || listed.items.some((w) => w?.work === wi);
  const workspace = known ? await call("workspaces.get", { params: { ref } }) : null;
  const ws = workspace?.ok === true ? (workspace.body?.workspace ?? null) : null;
  if (!detail.ok) {
    root.appendChild(back);
    root.appendChild(el("h2", { text: WORK_COPY.title }));
    root.appendChild(el("p", { text: errorText(detail) }));
    return undefined;
  }
  const model = itemModel(detail.body, ctx.id);
  const heading = el("h2", { tabindex: "-1", class: "work-text", text: model.title });
  root.appendChild(back);
  root.appendChild(heading);
  const outcome = el("p", {}, [
    statusBadge(model.tone, model.word),
    model.facts.length > 0 ? ` · ${model.facts.join(" · ")}` : "",
  ]);
  root.appendChild(outcome);
  if (model.hidden) root.appendChild(el("p", { class: "muted", text: WORK_COPY.noContent }));
  const block = (title, children) =>
    el("section", { class: "work-text", "aria-label": title }, [
      el("h3", { text: title }),
      ...children,
    ]);
  if (model.goal !== null)
    root.appendChild(block("What's asked", [el("p", { class: "prewrap", text: model.goal })]));
  if (model.acceptance.length > 0) {
    root.appendChild(
      block("Done when", [
        el(
          "ul",
          {},
          model.acceptance.map((c) => el("li", { text: c })),
        ),
      ]),
    );
  }
  if (model.why !== null) {
    const w = model.why;
    root.appendChild(
      block("Why", [
        el("p", { text: w.problem }),
        w.audience !== null ? el("p", { text: `Who it affects: ${w.audience}` }) : null,
        el("h4", { text: "Evidence" }),
        evidenceList(w.evidence, `evidence-${wi}`),
        w.impact !== null ? el("p", { class: "muted", text: w.impact }) : null,
        w.counter.length > 0
          ? [el("h4", { text: "Against it" }), evidenceList(w.counter, `against-${wi}`)]
          : null,
        w.fit.length > 0 ? el("p", { text: `Fit with its purpose: ${w.fit.join(" ")}` }) : null,
        w.doNothing !== null ? el("p", { text: `If nothing is done: ${w.doNothing}` }) : null,
        w.alternatives.length > 0
          ? el("p", { text: `Alternatives: ${w.alternatives.join("; ")}` })
          : null,
        w.levels.length > 0 ? el("p", { text: w.levels.join(" · ") }) : null,
        w.measure !== null ? el("p", { text: `How we'd know it worked: ${w.measure}` }) : null,
      ]),
    );
  }
  if (model.notes.length > 0) {
    root.appendChild(
      block("Notes", [
        el(
          "ul",
          {},
          model.notes.map((n) => el("li", { text: `${n.at.slice(0, 10)}: ${n.text}` })),
        ),
      ]),
    );
  }
  const deliveryAt = root.childElementCount;
  if (model.runs.length > 0) {
    root.appendChild(
      block("Runs", [
        el(
          "ul",
          {},
          model.runs.map((run) =>
            el("li", {}, [el("a", { href: hrefHarness(ctx.id, "work", "runs", run), text: run })]),
          ),
        ),
      ]),
    );
  }
  root.appendChild(
    block("History", [
      el(
        "ul",
        {},
        model.history.map((h) => el("li", { text: h })),
      ),
    ]),
  );

  const status = el("p", { class: "muted", role: "status", "aria-live": "polite" });
  const after = async (answer, words) => {
    if (wasMade(answer)) {
      announce(words);
      await renderWorkItem(root, ctx, wi);
      return;
    }
    status.textContent = errorText(answer);
  };
  // Under the item's status, where the outcome is.
  const why = declineReasonCard(
    declineReasonModel(detail.body?.declineReason, detail.body.item, can, ctx.id),
    {
      wi,
      ref,
      after: async (answer, words) => {
        await after(answer, words);
        // The question is gone from the page, so the reader starts from its title.
        root.querySelector("h2")?.focus();
      },
    },
  );
  if (why !== null) outcome.after(why);
  // What it delivered and its workspace, in the place the Delivered section always had.
  const delivery = deliverySections({
    delivered: deliveredModel(detail.body?.content?.delivered, model.title, ws),
    publish: publishModel(ws, detail.body.item, can, ctx.id),
    merge: mergeModel(ws, detail.body.item, can, ctx.id),
    workspace: workspaceModel(ws, ctx.id),
    ref,
    after,
  });
  const anchor = root.children[deliveryAt] ?? null;
  for (const section of delivery) root.insertBefore(section, anchor);
  const actions = el("section", { "aria-label": "Actions" }, [el("h3", { text: "Actions" })]);
  for (const a of actionsFor(detail.body.item, can, ctx.id)) {
    const row = el("div", { class: "work-action" });
    if (a.id === "decline") {
      const reason = select(`work-decline-${wi}`, DECLINE_CHOICES);
      const note = draftField(`${wi}:decline-note`, {
        id: `work-decline-note-${wi}`,
        type: "text",
        maxlength: "4096",
      });
      const button = el("button", { class: "btn", type: "button", text: a.label });
      button.addEventListener("click", () =>
        once([button], async () => {
          const done = await createAction(a.op, { params: { ref } }).run({
            body: {
              reason: reason.value,
              ...(note.value.trim() !== "" ? { note: note.value } : {}),
            },
          });
          if (wasMade(done)) drafts.delete(`${wi}:decline-note`);
          await after(done, WORK_COPY.declined);
        }),
      );
      reason.addEventListener("change", () => retwin(row, declineTwin(wi, reason.value, ctx.id)));
      row.append(
        el("label", { for: `work-decline-${wi}`, text: "Reason" }),
        " ",
        reason,
        " ",
        el("label", { for: `work-decline-note-${wi}`, text: "Note (optional)" }),
        " ",
        note,
        " ",
        button,
      );
    } else if (a.id === "edit") {
      const note = draftField(`${wi}:note`, {
        id: `work-note-${wi}`,
        type: "text",
        maxlength: "4096",
      });
      const button = el("button", { class: "btn", type: "button", text: "Add note" });
      button.addEventListener("click", async () => {
        if (note.value.trim() === "") return;
        await once([button], async () => {
          const done = await createAction(a.op, { params: { ref } }).run({
            body: { expect: model.rev, note: note.value },
          });
          if (wasMade(done)) drafts.delete(`${wi}:note`);
          await after(done, WORK_COPY.saved);
        });
      });
      row.append(el("label", { for: `work-note-${wi}`, text: "Note" }), " ", note, " ", button);
    } else {
      const button = el("button", {
        class: a.primary === true ? "btn btn-primary" : "btn",
        type: "button",
        text: a.label,
      });
      const words = {
        accept: WORK_COPY.accepted,
        start: WORK_COPY.started,
        cancel: WORK_COPY.cancelled,
        reopen: WORK_COPY.reopened,
      }[a.id];
      button.addEventListener("click", () =>
        once([button], async () => {
          await after(
            await createAction(a.op, { params: { ref } }).run({ body: a.body ?? {} }),
            words,
          );
        }),
      );
      row.append(button);
    }
    const line = twinLine(a.twin);
    if (line !== null) row.append(" ", line);
    actions.appendChild(row);
  }
  const rank = rankControlModel(detail.body.item, list.ok ? list.body?.items : [], ctx.id);
  if (rank.available && can["h.run.submit"] === true) {
    const above = select(`work-rank-above-${wi}`, rank.options);
    const scopes = el("fieldset", { class: "work-scope" }, [
      el("legend", { text: "How far it reaches" }),
      ...rank.scopes.map((s, i) =>
        el("label", {}, [
          el("input", {
            type: "radio",
            name: `work-rank-scope-${wi}`,
            value: s.value,
            ...(i === 0 ? { checked: true } : {}),
          }),
          s.label,
        ]),
      ),
    ]);
    const button = el("button", { class: "btn", type: "button", text: "Move" });
    const scopeOf = () =>
      root.querySelector(`input[name="work-rank-scope-${wi}"]:checked`)?.value ?? "item";
    button.addEventListener("click", () =>
      once([button], async () => {
        const done = await createAction("work.rank", { params: { ref } }).run({
          body: { below: above.value, scope: scopeOf() },
        });
        await after(done, WORK_COPY.moved);
      }),
    );
    const rankRow = el("div", { class: "work-action" }, [
      el("label", { for: `work-rank-above-${wi}`, text: rank.label }),
      " ",
      above,
      scopes,
      button,
      " ",
      twinLine(rank.twin),
    ]);
    const rerank = () => retwin(rankRow, rankTwin(wi, above.value, scopeOf(), ctx.id));
    above.addEventListener("change", rerank);
    scopes.addEventListener("change", rerank);
    actions.appendChild(rankRow);
  }
  root.appendChild(actions);
  root.appendChild(status);
  heading.focus();
  return undefined;
}
