/**
 * New harness (`#/harnesses/new`): from "what would you like help with?" to a harness on
 * this computer, in a creation session Home keeps (#515). Four pages: what it works from,
 * the questions, what it may do, and the summary. `?session=<id>` opens a session at the
 * first page that is not done, so a setup picked up later continues where it stopped.
 *
 * Everything a source or a model said is drawn as text, never markup, and a link is shown
 * in full and cannot be followed from here. A session answers what its caller may see, and
 * the buttons send only what this screen asked for: nothing read is written back.
 *
 * Every call goes through `v1.js` by operation id. DOM by `createElement` and
 * `textContent` only. The models below are pure, so the tests read them without a DOM.
 */

import { api } from "../api.js";
import { clear, el, statusBadge } from "../dom.js";
import { hrefFleet, hrefHarness } from "../router.js";
import { announce } from "../ui/live.js";
import { call, createAction, discover } from "../v1.js";
import { PRESET_WORDS } from "./authority.js";

/** The words the screen says, in one place. */
export const CREATE_COPY = Object.freeze({
  start: "What would you like help with?",
  resume: "Pick up where you left off",
  shapes: "Start from a shape instead",
  templates: "Templates from your registry",
  reads: "Reading runs nothing. Installing or running anything needs your OK later.",
  noModel: "Nothing you add is sent to a model while you set this up.",
  noSources: "Nothing added yet. You can go on without it.",
  unknown: "I don't know yet",
  understood: "What I understand",
  agreement: "What it may do",
  ownerFirst:
    "The owner has to approve some of these. Until then the harness starts with the safer settings.",
  ownerWaiting:
    "It starts with the safer settings. The owner was asked to approve the ones you chose.",
  ship: "Merging, deploying and new permissions always ask a person.",
  next: "Build and rehearse arrive with the next update. Finish now with the CLI:",
  compile: "crewhaus compile crewhaus.yaml -o dist",
  cancelled: "This setup was cancelled.",
  removed: "This harness was removed.",
  busy: (what) => `Working: ${what}`,
  saving: "Saving.",
  reading: "Reading your sources.",
  creating: "Creating your harness.",
  removing: "Removing.",
  adding: "Adding your files.",
  picked: "Files are added as soon as you pick them. Text, Markdown, CSV, JSON, YAML or logs.",
  choose: "Pick one of the choices.",
  stillSaving: "Something is still being saved. Pick the files again when it is done.",
  unreadable: "Not done: ",
});

/** The pages, in order. */
export const PAGES = Object.freeze([
  Object.freeze({ id: "context", title: "What it works from" }),
  Object.freeze({ id: "questions", title: "A few questions" }),
  Object.freeze({ id: "agreement", title: CREATE_COPY.agreement }),
  Object.freeze({ id: "summary", title: "Check and create" }),
]);

/**
 * The word beside a page's title. A setup with no questions never asked any, so that page is
 * skipped, not done. Pure.
 */
export function pageWord(id, at, session) {
  const i = PAGES.findIndex((p) => p.id === id);
  if (i === at) return "now";
  if (id === "questions" && session && list(session.questions).length === 0) return "skipped";
  return i < at ? "done" : "later";
}

/** Why a source, or a part of one, was left out. A reason not listed is shown as it is. */
const OMITTED_WORDS = Object.freeze({
  "secret-shaped": "it looks like a secret file",
  binary: "it is not text",
  "too-large": "it is too large",
  encrypted: "it is encrypted",
  unsupported: "this kind of file can't be read yet",
  "outside-root": "it is outside the folder",
  link: "it is a link to another file",
  submodule: "it is another repository",
  "cap-reached": "there was too much to read",
  excluded: "you left it out",
  instructions: "this text looked like instructions to an AI",
  unreadable: "it could not be read",
  "private-address": "the address is on a private network",
  "redirect-refused": "the link leads somewhere it can't be followed",
});

/** What a stopped step needs from a person. */
export const REMEDY_WORDS = Object.freeze({
  "connect-github":
    "Home has no token for the repository. Set the variable it is in where Home runs, then try again.",
  "await-org-approval": "Your organization's admin has to approve access first.",
  "install-app-on-repo": "Give access to this repository, then try again.",
  "set-model-credential": "Set a model key, then try again.",
  "allow-code-execution": "Running code needs your OK first.",
  "answer-question": "Answer the questions first.",
  "fix-spec": "One of the answers does not make a valid harness. Change it, then try again.",
  "rate-limited": "The service asked to wait. Try again in a few minutes.",
  "rediscover-sources": "Read the sources again.",
  "install-runtime-packages": "The runtime packages have to be installed first.",
  "owner-acknowledgement": "The owner has to confirm this first.",
  "resolve-conflict": "Something else is already there. Pick another folder.",
});

const list = (value) => (Array.isArray(value) ? value : []);
const stepOf = (session, id) => list(session?.steps).find((s) => s?.step === id);

/** Each source as its row says it: what it is, and whether it was read. Pure. */
export function sourceRows(session) {
  return list(session?.sources).map((source) => {
    const reason = String(source.reason ?? "");
    const why = OMITTED_WORDS[reason] ?? (reason === "" ? "it was not read" : reason);
    const read =
      source.included === false
        ? { tone: "off", word: "Left out" }
        : source.read === "read"
          ? { tone: "ok", word: "Read" }
          : source.read === "omitted"
            ? { tone: "warn", word: `Not read: ${why}` }
            : { tone: "info", word: "Not read yet" };
    return {
      id: String(source.id),
      // A link or a name in full, as text. A folder the caller may not see has no name here.
      label: source.target === null ? "A folder on Home's computer" : String(source.target),
      ...read,
      included: source.included !== false,
      waiting: source.included !== false && source.read === undefined,
    };
  });
}

/** The answer a question starts from: the person's, what a source says, or its default. Pure. */
export function startingAnswer(question, session) {
  if (question.answer !== undefined && question.answer !== "unknown") return question.answer;
  if (question.id === "repo") {
    // A repository in a folder on Home's computer is named by its path, which is no answer here.
    const repo = list(session?.sources).find(
      (s) => s.kind === "repo" && s.included !== false && /^[^/\\\s]+\/[^/\\\s]+$/.test(s.target),
    );
    if (repo !== undefined) return repo.target;
  }
  if (question.id === "checks" && question.answer === undefined) {
    const found = list(session?.agreement?.checks)[0];
    if (Array.isArray(found)) return found.join(" ");
  }
  return question.answer === "unknown" || question.default === undefined ? "" : question.default;
}

/** Every job Home's list names, whatever state it is in. Pure. */
export const jobRows = (body) => [
  ...list(body?.pending),
  ...list(body?.running),
  ...list(body?.recent),
];

/**
 * Whether the sources are being read: the step is at work, or a job for this session waits
 * for its turn or runs. Pure.
 */
export function isReading(session, jobs = []) {
  return (
    stepOf(session, "discover")?.state === "working" ||
    list(jobs).some((j) => j?.crs === session?.id && ["pending", "running"].includes(j.state))
  );
}

/** Why this session's last job ended without its step saying so, when it did. Pure. */
export function jobProblem(session, jobs) {
  if (stepOf(session, "discover")?.state !== "pending") return null;
  const last = list(jobs)
    .filter((j) => j?.crs === session?.id)
    .sort((a, b) => String(a.enqueuedAt ?? "").localeCompare(String(b.enqueuedAt ?? "")))
    .at(-1);
  if (last === undefined || !["failed", "interrupted", "cancelled"].includes(last.state)) {
    return null;
  }
  return `Your sources were not read: ${typeof last.error === "string" ? last.error : "the job stopped early"}`;
}

/**
 * The page a session opens at: the first that is not done. A finished or cancelled session
 * opens at its summary. Pure.
 */
export function firstOpenPage(session, jobs = []) {
  if (session?.state !== "open") return "summary";
  const rows = sourceRows(session);
  if (isReading(session, jobs) || rows.some((row) => row.waiting)) return "context";
  const questions = list(session.questions);
  const answered = questions.filter((q) => q.answer !== undefined);
  const agreed = (session.agreement?.rev ?? 0) > 0;
  if (rows.length === 0 && answered.length === 0 && !agreed) return "context";
  if (answered.length < questions.length) return "questions";
  return agreed ? "summary" : "agreement";
}

/**
 * Where a session goes when its sources are no longer being read, and what is said of it:
 * on to the first page that is not done, or back to the sources when something stopped. Pure.
 */
export function afterReading(session, jobs = []) {
  const next = firstOpenPage(session, jobs);
  const stopped = stoppedSteps(session);
  const failed = next === "context" || stopped.some((s) => s.step === "discover");
  return {
    page: stopped.length > 0 ? "context" : next,
    said: failed ? "Reading stopped." : "Your sources are read.",
    button: failed ? "See what stopped" : "Go on",
  };
}

const NOT_THE_INPUT = ["session_busy", "session_illegal", "command_rejected"];

/**
 * Whether a refusal is about what was typed or picked, so it belongs to its field. One about
 * Home, the caller or the state of the setup belongs to the page. Pure.
 */
export const refusesInput = (answer) =>
  [400, 404, 409, 413, 422].includes(answer?.status) &&
  !NOT_THE_INPUT.includes(answer.error?.reason);

/** Why a file over the limit is not added. Pure. */
export const tooLarge = (name, maxBytes) =>
  `${name} is too large. A file can be up to ${Math.floor(maxBytes / (1024 * 1024))} MB.`;

/** Why Home did not take a file, by its name; `more` when the ones after it were not sent. Pure. */
export function fileRefusal(name, { error }, more = false) {
  const most = error?.reason === "body_too_large" ? error.details?.maxBytes : undefined;
  if (typeof most === "number") return tooLarge(name, most);
  const what = more ? `${name} and the files after it were` : `${name} was`;
  return `${what} not added. ${String(error?.message ?? "")}`.trim();
}

/** The steps that stopped, with what each needs. Pure. */
export function stoppedSteps(session) {
  const words = { context: "Adding sources", discover: "Reading your sources" };
  const more = { reflect: "Understanding them", agreement: "The agreement", generate: "Creating" };
  return list(session?.steps)
    .filter((s) => ["failed", "needs-user-action", "unknown"].includes(s.state))
    .map((s) => ({
      step: String(s.step),
      text: `${words[s.step] ?? more[s.step] ?? String(s.step)} stopped. ${REMEDY_WORDS[s.remedy] ?? "Try again."}`,
    }));
}

/** The agreement as the form draws it: one entry per row, with the control it gets. Pure. */
export function agreementModel(agreement) {
  const rows = list(agreement?.rows);
  const pending = new Set(list(agreement?.pending).map(String));
  const controls = { preset: "preset", budget: "budget", "local-checks": "checks-here" };
  return {
    rev: Number(agreement?.rev ?? 0),
    footer: String(agreement?.footer ?? ""),
    checks: list(agreement?.checks).map((argv) => list(argv).map(String)),
    // Known and not required now: drawn unticked, so one left out can be picked again.
    suggested: list(agreement?.suggestedChecks).map((check) => list(check?.argv).map(String)),
    checksHere: agreement?.checksOnThisComputer === true,
    waitsForOwner: pending.size > 0,
    rows: rows.map((row) => ({
      id: String(row.id),
      label: String(row.label),
      tick: String(row.control?.line ?? row.label),
      control: controls[row.id] ?? (row.id === "checks" ? "checks" : "shown"),
      value: row.value ?? null,
      consequence: String(row.consequence ?? ""),
      paths: list(row.paths).map(String),
      pending: pending.has(String(row.id)),
    })),
  };
}

/**
 * The edit a saved form sends: only the parts it drew a control for. What it leaves out
 * keeps its value on the server. Pure.
 */
export function agreementEdit(model, form) {
  const has = (control) => model.rows.some((row) => row.control === control);
  return {
    expectedRev: model.rev,
    ...(has("preset") && form.preset !== null ? { preset: form.preset } : {}),
    ...(model.checks.length + model.suggested.length > 0 ? { checks: form.checks } : {}),
    ...(has("checks-here") ? { checksOnThisComputer: form.checksHere } : {}),
    ...(has("budget") ? { rows: { budget: form.budget } } : {}),
  };
}

/**
 * Whether a text is the name of an environment variable: capitals, digits and underscores.
 * A token is not one, so a pasted token is never sent. Pure.
 */
export const isVariableName = (text) => /^[A-Z][A-Z0-9_]{0,63}$/.test(String(text ?? ""));

/**
 * The connection Home already has to a repository, when the person named no other variable
 * for its token. Pure.
 */
export function connectedAs(items, repo, variable) {
  const found = list(items).find((c) => String(c?.repo ?? "").toLowerCase() === repo.toLowerCase());
  if (found === undefined) return {};
  const held = found.credentialRef?.name ?? "";
  if (variable === "" || variable === held) return { connection: String(found.id) };
  return {
    problem:
      held === ""
        ? "Home already has this repository, with no token. Disconnect it first with: crewhaus repo remove"
        : `Home already reads this repository's token from ${held}. Leave this empty to use it.`,
  };
}

/** A spending limit a person typed: dollars, or nothing at all for no limit. Pure. */
export function budgetOf(text) {
  const raw = String(text ?? "")
    .trim()
    .replace(/^\$/, "");
  if (raw === "") return { ok: true, value: null };
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? { ok: true, value } : { ok: false };
}

/** What the summary says about a harness's state. Pure. */
export function summaryModel(session) {
  const made = typeof session?.harness === "string" ? session.harness : null;
  // One that was being set up when its files were removed can still be made again.
  const removed = session?.removed === true && session.state !== "open";
  return {
    state:
      session?.state === "cancelled"
        ? "cancelled"
        : removed
          ? "removed"
          : made === null
            ? "ready"
            : "made",
    harness: made,
    folder: typeof session?.folder === "string" ? session.folder : null,
    waiting: typeof session?.approval === "string",
    missing: list(session?.missing).map(String),
    credentials: list(session?.deployment?.credentialNames).map(String),
    connections: list(session?.deployment?.requiredConnections).map(String),
  };
}

/** A text as a sentence: it ends once. Pure. */
export const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * What Home understands, as lines: each answer with the question it was given to, then what
 * the sources say and what was inferred. A quote is there only when it says more than its
 * claim. Pure.
 */
export function understoodLines(session) {
  const answered = list(session?.questions).filter(
    (q) => q.answer !== undefined && q.answer !== "unknown",
  );
  const said = new Set(answered.map((q) => q.answer));
  return [
    ...answered.map((q) => ({
      label: "You told me",
      about: String(q.text),
      text:
        list(q.choices).find((c) => c.id === q.answer)?.label ??
        (q.answer === "" ? "Nothing" : String(q.answer)),
      quote: null,
    })),
    ...list(session?.claims)
      .filter((claim) => claim.kind !== "user" || !said.has(claim.text))
      .map((claim) => {
        const text = String(claim.text);
        const quote = typeof claim.quote === "string" ? claim.quote : "";
        return {
          label: String(claim.label),
          about: null,
          text,
          quote: quote === "" || text.includes(quote) ? null : quote,
        };
      }),
  ];
}

/** What each made thing is, before its path. */
const MADE_WORDS = Object.freeze({
  "harness-dir": "Its folder",
  "spec-file": "Its spec",
  "eval-file": "One of its checks",
  "knowledge-file": "A copy of a document",
  "registry-entry": "Its place in your harness list",
  clone: "A copy of the repository",
  upload: "A file you added",
  connection: "The connection to the repository",
});

/** A made thing as its row says it. A path the caller may not see is not there to say. Pure. */
export const madeLine = (item) => ({
  what: MADE_WORDS[item?.kind] ?? String(item?.kind ?? ""),
  path: typeof item?.label === "string" ? item.label : null,
});

/** When a setup was started, in the reader's own time and language; `null` for no time. */
function startedAt(iso, { locale, timeZone } = {}) {
  const at = new Date(String(iso));
  if (Number.isNaN(at.getTime())) return null;
  const said = (parts) => new Intl.DateTimeFormat(locale, { ...parts, timeZone }).format(at);
  return `${said({ day: "numeric", month: "short" })}, ${said({ hour: "2-digit", minute: "2-digit" })}`;
}

/**
 * A setup in one line: its name once it has one, what it started from, and when. A setup
 * started from a shape says the shape. Pure.
 */
export function sessionLine(row, catalog, reader) {
  const shape = list(catalog?.shapes).find((s) => s.id === row.template);
  const outcome = list(catalog?.outcomes).find((o) => o.id === row.outcome);
  const from = String((row.template ? shape : outcome)?.title ?? "A new harness");
  const at = startedAt(row.createdAt, reader);
  return `${row.name ? `${row.name}: ` : ""}${from}${at === null ? "" : `, started ${at}`}`;
}

/** The line of each setup, each its own: two that read the same end with their id's end. Pure. */
export function sessionLines(rows, catalog, reader) {
  const lines = rows.map((row) => sessionLine(row, catalog, reader));
  return lines.map((line, i) =>
    lines.indexOf(line) === lines.lastIndexOf(line)
      ? line
      : `${line} (${String(rows[i].id).slice(-4)})`,
  );
}

/** The signed templates a new harness can start from, each with its command. Pure. */
export const templateRows = (catalog) =>
  list(catalog?.registry).map((t) => ({
    title: `${t.name} v${t.version}`,
    description: String(t.description ?? ""),
    command: `crewhaus templates use ${t.name}`,
  }));

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

const POLL_MS = 1500;

/** A CLI line, shown and selectable. */
function twin(command) {
  return el("div", { class: "twin" }, [
    el("span", { class: "twin-label", text: "CLI" }),
    el("code", { class: "twin-cmd", tabindex: "0", text: command }),
  ]);
}

function technical(children) {
  return el("details", {}, [el("summary", { text: "Technical details" }), ...children]);
}

/**
 * The error line of one control: shown, tied to it and said at once, with focus on the
 * control. `null` clears it and says nothing.
 */
function errorLine(id, owner, hints, focusOn) {
  const error = el("p", { class: "field-issue", id: `${id}-error`, hidden: true });
  const describe = (ids) => {
    if (ids.length > 0) owner.setAttribute("aria-describedby", ids.join(" "));
    else owner.removeAttribute("aria-describedby");
  };
  describe(hints);
  return {
    error,
    fail: (message) => {
      error.textContent = message ?? "";
      error.hidden = message === null;
      describe(message === null ? hints : [`${id}-error`, ...hints]);
      if (message === null) return;
      const target = focusOn();
      if (document.activeElement !== target) target?.focus();
      announce(message, { assertive: true });
    },
  };
}

/** One labelled input with its hint and its own error line, tied to it for a screen reader. */
function field(id, label, input, hint) {
  input.id = id;
  const hints =
    hint === undefined ? null : el("p", { class: "muted", id: `${id}-hint`, text: hint });
  const line = errorLine(id, input, hints === null ? [] : [`${id}-hint`], () => input);
  return {
    node: el("div", { class: "field" }, [
      el("label", { for: id, text: label }),
      hints,
      input,
      line.error,
    ]),
    input,
    fail: (message) => {
      if (message === null) input.removeAttribute("aria-invalid");
      else input.setAttribute("aria-invalid", "true");
      line.fail(message);
    },
  };
}

/** Enter in a one-line field presses the button it belongs to. */
function enter(from, pressed) {
  from.input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing === true) return;
    event.preventDefault();
    pressed.click();
  });
}

/** The most bytes one file may have, as Home's own list of operations says; else no limit here. */
async function uploadLimit() {
  const table = await discover().catch(() => null);
  const row = list(table?.operations).find((op) => op?.id === "creation.uploads.add");
  return typeof row?.rawBody?.maxBytes === "number"
    ? row.rawBody.maxBytes
    : Number.POSITIVE_INFINITY;
}

/** A box or a circle with its label beside it, and what it means under both. */
function tickRow(input, label, describe) {
  return el("div", { class: "create-tick" }, [
    input,
    el("label", { for: input.id }, [label]),
    describe === undefined
      ? null
      : el("p", { class: "muted", id: `${input.id}-says`, text: describe }),
  ]);
}

function madeRow(item) {
  const { what, path } = madeLine(item);
  return path === null ? [what] : [`${what}: `, el("code", { text: path })];
}

/** One radio group: each choice a real label, with what it means under it, and one error line. */
function radios(legend, name, choices, chosen) {
  const inputs = choices.map((choice) =>
    el("input", {
      type: "radio",
      name,
      id: `${name}-${choice.id}`,
      value: choice.id,
      checked: choice.id === chosen,
      "aria-describedby": choice.describe === undefined ? null : `${name}-${choice.id}-says`,
    }),
  );
  const picked = () => inputs.find((input) => input.checked);
  const group = el("fieldset", { id: name }, [el("legend", { text: legend })]);
  const line = errorLine(name, group, [], () => picked() ?? inputs[0]);
  for (const [i, choice] of choices.entries()) {
    group.appendChild(tickRow(inputs[i], choice.label, choice.describe));
  }
  group.appendChild(line.error);
  return { node: group, inputs, fail: line.fail, value: () => picked()?.value ?? null };
}

export async function renderCreate(root, ctx) {
  const asked = ctx?.route?.query?.session;
  const gone = () => ctx?.signal?.aborted === true;
  const state = {
    catalog: null,
    crs: typeof asked === "string" ? asked : null,
    page: null,
    session: null,
    jobs: [],
    /** The field files are added with, on the sources page on screen. */
    files: null,
  };
  /**
   * What a person typed or picked and has not saved, by field: a redraw puts it back. It
   * lives on this page only, and a setting's entry names the value it was changed from, so
   * one that has changed since is shown as it is.
   */
  const drafts = new Map();
  /** The drafts as they were when the command at work was started; `null` when none is. */
  let sending = null;
  const problem = el("p", { class: "reason", hidden: true });
  const steps = el("ol", { class: "create-steps", "aria-label": "Steps" });
  const body = el("section", { class: "create-page" });
  clear(root);
  for (const node of [steps, problem, body]) root.appendChild(node);

  const tell = (error) => {
    problem.hidden = error === null;
    clear(problem);
    if (error === null) return;
    const message = String(error?.message ?? "Something went wrong.");
    problem.appendChild(el("strong", { text: CREATE_COPY.unreadable }));
    problem.appendChild(document.createTextNode(message));
    announce(`${CREATE_COPY.unreadable}${message}`, { assertive: true });
    if (typeof error?.verb === "string") problem.appendChild(twin(error.verb));
  };

  /** Put back what was typed or picked in one control before a redraw, and remember what is. */
  const keep = (key, input, prop = "value") => {
    if (drafts.has(key)) input[prop] = drafts.get(key);
    input.addEventListener(prop === "value" ? "input" : "change", () =>
      drafts.set(key, input[prop]),
    );
  };
  const kept = (key, legend, name, choices, chosen) => {
    const group = radios(legend, name, choices, drafts.get(key) ?? chosen);
    for (const input of group.inputs) {
      input.addEventListener("change", () => drafts.set(key, input.value));
    }
    return group;
  };

  /** Run one thing at a time. While it runs its control says so and keeps focus. */
  const alone = async (control, run) => {
    if (sending !== null) return false;
    sending = new Map(drafts);
    control.setAttribute("aria-disabled", "true");
    try {
      await run();
    } finally {
      sending = null;
      control.removeAttribute("aria-disabled");
    }
    return true;
  };
  /** What was sent is saved. What was typed since is not, so it stays. */
  const saved = (key) => {
    if (drafts.get(key) === sending?.get(key)) drafts.delete(key);
  };
  const button = (id, label, run, attrs = {}) => {
    const node = el("button", { class: "btn", type: "button", id, text: label, ...attrs });
    node.addEventListener("click", () => alone(node, run));
    return node;
  };
  const PRIMARY = { class: "btn btn-primary" };

  /**
   * Send one command and say that it runs; on a refusal say why and answer `null`. `to`
   * names the field a refusal belongs to; any other goes to the page. When the setup was
   * finished or cancelled somewhere else, the page shows that instead.
   */
  const act = async (id, opts, { says = CREATE_COPY.saving, to = () => null } = {}) => {
    tell(null);
    if (says !== null) announce(says);
    const answer = await createAction(id, opts).run();
    if (gone()) return null;
    if (answer.ok) return answer.body ?? {};
    if (answer.error.reason === "session_illegal") {
      const session = await read();
      if (session === null) return null;
      if (session.state !== "open") {
        summary(session, true);
        return null;
      }
    }
    const about = to(answer);
    if (about === null) tell(answer.error);
    else about.fail(String(answer.error.message));
    return null;
  };
  /** A refusal of what was typed goes to its field. */
  const typedIn = (from) => ({ to: (answer) => (refusesInput(answer) ? from : null) });
  /** A refusal Home gives to one named setting goes to the field that sets it. */
  const named = (name, from) => ({
    to: (answer) => (answer.error.details?.field === name ? from : null),
  });
  const params = (more = {}) => ({ crs: state.crs, ...more });

  const heading = (title) => el("h2", { tabindex: "-1", text: title });

  /**
   * Replace the page. A person's own move puts focus on its heading, or on `line` when the
   * page has one, and says its title, after what `moved` says when that is a text. Any other
   * redraw leaves focus on the control it was on.
   */
  const draw = (page, title, children, moved, line = null) => {
    const on = document.activeElement;
    const held = !moved && on !== null && body.contains(on) ? on.id : null;
    // What the last page could not do says nothing about this one.
    if (state.page !== null && (moved || page !== state.page)) tell(null);
    state.page = page;
    clear(steps);
    const at = PAGES.findIndex((p) => p.id === page);
    steps.hidden = at === -1;
    for (const [i, p] of PAGES.entries()) {
      const word = pageWord(p.id, at, state.session);
      steps.appendChild(
        el("li", { "aria-current": i === at ? "step" : null }, [
          el("span", { text: p.title }),
          el("span", { class: "muted", text: ` (${word})` }),
        ]),
      );
    }
    clear(body);
    const head = heading(title);
    head.id = "create-heading";
    body.setAttribute("aria-labelledby", "create-heading");
    body.appendChild(head);
    for (const child of children) if (child !== null) body.appendChild(child);
    if (moved) (line ?? head).focus();
    else if (held !== null) (document.getElementById(held) ?? head).focus();
    if (moved && line === null) {
      announce(typeof moved === "string" ? `${moved} ${sentence(title)}` : title);
    }
  };

  /** The session, and Home's jobs when it has something to read: a job may wait its turn. */
  const read = async () => {
    const answer = await call("creation.get", { params: params() });
    if (gone()) return null;
    if (answer.ok) {
      const session = answer.body.session;
      state.session = session;
      state.jobs = [];
      if (session.state === "open" && list(session.sources).length > 0) {
        state.jobs = await api.jobs().then(jobRows, () => []);
        if (gone()) return null;
      }
      return session;
    }
    tell(answer.error);
    return null;
  };

  /** Read the session again and draw a page of it: the one named, or the first not done. */
  const show = async (page, moved = true) => {
    const session = await read();
    if (session === null) {
      if (state.page === null) await start(false);
      return;
    }
    turnTo(session, page ?? firstOpenPage(session, state.jobs), moved);
  };

  const turnTo = (session, page, moved) => {
    const to = session.state === "open" ? page : "summary";
    if (to === "context") context(session, moved);
    else if (to === "questions") questions(session, 0, moved);
    else if (to === "agreement") agreement(session, moved);
    else summary(session, moved);
  };

  const open = async (request) => {
    const made = await act("creation.start", { body: { ...request, from: "home" } });
    if (made === null) return;
    state.crs = made.session;
    drafts.clear();
    // The address names the session, so a reload or a copied link opens it again.
    window.history.replaceState(
      window.history.state,
      "",
      hrefFleet("harnesses", "new", { session: state.crs }),
    );
    await show("context");
  };

  // --- the start -----------------------------------------------------------

  const start = async (moved) => {
    const [catalog, sessions] = await Promise.all([
      call("creation.catalog"),
      call("creation.list"),
    ]);
    if (gone()) return;
    if (!catalog.ok) tell(catalog.error);
    state.catalog = catalog.ok ? catalog.body : null;
    const may = typeof state.catalog?.needs !== "string";
    const unfinished = (sessions.ok ? list(sessions.body?.items) : []).filter(
      (row) => row.state === "open" && row.mine,
    );
    const lines = sessionLines(unfinished, state.catalog);
    const templates = templateRows(state.catalog);
    const card = (item, id, request) =>
      el("li", { class: "card" }, [
        el("h3", { class: "card-title", text: item.title }),
        el("p", { text: item.describe ?? item.summary }),
        may
          ? button(`create-start-${id}`, "Start", () => open(request), {
              "aria-label": `Start: ${item.title}`,
            })
          : null,
      ]);
    draw(
      "start",
      CREATE_COPY.start,
      [
        may ? null : el("p", { class: "reason", text: String(state.catalog?.note ?? "") }),
        unfinished.length === 0
          ? null
          : el("section", { "aria-label": CREATE_COPY.resume }, [
              el("h3", { text: CREATE_COPY.resume }),
              el(
                "ul",
                {},
                unfinished.map((row, i) =>
                  el("li", {}, [
                    el("a", {
                      href: hrefFleet("harnesses", "new", { session: row.id }),
                      text: lines[i],
                    }),
                  ]),
                ),
              ),
            ]),
        el(
          "ul",
          { class: "create-choices" },
          list(state.catalog?.outcomes).map((o) => card(o, `outcome-${o.id}`, { outcome: o.id })),
        ),
        el("details", {}, [
          el("summary", { text: CREATE_COPY.shapes }),
          el(
            "ul",
            { class: "create-choices" },
            list(state.catalog?.shapes).map((s) => card(s, `shape-${s.id}`, { template: s.id })),
          ),
        ]),
        templates.length === 0
          ? null
          : el("section", { "aria-label": CREATE_COPY.templates }, [
              el("h3", { text: CREATE_COPY.templates }),
              el(
                "ul",
                { class: "create-choices" },
                templates.map((t) =>
                  el("li", { class: "card" }, [
                    el("h4", { class: "card-title", text: t.title }),
                    el("p", { text: t.description }),
                    twin(t.command),
                  ]),
                ),
              ),
            ]),
        technical([twin("crewhaus create start --outcome <outcome>")]),
      ],
      moved,
    );
  };

  // --- what it works from --------------------------------------------------

  const context = (session, moved) => {
    const reading = isReading(session, state.jobs);
    const stuck = jobProblem(session, state.jobs);
    const add = async (id, opts, from, keys) => {
      if ((await act(id, { params: params(), ...opts }, typedIn(from))) === null) return;
      for (const key of keys) saved(key);
      await show("context");
    };
    const typed = (key, label, attrs, hint) => {
      const made = field(
        `create-${key}`,
        label,
        el("input", { class: "input", type: "text", autocomplete: "off", ...attrs }),
        hint,
      );
      keep(key, made.input);
      return made;
    };
    const repo = typed("repo", "A repository", { placeholder: "owner/name" });
    const variable = typed(
      "variable",
      "The variable its token is in",
      { spellcheck: "false" },
      "A name like GITHUB_TOKEN, set where Home runs. Never the token itself.",
    );
    const addRepo = async () => {
      const name = repo.input.value.trim();
      const held = variable.input.value.trim();
      repo.fail(null);
      variable.fail(null);
      if (name === "") return repo.fail("Type a repository, like owner/name.");
      // A token pasted here by mistake goes nowhere: only a variable's name is ever sent.
      if (held !== "" && !isVariableName(held)) {
        variable.fail("Give the variable's name, not what it holds.");
        return;
      }
      const known = await call("connections.list");
      if (gone()) return;
      const match = connectedAs(known.ok ? known.body?.items : [], name, held);
      if (match.problem !== undefined) {
        variable.fail(match.problem);
        return;
      }
      let connection = match.connection;
      if (connection === undefined) {
        const body = {
          provider: "github",
          repo: name,
          ...(held === "" ? {} : { credentialRef: { kind: "env", name: held } }),
        };
        const made = await act("connections.repositories.add", { body }, typedIn(repo));
        if (made === null) return;
        if (typeof made.connection !== "string") {
          return repo.fail("That repository could not be connected.");
        }
        connection = made.connection;
      }
      await add("creation.sources.add", { body: { connection } }, repo, ["repo", "variable"]);
    };
    const link = typed("link", "A link", { type: "url", placeholder: "https://" });
    const folder = typed("folder", "A folder on Home's computer", {}, "Its full path.");
    const one = (from, key, part, empty) => async () => {
      const value = from.input.value.trim();
      from.fail(null);
      if (value === "") return from.fail(empty);
      await add("creation.sources.add", { body: { [part]: value } }, from, [key]);
    };
    const addLink = one(link, "link", "url", "Type a link, like https://example.com/page.");
    const addFolder = one(folder, "folder", "path", "Type a folder's full path.");
    const files = field(
      "create-files",
      "Files",
      el("input", { type: "file", multiple: true }),
      CREATE_COPY.picked,
    );
    /** Send every file that fits, one after another, then say by name which were not added. */
    const addFiles = async () => {
      const picked = [...files.input.files];
      if (picked.length === 0) return;
      tell(null);
      announce(CREATE_COPY.adding);
      const most = await uploadLimit();
      const refused = [];
      for (const [i, file] of picked.entries()) {
        if (file.size > most) {
          refused.push(tooLarge(file.name, most));
          continue;
        }
        let refusal = null;
        const to = (answer) => {
          refusal = answer;
          return { fail: () => {} };
        };
        const opts = { params: params(), file };
        if ((await act("creation.uploads.add", opts, { says: null, to })) !== null) continue;
        // Not refused, and not added: the page already says why, or is another one by now.
        if (refusal === null) return;
        const fits = refusesInput(refusal);
        refused.push(fileRefusal(file.name, refusal, !fits && i < picked.length - 1));
        // Home or the setup refused, so it would refuse the rest too.
        if (!fits) break;
      }
      await show("context", refused.length === 0);
      if (refused.length > 0 && state.page === "context") state.files.fail(refused.join(" "));
    };
    files.input.addEventListener("change", async () => {
      if (await alone(files.input, addFiles)) return;
      files.input.value = "";
      files.fail(CREATE_COPY.stillSaving);
    });
    state.files = files;
    const repoButton = button("create-add-repo", "Add repository", addRepo);
    const linkButton = button("create-add-link", "Add link", addLink);
    const folderButton = button("create-add-folder", "Add folder", addFolder);
    enter(repo, repoButton);
    enter(variable, repoButton);
    enter(link, linkButton);
    enter(folder, folderButton);
    /** What was typed and not added stops a move on: it would be left behind unsaid. */
    const unsent = () => {
      const fields = [
        [repo, "Add this repository, or clear it, to go on."],
        [variable, "Add a repository with this variable, or clear it, to go on."],
        [link, "Add this link, or clear it, to go on."],
        [folder, "Add this folder, or clear it, to go on."],
      ];
      for (const [from] of fields) from.fail(null);
      const left = fields.find(([from]) => from.input.value.trim() !== "");
      left?.[0].fail(left[1]);
      return left !== undefined;
    };

    const rows = sourceRows(session);
    const waiting = rows.some((row) => row.waiting);
    const go = async () => {
      if (unsent()) return;
      await (waiting ? readSources() : show("questions"));
    };
    const working = reading
      ? el("p", {
          id: "create-working",
          tabindex: "-1",
          text: CREATE_COPY.busy(String(session.busy ?? "reading your sources")),
        })
      : null;
    draw(
      "context",
      PAGES[0].title,
      [
        ...stoppedCards(session),
        stuck === null ? null : el("p", { class: "reason", text: stuck }),
        rows.length === 0
          ? el("p", { class: "muted", text: CREATE_COPY.noSources })
          : el(
              "ul",
              { class: "create-sources", "aria-label": "Sources" },
              rows.map((row) =>
                el("li", {}, [
                  el("code", { text: row.label }),
                  statusBadge(row.tone, row.word),
                  row.included && !reading
                    ? button(
                        `create-leave-${row.id}`,
                        "Leave out",
                        async () => {
                          const opts = { params: params({ csrc: row.id }), body: {} };
                          if ((await act("creation.sources.exclude", opts)) !== null) {
                            await show("context");
                          }
                        },
                        { "aria-label": `Leave out ${row.label}` },
                      )
                    : null,
                ]),
              ),
            ),
        reading
          ? working
          : el("div", { class: "create-add" }, [
              el("div", {}, [repo.node, variable.node, repoButton]),
              el("div", {}, [link.node, linkButton]),
              el("div", {}, [folder.node, folderButton]),
              files.node,
            ]),
        el("p", { class: "muted", text: CREATE_COPY.reads }),
        session.reflection?.available === true
          ? el("p", {
              class: "muted",
              text: `What is read is sent to ${String(session.reflection.model)} to understand your project.`,
            })
          : el("p", { class: "muted", text: CREATE_COPY.noModel }),
        reading ? null : button("create-go", waiting ? "Read these" : "Go on", go, PRIMARY),
        footer([
          twin(`crewhaus create add ${state.crs} <folder-link-or-file>`),
          twin(`crewhaus create discover ${state.crs}`),
        ]),
      ],
      moved,
      working,
    );
    if (working !== null) void watch(working);
  };

  /** Have the sources read, and show that they are. */
  const readSources = async () => {
    const opts = { params: params(), body: {} };
    if ((await act("creation.discover", opts, { says: CREATE_COPY.reading })) === null) return;
    const session = await read();
    if (session === null) return;
    if (isReading(session, state.jobs)) return context(session, true);
    const after = afterReading(session, state.jobs);
    turnTo(session, after.page, after.said);
  };

  /**
   * While sources are read, look again until the step ends. Someone who waited at the line
   * that says so goes on to what it found; someone busy elsewhere is told, and keeps their
   * place until they press the button that takes the line's.
   */
  const watch = async (line) => {
    for (;;) {
      await new Promise((done) => setTimeout(done, POLL_MS));
      if (gone() || !line.isConnected) return;
      if (sending !== null) continue;
      const session = await read();
      if (session === null || !line.isConnected) return;
      if (sending !== null || isReading(session, state.jobs)) continue;
      const after = afterReading(session, state.jobs);
      const on = document.activeElement;
      if (on === null || on === document.body || on === line) {
        turnTo(session, after.page, after.said);
        return;
      }
      line.replaceWith(button("create-go", after.button, () => show(after.page), PRIMARY));
      announce(after.said);
      return;
    }
  };

  const stoppedCards = (session) =>
    stoppedSteps(session).map((stopped) =>
      el("div", { class: "card" }, [
        statusBadge("warn", "Needs you"),
        el("p", { text: stopped.text }),
        button(`create-retry-${stopped.step}`, "Try again", async () => {
          const plan = await act("creation.resume", { params: params(), body: {} });
          if (plan === null) return;
          await (plan.retry === "discover" ? readSources() : show());
        }),
      ]),
    );

  /** What every page ends with: its command lines, and the way out. */
  const footer = (twins) =>
    el("div", { class: "create-foot" }, [
      technical(twins),
      button("create-cancel", "Cancel this setup", async () => {
        const done = await act("creation.cancel", { params: params(), body: {} });
        if (done !== null) await show("summary");
      }),
    ]);

  // --- the questions -------------------------------------------------------

  const understood = (session) => {
    const lines = understoodLines(session);
    if (lines.length === 0) return null;
    return el("section", { "aria-label": CREATE_COPY.understood }, [
      el("h3", { text: CREATE_COPY.understood }),
      el(
        "ul",
        { class: "create-lines" },
        lines.map((line) =>
          el("li", {}, [
            statusBadge("info", line.label),
            line.about === null ? null : el("span", { class: "muted", text: ` ${line.about}` }),
            el("span", { text: ` ${line.text}` }),
            line.quote === null ? null : el("blockquote", { text: line.quote }),
          ]),
        ),
      ),
    ]);
  };

  /** One question at a time, from the first with no answer unless a page back was asked for. */
  const questions = (session, from, moved, back = false) => {
    const all = list(session.questions);
    const open = all.findIndex((q, i) => i >= from && (back || q.answer === undefined));
    if (open === -1) return void agreement(session, moved);
    const q = all[open];
    const first = startingAnswer(q, session);
    const key = `answer/${q.id}`;
    const said = q.hint === undefined ? undefined : String(q.hint);
    const yesNo = [
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ];
    const picks = q.kind === "text" ? null : q.kind === "confirm" ? yesNo : list(q.choices);
    const group =
      picks === null
        ? null
        : kept(
            key,
            String(q.text),
            `create-q-${q.id}`,
            [...picks, { id: "unknown", label: CREATE_COPY.unknown }],
            q.answer === "unknown" ? "unknown" : first,
          );
    const long = q.id === "purpose" || q.id === "topic" || q.id === "task";
    const input =
      group !== null
        ? null
        : field(
            `create-q-${q.id}`,
            String(q.text),
            el(long ? "textarea" : "input", {
              class: "input",
              ...(long ? { rows: "3" } : { type: "text", autocomplete: "off" }),
            }),
            said,
          );
    if (input !== null) {
      input.input.value = first;
      keep(key, input.input);
    }
    const asked = input ?? group;
    const send = async (answer) => {
      asked.fail(null);
      const opts = { params: params({ q: q.id }), body: answer };
      if ((await act("creation.answer", opts, typedIn(asked))) === null) return;
      saved(key);
      const next = await read();
      if (next === null) return;
      // After a page back, go on one by one; otherwise to the next with no answer.
      if (back && open + 1 < all.length) questions(next, open + 1, true, true);
      else if (list(next.questions).some((x) => x.answer === undefined)) questions(next, 0, true);
      else agreement(next, true);
    };
    const save = () => {
      if (group === null) return send({ text: input.input.value.trim() });
      const picked = group.value();
      if (picked === null) return group.fail(CREATE_COPY.choose);
      return send(picked === "unknown" ? { unknown: true } : { choice: picked });
    };
    const saveButton = button("create-save", "Save and go on", save, PRIMARY);
    if (input !== null && !long) enter(input, saveButton);
    draw(
      "questions",
      PAGES[1].title,
      [
        ...stoppedCards(session),
        understood(session),
        el("p", { class: "muted", text: `Question ${open + 1} of ${all.length}` }),
        group === null ? input.node : group.node,
        el("div", { class: "modal-actions" }, [
          button("create-back", "Back", () =>
            open === 0 ? show("context") : questions(session, open - 1, true, true),
          ),
          input !== null
            ? button("create-unknown", CREATE_COPY.unknown, () => send({ unknown: true }))
            : null,
          saveButton,
        ]),
        footer([twin(`crewhaus create answer ${state.crs} ${q.id} <answer>`)]),
      ],
      moved,
    );
  };

  // --- what it may do ------------------------------------------------------

  const agreement = (session, moved) => {
    if (session.agreement === null) {
      // A spec cannot be made yet: the answers still needed come first.
      const missing = list(session.missing).map(String);
      const at = list(session.questions).findIndex((q) => missing.includes(String(q.id)));
      if (at >= 0) return questions(session, at, moved, true);
      return summary(session, moved);
    }
    const model = agreementModel(session.agreement);
    const preset = model.rows.find((row) => row.control === "preset");
    const budget = model.rows.find((row) => row.control === "budget");
    const here = model.rows.find((row) => row.control === "checks-here");
    const pick = kept(
      `agreed/preset/${preset?.value}`,
      preset?.label ?? "How much it does on its own",
      "create-preset",
      PRESET_WORDS,
      preset?.value ?? null,
    );
    const limit = field(
      "create-budget",
      budget?.label ?? "Spending limit",
      el("input", { class: "input", type: "text", inputmode: "decimal", autocomplete: "off" }),
      "In dollars of model costs. Leave it empty for no limit.",
    );
    limit.input.value = typeof budget?.value === "number" ? String(budget.value) : "";
    keep(`agreed/budget/${budget?.value}`, limit.input);
    const local = el("input", {
      type: "checkbox",
      id: "create-checks-here",
      checked: model.checksHere,
    });
    keep(`agreed/checks-here/${model.checksHere}`, local, "checked");
    const checks = [...model.checks, ...model.suggested].map((argv, i) => ({
      argv,
      box: el("input", {
        type: "checkbox",
        id: `create-check-${i}`,
        checked: i < model.checks.length,
      }),
    }));
    for (const [i, { argv, box }] of checks.entries()) {
      keep(`agreed/check/${i < model.checks.length}/${argv.join(" ")}`, box, "checked");
    }
    const save = async () => {
      const usd = budgetOf(limit.input.value);
      if (!usd.ok) return limit.fail("Give an amount in dollars, like 20.");
      limit.fail(null);
      const edit = agreementEdit(model, {
        preset: pick.value(),
        budget: usd.value,
        checksHere: local.checked,
        checks: checks.filter((c) => c.box.checked).map((c) => c.argv),
      });
      const opts = { params: params(), body: edit };
      if ((await act("creation.agreement.edit", opts, named("budget", limit))) === null) return;
      for (const key of [...drafts.keys()]) if (key.startsWith("agreed/")) saved(key);
      await show("summary");
    };
    const saveButton = button("create-save", "Save and go on", save, PRIMARY);
    enter(limit, saveButton);
    const others = model.rows.filter((row) => row.control === "shown");
    draw(
      "agreement",
      PAGES[2].title,
      [
        ...stoppedCards(session),
        preset === undefined ? null : pick.node,
        checks.length === 0
          ? null
          : el("fieldset", {}, [
              el("legend", { text: "Before it opens a pull request, these have to pass" }),
              ...checks.map(({ argv, box }) => tickRow(box, el("code", { text: argv.join(" ") }))),
            ]),
        here === undefined ? null : tickRow(local, here.tick),
        budget === undefined ? null : limit.node,
        el(
          "ul",
          { "aria-label": "The rest of the agreement" },
          others.map((row) =>
            el("li", {}, [el("strong", { text: `${row.label}: ` }), sentence(row.consequence)]),
          ),
        ),
        el("p", { class: "muted", text: CREATE_COPY.ship }),
        model.waitsForOwner ? el("p", { text: CREATE_COPY.ownerFirst }) : null,
        el("p", { class: "muted", text: model.footer }),
        el("div", { class: "modal-actions" }, [
          button("create-back", "Back", () => {
            const last = list(session.questions).length - 1;
            return last < 0 ? show("context") : questions(session, last, true, true);
          }),
          saveButton,
        ]),
        footer([
          el(
            "ul",
            {},
            model.rows
              .filter((row) => row.paths.length > 0)
              .map((row) =>
                el("li", {}, [`${row.label}: `, el("code", { text: row.paths.join(", ") })]),
              ),
          ),
          twin(`crewhaus create agree ${state.crs} --preset <preset>`),
        ]),
      ],
      moved,
    );
  };

  // --- the summary ---------------------------------------------------------

  /** What the session made, listed first, then removed when told to. */
  const undo = (slot) => async () => {
    const look = { params: params(), body: { dryRun: true } };
    const plan = await act("creation.cleanup", look, { says: null });
    clear(slot);
    if (plan === null) return;
    const made = list(plan.removed);
    const keptRows = (items) =>
      el(
        "ul",
        {},
        list(items).map((item) => el("li", {}, [...madeRow(item), `: ${String(item.kept ?? "")}`])),
      );
    if (made.length === 0) {
      slot.appendChild(el("p", { text: "There is nothing left to remove." }));
      if (list(plan.kept).length > 0) slot.appendChild(keptRows(plan.kept));
      return;
    }
    const folder = made.find((item) => typeof item.confirmName === "string");
    const typed =
      folder === undefined
        ? null
        : field(
            "create-confirm",
            `Type ${folder.confirmName} to remove it`,
            el("input", { class: "input", type: "text", autocomplete: "off" }),
            "That is the name of the harness's folder.",
          );
    const run = async () => {
      const name = typed?.input.value.trim() ?? "";
      if (typed !== null && name !== folder.confirmName) {
        return typed.fail("That is not the folder's name.");
      }
      typed?.fail(null);
      const ids = made.map((m) => m.id);
      const body = {
        dryRun: false,
        resources: ids,
        ...(name !== "" ? { confirmName: name } : {}),
      };
      const says = CREATE_COPY.removing;
      const answer = await act("creation.cleanup", { params: params(), body }, { says });
      if (answer === null) return;
      const kept = list(answer.kept);
      clear(slot);
      const line = kept.length === 0 ? "Removed." : "Removed, except for:";
      slot.appendChild(el("p", { tabindex: "-1", text: line }));
      slot.appendChild(keptRows(kept));
      slot.firstChild.focus();
      announce(line);
    };
    const head = el("h3", { tabindex: "-1", text: "Made for this setup" });
    for (const node of [
      head,
      el(
        "ul",
        {},
        made.map((item) => el("li", {}, madeRow(item))),
      ),
      typed?.node ?? null,
      el("p", { class: "muted", text: "Files you changed or added are kept." }),
      list(plan.kept).length === 0 ? null : keptRows(plan.kept),
      button("create-remove", "Remove these", run, { class: "btn btn-danger" }),
    ]) {
      if (node !== null) slot.appendChild(node);
    }
    head.focus();
  };

  const summary = (session, moved) => {
    const model = summaryModel(session);
    const slot = el("div");
    const undoIt = button("create-undo", "Remove what it made…", undo(slot));
    if (model.state === "cancelled" || model.state === "removed") {
      draw("summary", CREATE_COPY[model.state], [undoIt, slot], moved);
      return;
    }
    if (model.state === "made") {
      draw(
        "summary",
        "Your harness is made",
        [
          model.waiting
            ? el("p", {}, [
                `${CREATE_COPY.ownerWaiting} `,
                el("a", { href: hrefFleet("home", "needs-you"), text: "See the request" }),
              ])
            : null,
          el("p", {}, [
            el("a", {
              class: "btn btn-primary",
              href: hrefHarness(model.harness),
              text: "Open the harness",
            }),
          ]),
          model.folder === null
            ? null
            : el("p", {}, ["Its folder: ", el("code", { text: model.folder })]),
          el("p", { text: CREATE_COPY.next }),
          twin(CREATE_COPY.compile),
          undoIt,
          slot,
        ],
        moved,
      );
      return;
    }
    const folder = field(
      "create-dir",
      "Its folder",
      el("input", { class: "input", type: "text", autocomplete: "off" }),
      "A full path to a new or empty folder. Leave it empty for one named after the harness.",
    );
    keep("dir", folder.input);
    const create = async () => {
      folder.fail(null);
      const dir = folder.input.value.trim();
      const opts = { params: params(), body: dir === "" ? {} : { dir } };
      const says = CREATE_COPY.creating;
      const done = await act("creation.generate", opts, { says, ...named("dir", folder) });
      if (done === null) return;
      saved("dir");
      await show("summary");
    };
    const createButton = button("create-it", "Create it", create, PRIMARY);
    enter(folder, createButton);
    const agreed = agreementModel(session.agreement);
    draw(
      "summary",
      PAGES[3].title,
      [
        ...stoppedCards(session),
        understood(session),
        model.missing.length === 0
          ? null
          : el("p", { class: "reason", text: "Some questions still need an answer." }),
        el(
          "ul",
          { "aria-label": CREATE_COPY.agreement },
          agreed.rows.map((row) =>
            el("li", {}, [el("strong", { text: `${row.label}: ` }), sentence(row.consequence)]),
          ),
        ),
        agreed.waitsForOwner ? el("p", { text: CREATE_COPY.ownerFirst }) : null,
        model.credentials.length === 0
          ? null
          : el("p", {}, [
              "Before it runs it needs: ",
              el("code", { text: model.credentials.join(", ") }),
            ]),
        folder.node,
        el("div", { class: "modal-actions" }, [
          button("create-back", "Back", () =>
            show(model.missing.length > 0 ? "questions" : "agreement"),
          ),
          createButton,
        ]),
        footer([twin(`crewhaus create generate ${state.crs}`)]),
      ],
      moved,
    );
  };

  if (state.crs === null) await start(false);
  else await show(undefined, false);
}
