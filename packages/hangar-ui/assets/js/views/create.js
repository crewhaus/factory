/**
 * New harness (`#/harnesses/new`): from "what would you like help with?" to a harness that
 * runs, in a creation session Home keeps (#515). Six pages: what it works from, the questions,
 * what it may do, the summary, and then building and rehearsing the harness and activating it
 * (`create-build.js`). `?session=<id>` opens a session at the first page that is not done, so a
 * setup picked up later continues where it stopped.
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
import { hrefFleet, hrefHarness, hrefInspect } from "../router.js";
import { announce } from "../ui/live.js";
import { call, createAction, discover } from "../v1.js";
import { PRESET_WORDS } from "./authority.js";
import { activatePage, buildPage, isWorking } from "./create-build.js";
import { settingLabel } from "./decision-card.js";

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
  made: "Nothing runs yet. Build it and try one job, then activate it.",
  cancelled: "This setup was cancelled",
  removed: "This harness was removed",
  again: "Start a new harness",
  cancelAsk: "Cancel this setup? Your answers can't be picked up again.",
  stopping: "Stopping…",
  nothingLeft: "There is nothing left to remove.",
  blocked: "Nothing can be removed now. This stays:",
  noHarness: "No harness can be made from this setup. Start a new one.",
  busy: (what) => `Working: ${what}`,
  saving: "Saving.",
  reading: "Reading your sources.",
  creating: "Creating your harness.",
  removing: "Removing.",
  adding: "Adding your files.",
  added: "Added.",
  leftOut: "Left out.",
  useMine: "Use my answer instead",
  isMine: "Your answer is set now.",
  cannotShow: "This setup can't be shown now",
  canCancel: "You can try again, start a new one, or cancel this one. Nothing it made is removed.",
  picked:
    "Files are added as soon as you pick them. PDF, Word (.docx), calendar (.ics), text, Markdown, CSV, JSON, YAML or logs.",
  choose: "Pick one of the choices.",
  stillSaving: "Something is still being saved. Pick the files again when it is done.",
  wait: "Home is still at work on something. Try again in a moment.",
  changed: "This was changed somewhere else. Check it and save again.",
  notTaken: "That can't be used here. Check it and try again.",
  repository: "Give the repository as owner/name, like acme/budget-app.",
  undo: "Remove what it made…",
  elsewhere: "Use another folder…",
  staying: "These stay where they are",
  leave: "Leave them, and use another folder",
  left: "They stay where they are. Name another folder below.",
  unreadable: "Not done: ",
});

/** The pages, in order. */
export const PAGES = Object.freeze([
  Object.freeze({ id: "context", title: "What it works from" }),
  Object.freeze({ id: "questions", title: "A few questions" }),
  Object.freeze({ id: "agreement", title: CREATE_COPY.agreement }),
  Object.freeze({ id: "summary", title: "Check and create" }),
  Object.freeze({ id: "build", title: "Build and rehearse" }),
  Object.freeze({ id: "activate", title: "Activate" }),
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

/** A link or a name in full, as text. A folder the caller may not see has no name here. */
const sourceLabel = ({ target }) =>
  target === null ? "a folder on Home's computer" : String(target);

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
      label: source.target === null ? "A folder on Home's computer" : sourceLabel(source),
      ...read,
      included: source.included !== false,
      waiting: source.included !== false && source.read === undefined,
    };
  });
}

/**
 * The answer a question starts from: the person's, the repository they added, or its default.
 * A command read from the project is offered beside its question ({@link projectCommands}),
 * never filled in: which command has to pass is the person's to say. Pure.
 */
export function startingAnswer(question, session) {
  if (question.answer !== undefined && question.answer !== "unknown") return question.answer;
  if (question.id === "repo") {
    // A repository in a folder on Home's computer is named by its path, which is no answer here.
    const repo = list(session?.sources).find(
      (s) => s.kind === "repo" && s.included !== false && /^[^/\\\s]+\/[^/\\\s]+$/.test(s.target),
    );
    if (repo !== undefined) return repo.target;
  }
  return question.answer === "unknown" || question.default === undefined ? "" : question.default;
}

/** The commands read from the project that could be its checks, as a person types them. Pure. */
export const projectCommands = (session) =>
  list(session?.agreement?.suggestedChecks)
    .filter((check) => check?.from === "project")
    .map((check) => list(check.argv).join(" "));

/**
 * The repository a person named: `owner/name`, also from the address of its page on GitHub or
 * a clone link. Anything else is as it was typed. Pure.
 */
export function repositoryNamed(text) {
  const page = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+\/[^/?#\s]+)(?:[/?#]\S*)?$/i;
  const clone = /^git@github\.com:([^/\s]+\/[^/\s]+)$/i;
  const named = (page.exec(text) ?? clone.exec(text))?.[1];
  return named === undefined ? text : named.replace(/\.git$/i, "");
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

/** Whether a text is a repository's `owner/name`, as Home takes one. Pure. */
export const isRepository = (text) =>
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/.test(String(text ?? ""));

/** The most characters the answer to a question may have, as Home takes one. */
const ANSWER_CHARS = Object.freeze({ purpose: 500, topic: 500, task: 500 });
const ANY_ANSWER_CHARS = 2000;

/** Why a typed answer is too long to send, or `null`. Pure. */
export function answerTooLong(questionId, text) {
  const most = Object.hasOwn(ANSWER_CHARS, questionId)
    ? ANSWER_CHARS[questionId]
    : ANY_ANSWER_CHARS;
  return text.length > most ? `Keep it to ${most} characters.` : null;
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
 * The question to go back to when no harness can be made from what was said, and why: the one
 * Home names, or the last once every question has an answer. `null` when nothing is in the
 * way, or a question with no answer comes first. Pure.
 */
export function stuckQuestion(session) {
  if (session?.state !== "open" || (session.agreement ?? null) !== null) return null;
  const questions = list(session.questions);
  const message = String(session.problem?.message ?? "Change an answer to go on.");
  const named = questions.findIndex((q) => q.id === session.problem?.question);
  if (named !== -1 && questions[named].answer !== undefined) return { at: named, message };
  if (questions.length === 0 || questions.some((q) => q.answer === undefined)) return null;
  return { at: questions.length - 1, message };
}

/**
 * The page a session opens at: the first that is not done. One whose harness is made opens at
 * its summary until its build was begun; a cancelled one, and one whose harness is gone, at
 * what became of it. Pure.
 */
export function firstOpenPage(session, jobs = []) {
  if (session?.state !== "open") {
    if (session?.state === "cancelled" || session?.removed === true) return "summary";
    if ((session?.built ?? null) === null) return "summary";
    if (session.state === "activated") return "activate";
    const isBegun = session.built.build !== null || isWorking(session);
    if (!isBegun) return "summary";
    return session.next === "activate" ? "activate" : "build";
  }
  const rows = sourceRows(session);
  if (isReading(session, jobs) || rows.some((row) => row.waiting)) return "context";
  const questions = list(session.questions);
  const answered = questions.filter((q) => q.answer !== undefined);
  const agreed = (session.agreement?.rev ?? 0) > 0;
  if (rows.length === 0 && answered.length === 0 && !agreed) return "context";
  if (answered.length < questions.length || stuckQuestion(session) !== null) return "questions";
  return agreed ? "summary" : "agreement";
}

/**
 * Where a session goes when its sources are no longer being read, and what is said of it:
 * on to the first page that is not done, or back to the sources when something stopped. One
 * that ended meanwhile goes to its last page, whose title says what became of it. Pure.
 */
export function afterReading(session, jobs = []) {
  const next = firstOpenPage(session, jobs);
  if (session?.state !== "open") return { page: next, said: null, button: "Go on" };
  const stopped = stoppedSteps(session);
  const failed = next === "context" || stopped.some((s) => s.step === "discover");
  return {
    page: stopped.length > 0 ? "context" : next,
    said: failed
      ? "Reading stopped."
      : list(session.sources).some((s) => s.included !== false && s.read !== "read")
        ? "Some of your sources were not read."
        : "Your sources are read.",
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
  const more = {
    reflect: "Understanding them",
    agreement: "The agreement",
    generate: "Creating",
    build: "Building",
    rehearse: "Rehearsing",
    activate: "Activating",
  };
  return list(session?.steps)
    .filter((s) => ["failed", "needs-user-action", "unknown"].includes(s.state))
    .map((s) => ({
      step: String(s.step),
      text: `${words[s.step] ?? more[s.step] ?? String(s.step)} stopped. ${REMEDY_WORDS[s.remedy] ?? "Try again."}`,
    }));
}

/** Where a check that is known and not required comes from, in words. */
function checkFrom(check, sources) {
  if (check?.from !== "project") return "You named this one before.";
  const source = list(sources).find((s) => s.id === check.source);
  return source === undefined ? "From the project." : `From ${sourceLabel(source)}.`;
}

/**
 * The agreement as the form draws it: one entry per row, with the control it gets. `sources`
 * are the session's, so a check read from the project names the one it is from. Pure.
 */
export function agreementModel(agreement, sources = []) {
  const rows = list(agreement?.rows);
  const pending = new Set(list(agreement?.pending).map(String));
  const controls = { preset: "preset", budget: "budget", "local-checks": "checks-here" };
  return {
    rev: Number(agreement?.rev ?? 0),
    footer: String(agreement?.footer ?? ""),
    checks: list(agreement?.checks).map((argv) => list(argv).map(String)),
    // Known and not required now: drawn unticked, so one left out can be picked again.
    suggested: list(agreement?.suggestedChecks).map((check) => ({
      argv: list(check?.argv).map(String),
      from: checkFrom(check, sources),
    })),
    checksHere: agreement?.checksOnThisComputer === true,
    waitsForOwner: pending.size > 0,
    rows: rows.map((row) => ({
      id: String(row.id),
      label: String(row.label),
      tick: String(row.control?.line ?? row.label),
      control: controls[row.id] ?? (row.id === "checks" ? "checks" : "shown"),
      value: row.value ?? null,
      consequence: String(row.consequence ?? ""),
      details: list(row.details).map(String),
      paths: list(row.paths).map(String),
      pending: pending.has(String(row.id)),
    })),
  };
}

/** The spending limit a row holds, as the form gives one: dollars, or `null` for none. */
const limitOf = (row) => (typeof row?.value === "number" ? row.value : null);

/**
 * The edit a saved form sends: only what differs from what was drawn, so a setting nobody
 * touched keeps its value on the server. A first agreement is sent as it stands, with the
 * preset that is shown; after it, a form with nothing changed is `null`. Pure.
 */
export function agreementEdit(model, form) {
  const row = (control) => model.rows.find((r) => r.control === control);
  const [preset, budget] = [row("preset"), row("budget")];
  const first = model.rev === 0;
  const picked = form.preset !== null && (first || form.preset !== preset?.value);
  const edit = {
    ...(preset !== undefined && picked ? { preset: form.preset } : {}),
    ...(JSON.stringify(form.checks) === JSON.stringify(model.checks)
      ? {}
      : { checks: form.checks }),
    ...(row("checks-here") !== undefined && form.checksHere !== model.checksHere
      ? { checksOnThisComputer: form.checksHere }
      : {}),
    ...(budget !== undefined && form.budget !== limitOf(budget)
      ? { rows: { budget: form.budget } }
      : {}),
  };
  return first || Object.keys(edit).length > 0 ? { expectedRev: model.rev, ...edit } : null;
}

/**
 * Whether a text is the name of an environment variable: capitals, digits and underscores.
 * A token is not one, so a pasted token is never sent. Pure.
 */
export const isVariableName = (text) => /^[A-Z][A-Z0-9_]{0,63}$/.test(String(text ?? ""));

/**
 * The connection Home already has to a repository, when the person named no other variable
 * for its token. The name means the one on GitHub's own server, whichever was added last. One
 * a setup cannot use is answered all the same: Home says why when it is added, and no
 * variable would change that. Pure.
 */
export function connectedAs(items, repo, variable) {
  const same = list(items).filter(
    (c) => String(c?.repo ?? "").toLowerCase() === repo.toLowerCase(),
  );
  const elsewhere = (c) => typeof c.server === "string";
  const byApp = (c) => c.credentialRef?.kind === "installation";
  const found =
    same.find((c) => !elsewhere(c) && !byApp(c)) ?? same.find((c) => !elsewhere(c)) ?? same[0];
  if (found === undefined) return {};
  if (elsewhere(found) || byApp(found)) return { connection: String(found.id) };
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

/**
 * What the last page says about a setup: ready to create, made, cancelled, or made and
 * removed again. An owner's answer is waited for only while their request is open. Pure.
 */
export function summaryModel(session) {
  const made = typeof session?.harness === "string" ? session.harness : null;
  // One that was being set up when its files were removed can still be made again.
  const removed = session?.removed === true && session.state !== "open";
  const rows = list(session?.agreement?.rows);
  const stopped = stepOf(session, "generate")?.state;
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
    request:
      typeof session?.approval === "string" && session.agreement?.pending?.length !== 0
        ? session.approval
        : null,
    /** Whether anything it made can still be removed, and what stays of a removed harness. */
    removable: Number(session?.made ?? 0) > 0,
    kept: list(session?.kept),
    /**
     * Whether a harness was started in a folder and not finished, so a person can take it out
     * or leave it there. Who may not see folders is told by the step that stopped.
     */
    started:
      session?.state === "open" &&
      (typeof session.folder === "string" ||
        (typeof session.note === "string" &&
          ["failed", "needs-user-action", "unknown"].includes(stopped))),
    /** What the owner was asked for and did not approve, by name. */
    notApproved: list(session?.agreement?.notApproved).map((id) =>
      String(rows.find((row) => row?.id === id)?.label ?? settingLabel(id)),
    ),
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

/** The kinds that are the harness's own: they go only with its folder's name typed. */
const HARNESS_KINDS = ["harness-dir", "spec-file", "eval-file", "knowledge-file", "registry-entry"];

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
 * control, or where it is when `take` is false. `null` clears it and says nothing.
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
    fail: (message, take = true) => {
      error.textContent = message ?? "";
      error.hidden = message === null;
      describe(message === null ? hints : [`${id}-error`, ...hints]);
      if (message === null) return;
      const target = focusOn();
      if (take && document.activeElement !== target) target?.focus();
      announce(message, { assertive: true });
    },
  };
}

/** One labelled input with its hint and its own error line, tied to it for a screen reader. */
export function field(id, label, input, hint) {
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
    fail: (message, take) => {
      if (message === null) input.removeAttribute("aria-invalid");
      else input.setAttribute("aria-invalid", "true");
      line.fail(message, take);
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

/** A box that has to be ticked to go on, with its own error line: ticking it clears that. */
function confirmRow(input, label) {
  const line = errorLine(input.id, input, [], () => input);
  const fail = (message) => {
    if (message === null) input.removeAttribute("aria-invalid");
    else input.setAttribute("aria-invalid", "true");
    line.fail(message);
  };
  input.addEventListener("change", () => fail(null));
  const node = tickRow(input, label);
  node.appendChild(line.error);
  return { node, input, fail };
}

/** What a control is called on the page: what tells it from the others of its kind. */
const calledOf = (node) => node.getAttribute("aria-label") ?? node.textContent;

/**
 * Where a person is on a page that is about to be drawn again: the control focus is on, by its
 * id or by what it is and is called, and the folds they opened. Answers what finds that control
 * on the new page, or `null`, and opens the same folds there.
 */
function placeIn(body, on) {
  const nth = (tag, node) =>
    [...body.querySelectorAll(tag)].filter((n) => calledOf(n) === calledOf(node)).indexOf(node);
  const tag = on === null ? "" : on.tagName.toLowerCase();
  const was = on === null ? null : { id: on.id, called: calledOf(on), nth: nth(tag, on) };
  const foldOf = (node) => node.firstChild?.textContent ?? "";
  const open = [...body.querySelectorAll("details")].filter((n) => n.open).map(foldOf);
  return () => {
    for (const node of body.querySelectorAll("details")) {
      const at = open.indexOf(foldOf(node));
      if (at === -1) continue;
      open.splice(at, 1);
      node.open = true;
    }
    if (was === null) return null;
    if (was.id !== "") return document.getElementById(was.id);
    return (
      [...body.querySelectorAll(tag)].filter((n) => calledOf(n) === was.called)[was.nth] ?? null
    );
  };
}

function madeRow(item) {
  const { what, path } = madeLine(item);
  return path === null ? [what] : [`${what}: `, el("code", { text: path })];
}

/** One radio group: each choice a real label, with what it means under it, and one error line. */
export function radios(legend, name, choices, chosen) {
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
  /**
   * The command at work: the control that was pressed, where focus was then (a field whose
   * Enter pressed it), and when it is over. `null` when none is.
   */
  let atWork = null;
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
      // Picking the one that is picked already changes nothing, and is a choice all the same.
      for (const event of ["change", "click"]) {
        input.addEventListener(event, () => drafts.set(key, input.value));
      }
    }
    return group;
  };

  /** Run one thing at a time. While it runs its control says so and keeps focus. */
  const alone = async (control, run) => {
    if (sending !== null) return false;
    sending = new Map(drafts);
    let ended = () => {};
    const over = new Promise((done) => {
      ended = done;
    });
    atWork = { control, from: document.activeElement, over };
    control.setAttribute("aria-disabled", "true");
    try {
      await run();
    } finally {
      sending = null;
      atWork = null;
      control.removeAttribute("aria-disabled");
      ended();
    }
    return true;
  };
  /**
   * Whether the person went on to another control while a command ran. Its answer is then said,
   * and focus stays with them.
   */
  const wentOn = () => {
    const on = document.activeElement;
    return (
      atWork !== null &&
      on !== null &&
      on !== document.body &&
      on !== atWork.control &&
      on !== atWork.from &&
      on.id !== "create-heading"
    );
  };
  /** Put focus on a line that answers the person, or say it when they went on. */
  const land = (line) => {
    if (wentOn()) announce(line.textContent);
    else line.focus();
  };
  /** What was sent is saved. What was typed since is not, so it stays. */
  const saved = (key) => {
    if (drafts.get(key) === sending?.get(key)) drafts.delete(key);
  };
  const button = (id, label, run, attrs = {}) => {
    const node = el("button", { class: "btn", type: "button", id, text: label, ...attrs });
    node.addEventListener("click", async () => {
      const busy = atWork?.control;
      // Held back by the page while Home works on something: it says so, and runs nothing.
      if (busy !== node && node.getAttribute("aria-disabled") === "true") {
        announce(CREATE_COPY.wait);
        return;
      }
      // A second press of the control at work is the same press; another one is told to wait.
      if (!(await alone(node, run)) && busy !== node) announce(CREATE_COPY.wait);
    });
    return node;
  };
  const PRIMARY = { class: "btn btn-primary" };

  /**
   * Send one command and say that it runs; on a refusal say why and answer `null`. `to`
   * names the field a refusal belongs to; any other goes to the page. When the setup was
   * finished or cancelled somewhere else, the page shows that instead; `changed` draws what
   * was sent over a version that is no longer the last.
   */
  const act = async (id, opts, { says = CREATE_COPY.saving, to = () => null, changed } = {}) => {
    tell(null);
    if (says !== null) announce(says);
    const answer = await createAction(id, opts).run();
    if (gone()) return null;
    if (answer.ok) return answer.body ?? {};
    if (answer.error.reason === "session_illegal") {
      const session = await read();
      if (session === null) return null;
      if (session.state !== "open") {
        turnTo(session, firstOpenPage(session), true);
        return null;
      }
    }
    if (answer.error.reason === "session_conflict" && changed !== undefined) {
      await changed();
      return null;
    }
    const about = to(answer);
    if (about === null) tell(answer.error);
    else {
      const why = answer.error.reason === "body_invalid" ? CREATE_COPY.notTaken : null;
      about.fail(why ?? String(answer.error.message), !wentOn());
    }
    return null;
  };
  /** A refusal of what was typed goes to its field. */
  const typedIn = (from) => ({ to: (answer) => (refusesInput(answer) ? from : null) });
  /** A refusal Home gives to one named setting goes to the field that sets it. */
  const named = (name, from) => ({
    to: ({ error }) =>
      error.details?.field === name || error.reason === "body_invalid" ? from : null,
  });
  const params = (more = {}) => ({ crs: state.crs, ...more });

  const heading = (title) => el("h2", { tabindex: "-1", text: title });

  /**
   * Replace the page. A person's own move puts focus on its heading, or on `line` when the
   * page has one, and says its title, after what `moved` says when that is a text. Any other
   * redraw leaves focus on the control it was on, and so does a move whose person went on to
   * a control that the new page has too, or to one outside it. With no command at work nobody
   * asked for the move, so whoever is outside the page stays there.
   */
  const draw = (page, title, children, moved, line = null) => {
    const on = document.activeElement;
    const inside = on !== null && on !== document.body && body.contains(on);
    const stays = inside && (!moved || (atWork !== null && on !== atWork.control));
    // A redraw of the same page keeps the folds that are open; another page has its own.
    const place = placeIn(moved ? el("div") : body, stays ? on : null);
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
    const same = place();
    const elsewhere = atWork === null ? on !== null && on !== document.body : wentOn();
    const outside = !inside && elsewhere && on.isConnected;
    if (same !== null) same.focus();
    else if (moved && !outside) (line ?? head).focus();
    else if (stays) head.focus();
    if (moved && line === null) {
      announce(typeof moved === "string" ? `${moved} ${sentence(title)}` : title);
    } else if (moved && document.activeElement !== line) announce(line.textContent);
  };

  /**
   * The session, and Home's jobs when it has something to read: a job may wait its turn. A
   * look at the jobs that failed says nothing of them, so the last ones seen stand.
   */
  const read = async (failed = tell) => {
    const answer = await call("creation.get", { params: params() });
    if (gone()) return null;
    if (answer.ok) {
      const session = answer.body.session;
      state.session = session;
      const reads = session.state === "open" && list(session.sources).length > 0;
      const seen = state.jobs;
      state.jobs = reads ? await api.jobs().then(jobRows, () => seen) : [];
      return gone() ? null : session;
    }
    failed(answer.error);
    return null;
  };

  /** Read the session again and draw a page of it: the one named, or the first not done. */
  const show = async (page, moved = true) => {
    let failed = null;
    const session = await read((error) => {
      failed = error;
      tell(error);
    });
    if (session !== null) {
      await turnTo(session, page ?? firstOpenPage(session, state.jobs), moved);
    } else if (state.page === null && failed !== null) {
      // One that is not there has nothing to leave: the start is what is left.
      if (failed.code === "not_found") await start(false);
      else cannotShow();
    }
  };

  /** A setup that is there and cannot be read: what Home said of it stays, over the ways on. */
  const cannotShow = () =>
    draw(
      "unread",
      CREATE_COPY.cannotShow,
      [
        el("p", { text: CREATE_COPY.canCancel }),
        el("div", { class: "modal-actions" }, [
          button("create-look-again", "Try again", () => show(), PRIMARY),
        ]),
        anotherOne(),
        footer([twin(`crewhaus create cancel ${state.crs}`)]),
      ],
      false,
    );

  const turnTo = (session, page, moved) => {
    const isMade = (session.built ?? null) !== null && session.state !== "cancelled";
    if (isMade && page === "build") return buildPage(kit, session, moved);
    if (isMade && page === "activate") return activatePage(kit, session, moved);
    const to = session.state === "open" ? page : "summary";
    if (to === "context") context(session, moved);
    else if (to === "questions") questions(session, moved);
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
      (row) =>
        row.mine && (row.state === "open" || (row.state !== "cancelled" && row.next !== null)),
    );
    const lines = sessionLines(unfinished, state.catalog);
    const templates = templateRows(state.catalog);
    const why = state.catalog?.registryReason;
    const noTemplates = typeof why === "string" && why !== "" ? why : null;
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
        templates.length === 0 && noTemplates === null
          ? null
          : el("section", { "aria-label": CREATE_COPY.templates }, [
              el("h3", { text: CREATE_COPY.templates }),
              noTemplates === null ? null : el("p", { text: noTemplates }),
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
      await show("context", CREATE_COPY.added);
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
      const name = repositoryNamed(repo.input.value.trim());
      const held = variable.input.value.trim();
      repo.fail(null);
      variable.fail(null);
      if (name === "") return repo.fail("Type a repository, like owner/name.");
      if (!isRepository(name)) return repo.fail(CREATE_COPY.repository);
      // A token pasted here by mistake goes nowhere: only a variable's name is ever sent.
      if (held !== "" && !isVariableName(held)) {
        variable.fail("Give the variable's name, not what it holds.");
        return;
      }
      const known = await call("connections.list");
      if (gone()) return;
      const match = connectedAs(known.ok ? known.body?.items : [], name, held);
      if (match.problem !== undefined) {
        variable.fail(match.problem, !wentOn());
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
          return repo.fail("That repository could not be connected.", !wentOn());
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
      await show("context", refused.length === 0 && CREATE_COPY.added);
      if (refused.length > 0 && state.page === "context") {
        state.files.fail(refused.join(" "), !wentOn());
      }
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
                            await show("context", CREATE_COPY.leftOut);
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
    const session = await read(() => {});
    if (gone()) return;
    if (session === null) {
      // Home has the command, so they are being read: the page looks again until it is told.
      const working = { step: "discover", state: "working" };
      return context({ ...state.session, steps: [working] }, true);
    }
    if (isReading(session, state.jobs)) return context(session, true);
    const after = afterReading(session, state.jobs);
    turnTo(session, after.page, after.said ?? true);
  };

  /**
   * Looks at the session again and again while `line` is on the page: each call answers the next
   * look that succeeds, or `null` once the page went away. One that fails is said once, until one
   * succeeds.
   */
  const looks = (line) => {
    /** What the page says of the look that failed, or `null`. */
    let lost = null;
    const isGone = () => gone() || !line.isConnected;
    return async () => {
      for (;;) {
        await new Promise((done) => setTimeout(done, POLL_MS));
        if (isGone()) return null;
        if (sending !== null) continue;
        const session = await read((error) => {
          if (lost !== null || sending !== null || !line.isConnected) return;
          tell(error);
          lost = problem.textContent;
        });
        if (isGone()) return null;
        if (session === null) continue;
        if (lost !== null && problem.textContent === lost) tell(null);
        lost = null;
        return session;
      }
    };
  };

  /**
   * While sources are read, look again until the step ends. Someone who waited at the line
   * that says so goes on to what it found; someone busy elsewhere is told, and keeps their
   * place until they press the button that takes the line's.
   */
  const watch = async (line) => {
    const look = looks(line);
    for (;;) {
      const session = await look();
      if (session === null) return;
      if (sending !== null || isReading(session, state.jobs)) continue;
      const after = afterReading(session, state.jobs);
      const on = document.activeElement;
      if (session.state !== "open" || on === null || on === document.body || on === line) {
        turnTo(session, after.page, after.said ?? true);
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

  /**
   * The way out. The first press asks, in the button's place, because a cancelled setup is
   * not picked up again; focus goes to the answer that changes nothing, and back to the
   * button when that is the one taken.
   */
  const wayOut = () => {
    const slot = el("div");
    const put = (node) => {
      clear(slot);
      slot.appendChild(node);
    };
    const first = el("button", {
      class: "btn",
      type: "button",
      id: "create-cancel",
      text: "Cancel this setup",
    });
    let stopping = false;
    const keepGoing = () => {
      if (stopping) return;
      put(first);
      first.focus();
    };
    first.addEventListener("click", () => {
      const asks = el("p", { id: "create-cancel-ask", text: CREATE_COPY.cancelAsk });
      const stop = async () => {
        // What was at work may have made the harness: then there is nothing left to cancel,
        // and the page may show it already.
        const before = state.session?.state;
        const now = await read(() => {});
        if (gone()) return;
        if (now !== null && now.state !== "open") {
          if (now.state !== before) summary(now, true);
          return;
        }
        const opts = { params: params(), body: {} };
        const done = await act("creation.cancel", opts, { says: CREATE_COPY.stopping });
        stopping = false;
        if (done === null) {
          asks.textContent = CREATE_COPY.cancelAsk;
          return;
        }
        // It is cancelled, also when what it holds cannot be read.
        const ended = await read(() => {});
        if (!gone()) summary(ended ?? { ...state.session, state: "cancelled" }, true);
      };
      const cancel = el("button", {
        class: "btn btn-danger",
        type: "button",
        id: "create-cancel-setup",
        text: "Cancel setup",
      });
      // A press is taken at once, and sent when the command at work is over.
      cancel.addEventListener("click", async () => {
        if (stopping) return;
        stopping = true;
        asks.textContent = CREATE_COPY.stopping;
        if (atWork !== null) announce(CREATE_COPY.stopping);
        while (atWork !== null) await atWork.over;
        if (!gone()) await alone(cancel, stop);
      });
      const stay = el("button", {
        class: "btn",
        type: "button",
        id: "create-keep-going",
        text: "Keep going",
      });
      stay.addEventListener("click", keepGoing);
      const question = el(
        "div",
        { role: "group", id: "create-cancelling", "aria-labelledby": "create-cancel-ask" },
        [asks, el("div", { class: "modal-actions" }, [stay, cancel])],
      );
      question.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        keepGoing();
      });
      put(question);
      stay.focus();
    });
    put(first);
    return slot;
  };

  /** What every page ends with: its command lines, and the way out. */
  const footer = (twins) =>
    el("div", { class: "create-foot" }, [twins.length > 0 ? technical(twins) : null, wayOut()]);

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

  /**
   * The question whose answer stands in the way, with what is wrong at its field; else the
   * first with no answer; else the agreement.
   */
  const questions = (session, moved) => {
    const stuck = stuckQuestion(session);
    const open = list(session.questions).findIndex((q) => q.answer === undefined);
    if (stuck !== null) question(session, stuck.at, moved).fail(stuck.message, !wentOn());
    else if (open !== -1) question(session, open, moved);
    else agreement(session, moved);
  };

  /**
   * One question, by its place, which is said with the page. `back`: the person went back, so
   * they go on one by one.
   */
  const question = (session, open, moved, back = false) => {
    const all = list(session.questions);
    const place = `Question ${open + 1} of ${all.length}`;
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
    const send = async (answer, then) => {
      asked.fail(null);
      const opts = { params: params({ q: q.id }), body: answer };
      if ((await act("creation.answer", opts, typedIn(asked))) === null) return;
      saved(key);
      await then();
    };
    const goOn = async () => {
      const next = await read();
      if (next === null) return;
      if (next.state !== "open") summary(next, true);
      else if (back && open + 1 < all.length) question(next, open + 1, true, true);
      else questions(next, true);
    };
    /** Send what the field or the circles show, as the person's own answer. */
    const give = (then) => {
      asked.fail(null);
      if (group === null) {
        const text = input.input.value.trim();
        // Nothing typed over "I don't know yet" is that answer still.
        if (text === "" && q.answer === "unknown") return send({ unknown: true }, then);
        const tooLong = answerTooLong(q.id, text);
        return tooLong === null ? send({ text }, then) : input.fail(tooLong);
      }
      const picked = group.value();
      if (picked === null) return group.fail(CREATE_COPY.choose);
      return send(picked === "unknown" ? { unknown: true } : { choice: picked }, then);
    };
    const save = () => {
      asked.fail(null);
      // An answer that is saved already is sent only when it is given again: going on past it
      // changes nothing, and leaves what was agreed since as it is.
      return q.answer !== undefined && !drafts.has(key) ? goOn() : give(goOn);
    };
    /** The same question again, whose answer is the one that is set now. */
    const stay = async () => {
      const next = await read();
      if (next === null) return;
      if (next.state !== "open") summary(next, true);
      else question(next, open, CREATE_COPY.isMine, back);
    };
    const saveButton = button("create-save", "Save and go on", save, PRIMARY);
    if (input !== null && !long) enter(input, saveButton);
    const offered = input !== null && q.id === "checks" ? projectCommands(session) : [];
    const use = (command, i) =>
      button(`create-use-${i}`, `Use ${command}`, () => {
        input.input.value = command;
        drafts.set(key, command);
        input.fail(null);
        input.input.focus();
      });
    draw(
      "questions",
      PAGES[1].title,
      [
        el("p", { class: "muted", text: place }),
        ...stoppedCards(session),
        understood(session),
        asked.node,
        typeof q.agreed !== "string"
          ? null
          : el("div", {}, [
              el("p", {
                id: "create-agreed",
                text: `Now set on the agreement page: ${sentence(q.agreed)}`,
              }),
              button("create-use-mine", CREATE_COPY.useMine, () => give(stay), {
                "aria-describedby": "create-agreed",
              }),
            ]),
        offered.length === 0
          ? null
          : el("div", {}, [
              el("p", { class: "muted", text: "Found in the project:" }),
              el("div", { class: "modal-actions" }, offered.map(use)),
            ]),
        el("div", { class: "modal-actions" }, [
          button("create-back", "Back", () =>
            open === 0 ? show("context") : question(session, open - 1, true, true),
          ),
          input !== null
            ? button("create-unknown", CREATE_COPY.unknown, () => send({ unknown: true }, goOn))
            : null,
          saveButton,
        ]),
        footer([twin(`crewhaus create answer ${state.crs} ${q.id} <answer>`)]),
      ],
      moved && `${typeof moved === "string" ? `${moved} ` : ""}${place}.`,
    );
    return asked;
  };

  // --- what it may do ------------------------------------------------------

  /** With nothing to agree to, a setup goes back to its questions; one that has none says so. */
  const noAgreement = (session, moved) => {
    if (list(session.questions).length > 0) return questions(session, moved);
    const why = String(session.problem?.message ?? CREATE_COPY.noHarness);
    draw("agreement", PAGES[2].title, [el("p", { text: why }), anotherOne(), footer([])], moved);
  };

  const agreement = (session, moved) => {
    if (session.agreement === null) return noAgreement(session, moved);
    const model = agreementModel(session.agreement, session.sources);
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
    limit.input.value = String(limitOf(budget) ?? "");
    keep(`agreed/budget/${budget?.value}`, limit.input);
    const local = el("input", {
      type: "checkbox",
      id: "create-checks-here",
      checked: model.checksHere,
    });
    keep(`agreed/checks-here/${model.checksHere}`, local, "checked");
    const checks = [...model.checks.map((argv) => ({ argv })), ...model.suggested].map(
      ({ argv, from }, i) => ({
        argv,
        from,
        box: el("input", {
          type: "checkbox",
          id: `create-check-${i}`,
          checked: i < model.checks.length,
          "aria-describedby": from === undefined ? null : `create-check-${i}-says`,
        }),
      }),
    );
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
      // Saved somewhere else since: what is there now is drawn, with nothing of this sent.
      const changed = async () => {
        await show("agreement");
        if (state.page === "agreement") tell({ message: CREATE_COPY.changed });
      };
      const sent =
        edit === null ||
        (await act("creation.agreement.edit", opts, {
          changed,
          to: (answer) =>
            edit.rows !== undefined || answer.error.reason !== "body_invalid"
              ? named("budget", limit).to(answer)
              : null,
        }));
      if (sent === null) return;
      for (const key of [...drafts.keys()]) if (key.startsWith("agreed/")) saved(key);
      await show("summary");
    };
    const saveButton = button("create-save", "Save and go on", save, PRIMARY);
    enter(limit, saveButton);
    const others = model.rows.filter(
      (row) => row.control === "shown" || (row.control === "checks" && checks.length === 0),
    );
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
              ...checks.map(({ argv, from, box }) =>
                tickRow(box, el("code", { text: argv.join(" ") }), from),
              ),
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
            return last < 0 ? show("context") : question(session, last, true, true);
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
                el("li", {}, [
                  `${row.label}: `,
                  el("code", { text: row.paths.join(", ") }),
                  row.details.length === 0
                    ? null
                    : el(
                        "ul",
                        {},
                        row.details.map((line) => el("li", {}, [el("code", { text: line })])),
                      ),
                ]),
              ),
          ),
          twin(`crewhaus create agree ${state.crs} --preset <preset>`),
        ]),
      ],
      moved,
    );
  };

  // --- the summary ---------------------------------------------------------

  const anotherOne = () =>
    el("p", {}, [
      el("a", { class: "btn", href: hrefFleet("harnesses", "new"), text: CREATE_COPY.again }),
    ]);

  /** What stays, and why. */
  const keptRows = (items) =>
    el(
      "ul",
      { "aria-label": "Kept" },
      list(items).map((item) => el("li", {}, [...madeRow(item), ` (${String(item.kept ?? "")})`])),
    );

  /** What a cleanup did, drawn on the page the setup is at now. */
  const cleaned = async (answer) => {
    if (answer === null) return;
    const now = await read();
    if (now !== null) {
      summary(now, true, { removed: list(answer.removed), kept: list(answer.kept) });
    }
  };

  /**
   * What the session made, listed first, then removed when told to. While the harness is kept
   * as it is, only what stays and why is shown. When all of it has to stay and `started`
   * says the harness is not made yet, it can be left there for another folder.
   */
  const undo = (slot, started) => async () => {
    const look = { params: params(), body: { dryRun: true } };
    const plan = await act("creation.cleanup", look, { says: null });
    clear(slot);
    if (plan === null) return;
    const made = list(plan.removed);
    if (made.length === 0) {
      const blocked = plan.blocked === true;
      const stays = !blocked && started() && list(plan.kept).length > 0;
      const words = blocked
        ? CREATE_COPY.blocked
        : stays
          ? CREATE_COPY.staying
          : CREATE_COPY.nothingLeft;
      const line = el(stays || blocked ? "h3" : "p", { tabindex: "-1", text: words });
      slot.appendChild(line);
      if (list(plan.kept).length > 0) slot.appendChild(keptRows(plan.kept));
      if (stays) {
        const opts = { params: params(), body: { dryRun: false } };
        slot.appendChild(
          button("create-leave", CREATE_COPY.leave, async () =>
            cleaned(await act("creation.cleanup", opts)),
          ),
        );
      }
      if (!wentOn()) line.focus();
      announce(words);
      return;
    }
    // One name for the harness and everything in its folder. Someone who may not see folders
    // has to know it.
    const ofHarness = made.filter((item) => HARNESS_KINDS.includes(item.kind));
    const folder = ofHarness.find((item) => typeof item.confirmName === "string")?.confirmName;
    const typed =
      ofHarness.length === 0
        ? null
        : field(
            "create-confirm",
            `Type ${folder ?? "its folder's name"} to remove this harness.`,
            el("input", { class: "input", type: "text", autocomplete: "off" }),
            "That is the name of the harness's folder.",
          );
    const run = async () => {
      const name = typed?.input.value.trim() ?? "";
      if (typed !== null && (name === "" || name !== (folder ?? name))) {
        return typed.fail("That is not the folder's name.");
      }
      typed?.fail(null);
      const body = {
        dryRun: false,
        resources: made.map((m) => m.id),
        ...(name !== "" ? { confirmName: name } : {}),
      };
      const answer = await act(
        "creation.cleanup",
        { params: params(), body },
        { says: CREATE_COPY.removing, to: ({ status }) => (status === 400 ? typed : null) },
      );
      await cleaned(answer);
    };
    const head = el("h3", { tabindex: "-1", text: "Made for this setup" });
    const removeButton = button("create-remove", "Remove these", run, { class: "btn btn-danger" });
    if (typed !== null) enter(typed, removeButton);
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
      removeButton,
    ]) {
      if (node !== null) slot.appendChild(node);
    }
    land(head);
  };

  /**
   * The last page, by what became of the setup. `cleanup` is there right after one: what went
   * and what stayed. A removed harness says so in its heading, on a later visit too; any other
   * page says at its top what was removed, with focus there.
   */
  const summary = (session, moved, cleanup = null) => {
    if (session.state === "open" && session.agreement === null) return noAgreement(session, moved);
    const model = summaryModel(session);
    const slot = el("div");
    let { started } = model;
    const undoIt = el("div");
    /** The button for what it made, when there is something: put there, or named as it is now. */
    const offer = (now) => {
      started = now.started;
      if (!(now.state === "ready" ? now.started : now.removable)) return;
      const label = now.removable ? CREATE_COPY.undo : CREATE_COPY.elsewhere;
      if (undoIt.firstChild === null) {
        undoIt.appendChild(
          button(
            "create-undo",
            label,
            undo(slot, () => started),
          ),
        );
      } else if (undoIt.firstChild.textContent !== label) undoIt.firstChild.textContent = label;
    };
    offer(model);
    const stayed = cleanup?.kept ?? model.kept;
    const told =
      cleanup === null || model.state === "removed"
        ? null
        : el("p", {
            tabindex: "-1",
            text:
              stayed.length === 0
                ? "Removed."
                : model.state === "ready" && cleanup.removed.length === 0
                  ? CREATE_COPY.left
                  : "Removed, except for:",
          });
    const last = (page, title, children) => {
      draw(page, title, children, moved, told);
      if (told !== null && document.activeElement === told) announce(told.textContent);
    };
    const refused =
      model.notApproved.length === 0
        ? null
        : el("p", { text: `The owner did not approve: ${model.notApproved.join("; ")}.` });
    const left = [
      told ?? (stayed.length === 0 ? null : el("p", { text: "This was kept:" })),
      stayed.length === 0 ? null : keptRows(stayed),
    ];
    if (model.state === "cancelled" || model.state === "removed") {
      last("ended", CREATE_COPY[model.state], [...left, refused, anotherOne(), undoIt, slot]);
      return;
    }
    if (model.state === "made") {
      last("summary", "Your harness is made", [
        ...left,
        refused,
        model.request === null
          ? null
          : el("p", {}, [
              `${CREATE_COPY.ownerWaiting} `,
              el("a", {
                href: hrefInspect(`${model.harness}/decision/${model.request}`),
                text: "See the request",
              }),
            ]),
        model.folder === null
          ? null
          : el("p", {}, ["Its folder: ", el("code", { text: model.folder })]),
        session.next === null ? null : el("p", { text: CREATE_COPY.made }),
        el("div", { class: "modal-actions" }, [
          session.next === null
            ? null
            : button(
                "create-go",
                session.next === "activate" ? "Go on to activate it" : "Build and rehearse it",
                () => show(session.next === "activate" ? "activate" : "build"),
                PRIMARY,
              ),
          el("a", {
            class: session.next === null ? "btn btn-primary" : "btn",
            href: hrefHarness(model.harness),
            text: "Open the harness",
          }),
        ]),
        undoIt,
        slot,
      ]);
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
      if (done === null) {
        if (gone() || !createButton.isConnected) return;
        const now = await read(() => {});
        if (now === null || !createButton.isConnected) return;
        if (now.state !== "open" || now.agreement === null) summary(now, now.state !== "open");
        else stoppedNow(now);
        return;
      }
      saved("dir");
      await show("summary");
    };
    const createButton = button("create-it", "Create it", create, PRIMARY);
    enter(folder, createButton);
    const agreed = agreementModel(session.agreement);
    const cards = el("div", {}, stoppedCards(session));
    /**
     * It may have started before it was refused: this page then says what stopped, and has the
     * way out of its folder. Nothing else on it changes: not what is open, typed or in focus.
     */
    const stoppedNow = (now) => {
      const next = stoppedCards(now);
      const words = (nodes) => nodes.map((node) => node.textContent).join("\n");
      if (words(next) !== words([...cards.children])) {
        const on = document.activeElement;
        const held = cards.contains(on) ? on.id : null;
        clear(cards);
        for (const card of next) cards.appendChild(card);
        if (held !== null) (document.getElementById(held) ?? createButton).focus();
      }
      offer(summaryModel(now));
    };
    last("summary", PAGES[3].title, [
      ...left,
      cards,
      understood(session),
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
        button("create-back", "Back", () => show("agreement")),
        createButton,
      ]),
      undoIt,
      slot,
      footer([twin(`crewhaus create generate ${state.crs}`)]),
    ]);
  };

  /** What the pages after the summary use of this one: its session, its commands, its controls. */
  const kit = {
    crs: () => state.crs,
    params,
    gone,
    isBusy: () => sending !== null,
    looks,
    read,
    show,
    act,
    tell,
    draw,
    land,
    button,
    PRIMARY,
    keep,
    kept,
    saved,
    field,
    tickRow,
    confirmRow,
    remedy: (id) => REMEDY_WORDS[id] ?? "",
    twin,
    footer: (twins) => el("div", { class: "create-foot" }, [technical(twins)]),
  };

  if (state.crs === null) await start(false);
  else await show(undefined, false);
}
