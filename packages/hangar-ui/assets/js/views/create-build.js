/**
 * The last two pages of New harness, and what the Deployments page shares with them (#515).
 *
 * - **Build and rehearse**: builds the harness beside whatever runs, says whether it starts,
 *   then runs one job on that build. What the job would have done, would have asked and used is
 *   shown; nothing outside a copy changed.
 * - **Activate**: every check an activation has, with what fixes each; where it runs; and the
 *   person's own choice to be told about it. Activating, telling them and starting are separate
 *   requests: none undoes another.
 *
 * A build and a rehearsal take a while. The button that started one keeps its place and focus,
 * and how it goes is said politely. Everything a harness said or read is drawn as text.
 *
 * Every call goes through `v1.js` by operation id, except the list of jobs. DOM by
 * `createElement` and `textContent` only. The models are pure, so the tests read them without
 * a DOM.
 */

import { api } from "../api.js";
import { copyBtn, dot, el, scrollRegion, statusBadge } from "../dom.js";
import { hrefFleet, hrefHarness, hrefLibrary } from "../router.js";
import { shellQuote } from "../supervision.js";
import { announce } from "../ui/live.js";
import { call, createAction } from "../v1.js";
import { availabilityCard } from "./availability.js";

/** The words the two pages say, in one place. */
export const BUILD_COPY = Object.freeze({
  build: "Building makes what runs from your settings. What runs now stays as it is.",
  check: "Also start it once to check it",
  checkSays: "This runs its code on Home's computer, without your keys.",
  starts: "Starts cleanly",
  startsNot: "Does not start cleanly",
  unchecked: "Not checked: you haven't allowed running code",
  stale: "The saved settings changed after this build. Build it again to use them.",
  building: "Building your harness.",
  built: "It is built.",
  notBuilt: "It was not built.",
  builtRed: "It is built, but it does not start cleanly.",
  notRebuilt: "The new build was not made. The earlier one is still here.",
  buildUnknown: "It is not known whether the build was made. Build it again.",
  rehearse:
    "The rehearsal reads for real. Anything that would change the outside world is recorded instead of done.",
  rehearsing: "Rehearsing it.",
  rehearsed: "The rehearsal is done.",
  notRehearsed: "The rehearsal did not finish.",
  rehearsalUnknown: "It is not known how the rehearsal ended. Rehearse it again.",
  noRehearsal:
    "A harness of this kind can't be rehearsed. Its owner can activate it without a rehearsal.",
  ownJob: "Another job",
  setupJob: "The job it was set up for",
  jobNeeded: "Type what it should do.",
  hostSays: "Commands can change things outside the rehearsal's copy.",
  wrong: "Something's wrong",
  expected: "What should it have answered?",
  expectedNeeded: "Type what it should have answered.",
  corrected: "Kept as one of its examples. An evaluation compares its answers with it.",
  checks: "Every check has to pass before it runs.",
  ownerOnly: "The owner has to confirm this.",
  server: "Set Home up there, and take this harness along: ",
  serverExport: "Export it from the list of harnesses",
  serverStarts: ". Nothing here starts it there.",
  start: "Start it once it is activated",
  activated: "Your harness is activated",
  activating: "Activating it.",
  installing: "Its packages are being installed. It starts after that.",
  starting: "It is starting.",
  startUnknown: "It is not known whether it was started. Below is what is known of it.",
  confirm: "Tick this to confirm it, then activate.",
  service: "Home is not installed as a service here yet.",
  serviceNotYet: "Not installed yet.",
  serviceHere: "The service is installed.",
  serviceUnknown: "Home can't tell now whether it is installed as a service here.",
  checksRead: "The checks are here now.",
  install: "Its packages could not be installed, so it was not started.",
  summary: "Send me a daily summary, and tell me about decisions and failures right away",
  summarySet: "You set your own notifications.",
  summarySaved: "You get a daily summary, and hear about decisions and failures right away.",
  summaryNot: "The harness is activated. Your notifications were not changed:",
});

const list = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" ? value : "");
// ---------------------------------------------------------------------------
// The checks of an activation
// ---------------------------------------------------------------------------

/** Each check an activation asks for, by the name a person knows it by. */
export const CHECKS = Object.freeze({
  "protected-environment": "Approval for this environment",
  rehearsal: "Rehearsal",
  connections: "Keys and connections",
  authority: "What it may do",
  decisions: "Who decides",
  spend: "Spending",
});

/** How a check stands: the mark, its word, and what it means when it needs nothing. */
const STANDS = Object.freeze({
  passed: ["ok", "Passed"],
  acknowledged: ["warn", "Confirmed by the owner"],
  failed: ["bad", "Failed"],
  "needs-owner": ["warn", "Needs the owner"],
  "not-run": ["warn", "Not done yet"],
});

/** What a passed check found, in a sentence. Keys are looked at, never tried. */
const PASSED = Object.freeze({
  "protected-environment": "No approval is waited for.",
  rehearsal: "This build was rehearsed.",
  connections: "Keys are set.",
  authority: "Nothing it may do waits for an approval.",
  decisions: "Someone can decide what it asks.",
  spend: "It has a spending limit.",
});

/** What the owner confirms, by the name the request sends. */
export const ACKNOWLEDGED = Object.freeze({
  "rehearsal-unsupported": "I know this harness was not rehearsed.",
  "unbounded-spend": "I know nothing limits what it spends.",
  "cost-unknown": "I know its costs can't be told.",
});

/** The commands that take `--harness`; any other runs in the harness's own folder. */
const TAKES_HARNESS =
  /^crewhaus (?:rehearse (?:run|list|show)|deploy (?:activate|gates|rollback|list)|repo (?:bind|sync)|github refresh)(?: |$)/;

/** A command the server named, as it runs for this harness from any folder. Pure. */
export function commandAt(command, ctx) {
  if (TAKES_HARNESS.test(command)) return `${command} --harness ${ctx.id}`;
  const dir = text(ctx.dir);
  return dir === "" ? command : `cd ${shellQuote(dir)} && ${command}`;
}

/**
 * The checks as rows: each one's name, its word, and its problems with the command that fixes
 * each. One this page does not know is shown by the name it came with. Pure.
 */
export function gateRows(gates, ctx) {
  return list(gates)
    .filter((g) => g && typeof g === "object" && Object.hasOwn(STANDS, g.result))
    .map((g) => {
      const passed = g.result === "passed" || g.result === "acknowledged";
      const problem = (p) => ({
        say: text(p?.say),
        command: text(p?.verb) === "" ? "" : commandAt(p.verb, ctx),
      });
      const found = list(g.findings).length > 0 ? g.findings : [g];
      return {
        id: text(g.gate),
        name: Object.hasOwn(CHECKS, g.gate) ? CHECKS[g.gate] : text(g.gate),
        tone: STANDS[g.result][0],
        word: STANDS[g.result][1],
        passed,
        problems: passed ? [{ say: PASSED[g.gate] ?? "", command: "" }] : found.map(problem),
        ack: g.result === "needs-owner" ? list(g.ack).map(String) : [],
      };
    });
}

const commandLine = (command) =>
  el("div", { class: "twin" }, [
    el("code", { class: "twin-cmd mono", tabindex: "0", text: command }),
    copyBtn(command),
  ]);

/** The checks, one list item each; `extra` adds what a page offers for one of them. */
export function gateList(rows, extra = () => null) {
  return el(
    "ul",
    { class: "create-gates", "aria-label": "Checks" },
    rows.map((row) =>
      el("li", { class: "gate", "data-gate": row.id }, [
        row.name === ""
          ? null
          : el("p", {}, [
              el("strong", { text: row.name }),
              el("span", { text: " " }),
              dot(row.tone, row.word),
            ]),
        ...row.problems.flatMap((p) => [
          p.say === "" ? null : el("p", { text: p.say }),
          p.command === "" ? null : commandLine(p.command),
        ]),
        extra(row),
      ]),
    ),
  );
}

// ---------------------------------------------------------------------------
// A rehearsal
// ---------------------------------------------------------------------------

const REHEARSAL_WORDS = Object.freeze({
  running: ["info", "Running"],
  completed: ["ok", "Completed"],
  failed: ["bad", "Failed"],
  skipped: ["warn", "Skipped"],
  cancelled: ["off", "Stopped"],
});

/** Why a rehearsal ended early, by the reason it carries. */
export const REHEARSAL_WHY = Object.freeze({
  model: "The model gave no answer.",
  credentials: "A key or an access it needs is missing, or was refused.",
  budget: "Its spending limit is used up.",
  timeout: "It took longer than it may.",
  blocked: "A safety check stopped it.",
  interrupted: "It was stopped part way.",
  error: "It stopped on an error.",
  "rehearsal-unsupported": "A harness of this kind can't be rehearsed.",
});

/** Why a call was recorded instead of done. */
export const HELD_BACK = Object.freeze({
  outside: "It would have written outside the copy.",
  asked: "It would have asked you first.",
  code: "Running code needs your OK.",
  external: "It changes something outside the harness.",
  unplaced: "It does not say where it writes.",
});

/** Dollars from millionths: small amounts keep the digits that say something. Pure. */
export const dollars = (micros) =>
  micros > 0 && micros < 10_000 ? `$${(micros / 1e6).toFixed(4)}` : `$${(micros / 1e6).toFixed(2)}`;

/** What one rehearsal cost, and what that many jobs a week would. Never $0 for "not known". Pure. */
export function costWords(cost, jobs) {
  const micros = cost?.usdMicros;
  if (typeof micros !== "number") {
    return {
      once:
        cost?.unpriced === true
          ? "Cost unknown: a model it used has no price here."
          : "Cost unknown.",
      week: null,
    };
  }
  const week = Number.isInteger(jobs) && jobs > 0 ? dollars(micros * jobs) : null;
  return {
    once: `This job cost ${dollars(micros)}.`,
    week: week === null ? null : `About ${week} a week for ${jobs} ${jobs === 1 ? "job" : "jobs"}.`,
  };
}

/** One rehearsal as its card says it. Pure. */
export function rehearsalModel(answer) {
  const row = answer?.rehearsal ?? {};
  const [tone, word] = REHEARSAL_WORDS[row.state] ?? ["off", text(row.state)];
  const shown = answer?.shown ?? null;
  const calls = (rows) =>
    list(rows).map((c) => ({
      tool: text(c?.tool),
      preview: text(c?.preview),
      why: HELD_BACK[c?.why] ?? "",
    }));
  return {
    id: text(row.id),
    state: text(row.state),
    tone,
    word,
    why: row.reason === undefined ? "" : (REHEARSAL_WHY[row.reason] ?? text(row.reason)),
    completed: row.state === "completed",
    cost: row.cost ?? null,
    jobs: Number(answer?.estimate?.jobsPerWeek ?? 5),
    notes: list(answer?.notes).map(String),
    note: typeof answer?.note === "string" ? answer.note : null,
    job: text(shown?.job),
    answer: text(shown?.answer),
    would: calls(shown?.effects),
    asked: calls(shown?.asked),
    read: list(shown?.sources).map((s) => `${text(s?.tool)} ${text(s?.what)}`.trim()),
    diff: typeof shown?.diff === "string" ? shown.diff : null,
    ranCode: row.code === "host" || row.code === "sandbox",
  };
}

/** What a call does, for the tools a setup gives a harness, and which of its input says on what. */
const CALL_SAYS = Object.freeze({
  Bash: ["Run a command", "command"],
  Edit: ["Change a file", "path"],
  Read: ["Read a file", "path"],
  WebFetch: ["Read a web page", "url"],
  WebSearch: ["Search the web", "query"],
  WorkPropose: ["Suggest a piece of work", "title"],
  WorkspaceCheck: ["Run the project's checks"],
  WorkspaceOpen: ["Open a copy of the project"],
  WorkspacePublish: ["Open a pull request", "title"],
  Write: ["Write a file", "path"],
});
/** How much of what a call was about its sentence shows. */
const ABOUT_SHOWN = 100;

/** A call in a sentence, never its tool's name: that is one of the details. Pure. */
export function callWords({ tool, preview }) {
  if (!Object.hasOwn(CALL_SAYS, tool)) return "Use a tool";
  const [does, on] = CALL_SAYS[tool];
  try {
    const about = on === undefined ? "" : text(JSON.parse(preview)?.[on]).split("\n")[0].trim();
    if (about === "") return does;
    return `${does}: ${about.length > ABOUT_SHOWN ? `${about.slice(0, ABOUT_SHOWN)}…` : about}`;
  } catch {
    // Cut to a length when it was kept, so it is no whole input.
    return does;
  }
}

const callList = (label, calls) =>
  el(
    "ul",
    { "aria-label": label },
    calls.map((c) =>
      el("li", {}, [
        el("span", { text: `${callWords(c)}.` }),
        c.why === "" ? null : el("span", { text: ` ${c.why}` }),
        el("details", {}, [
          el("summary", { text: "What it was given" }),
          el("p", {}, ["Tool: ", el("code", { text: c.tool })]),
          c.preview === "" ? null : el("pre", { class: "wrap", tabindex: "0", text: c.preview }),
        ]),
      ]),
    ),
  );

/**
 * What a rehearsal showed: how it ended, what it would have done and asked, what it answered and
 * read, and what it cost. `idBase` keeps its field's id apart from another card's, and `keep`
 * puts back what was typed in it when the page is drawn again.
 */
export function rehearsalCard(answer, idBase = "rehearsal", keep = () => {}) {
  const model = rehearsalModel(answer);
  const jobs = el("input", {
    class: "input",
    type: "number",
    min: "1",
    max: "999999",
    id: `${idBase}-jobs`,
    value: String(model.jobs),
  });
  keep(`rehearsal/${model.id}/jobs`, jobs);
  const once = el("p", { text: costWords(model.cost, model.jobs).once });
  const week = el("p", { role: "status", "aria-live": "polite" });
  const estimate = () => {
    week.textContent = costWords(model.cost, Number(jobs.value)).week ?? "";
  };
  estimate();
  jobs.addEventListener("input", estimate);
  const isPriced = typeof model.cost?.usdMicros === "number" && model.completed;
  return el("section", { class: "card", "aria-labelledby": `${idBase}-title` }, [
    el("h3", { class: "card-title", id: `${idBase}-title` }, [
      el("span", { text: "The rehearsal " }),
      statusBadge(model.tone, model.word),
    ]),
    model.why === "" ? null : el("p", { text: model.why }),
    model.note === null ? null : el("p", { class: "muted", text: model.note }),
    model.job === ""
      ? null
      : el("div", {}, [
          el("h4", { text: "What it was asked" }),
          el("p", { class: "wrap", text: model.job }),
        ]),
    model.answer === ""
      ? null
      : el("div", {}, [
          el("h4", { text: "What it answered" }),
          el("p", { class: "wrap", text: model.answer }),
        ]),
    model.would.length === 0
      ? null
      : el("div", {}, [
          el("h4", { text: "What it would have done" }),
          callList("What it would have done", model.would),
        ]),
    model.diff === null
      ? null
      : el("div", {}, [
          el("h4", { text: "The change its pull request would hold" }),
          scrollRegion("The change its pull request would hold", el("pre", { text: model.diff })),
        ]),
    model.asked.length === 0
      ? null
      : el("div", {}, [
          el("h4", { text: "What it would have asked you" }),
          callList("What it would have asked you", model.asked),
        ]),
    model.read.length === 0
      ? null
      : el("details", {}, [
          el("summary", { text: "What it read" }),
          el(
            "ul",
            {},
            model.read.map((line) => el("li", {}, [el("code", { text: line })])),
          ),
        ]),
    ...model.notes.map((line) => el("p", { class: "muted", text: line })),
    el("div", {}, [
      once,
      isPriced
        ? el("div", { class: "field" }, [
            el("label", { for: jobs.id, text: "Jobs a week" }),
            jobs,
            week,
          ])
        : null,
    ]),
  ]);
}

/** Read one rehearsal and draw it, or say why it cannot be. */
export async function rehearsalOf(harness, rh, idBase) {
  const answer = await call("rehearsals.get", { params: { h: harness, rh } });
  return answer.ok
    ? rehearsalCard(answer.body, idBase)
    : el("p", {
        class: "reason",
        text: `The rehearsal can't be shown now. ${answer.error.message}`,
      });
}

/**
 * What a rehearsal is asked for: the job and what it may run. `example` is the job the harness
 * was set up with, when it has one; `controls` makes the radio groups and remembers a pick.
 */
export function rehearseForm({ example, sandbox, idBase, radios, field, keep = () => {} }) {
  const jobs = [
    ...(example ? [{ id: "case", label: BUILD_COPY.setupJob, describe: example.text }] : []),
    { id: "text", label: BUILD_COPY.ownJob },
  ];
  const which = radios("What should it do?", `${idBase}-job`, jobs, example ? "case" : "text");
  const typed = field(
    `${idBase}-text`,
    "The job, in your own words",
    el("textarea", { class: "input", rows: "3" }),
  );
  keep("rehearse/text", typed.input);
  const code = radios(
    "May it run code?",
    `${idBase}-code`,
    [
      { id: "none", label: "Not now" },
      ...(sandbox ? [{ id: "sandbox", label: "In a sandbox" }] : []),
      { id: "host", label: "On this computer", describe: BUILD_COPY.hostSays },
    ],
    "none",
  );
  const show = () => {
    typed.node.hidden = which.value() !== "text";
  };
  for (const input of which.inputs) input.addEventListener("change", show);
  show();
  return {
    nodes: [which.node, typed.node, code.node],
    /** The request's fields, or `null` once the field that lacks something says so. */
    body: () => {
      typed.fail(null);
      const isTyped = which.value() === "text";
      const words = typed.input.value.trim();
      if (isTyped && words === "") {
        typed.fail(BUILD_COPY.jobNeeded);
        return null;
      }
      const picked = code.value();
      return {
        ...(isTyped ? { input: words } : { case: example.id }),
        ...(picked === "none" ? {} : { code: picked }),
      };
    },
    fail: typed.fail,
  };
}

/** The last job of this kind on a harness, and what it said when it did not go well. Pure. */
export function lastJob(jobs, harness, kind) {
  const last = list(jobs)
    .filter((j) => j?.kind === kind && j.harnessId === harness)
    .sort((a, b) => String(a.enqueuedAt ?? "").localeCompare(String(b.enqueuedAt ?? "")))
    .at(-1);
  if (last === undefined) return null;
  const said = last.state === "failed" && typeof last.error === "string" ? last.error : null;
  return { id: text(last.jobId), state: text(last.state), said };
}

// ---------------------------------------------------------------------------
// The person's own daily summary
// ---------------------------------------------------------------------------

/** What the choice turns on: requests that wait for a decision, and every kind of failure. */
export const TOLD_AT_ONCE = Object.freeze([
  "approval-parked",
  "exit-30",
  "exit-31",
  "exit-33",
  "eval-gate-failed",
  "incident-opened",
  "crash-looping",
  "credential-probe-failed",
]);

/**
 * How the choice starts: ticked for someone who never set their notifications, and left alone
 * for someone who did, or whose notifications cannot be read. Pure.
 */
export function summaryChoice(answer) {
  if (answer?.ok !== true) return { ticked: false, own: false };
  const own = answer.body?.updatedAt !== null;
  return { ticked: !own, own };
}

/**
 * The preferences the choice saves, from the ones that stand: the person's other rules and the
 * time of a summary they have are kept, and nothing else is sent. Pure.
 */
export function summaryPut(mine, timezone) {
  const rules = list(mine?.rules).filter((rule) => !TOLD_AT_ONCE.includes(rule?.kind));
  const has = mine?.digest !== undefined && mine?.digest !== null;
  return {
    rules: [...rules, ...TOLD_AT_ONCE.map((kind) => ({ kind, enabled: true }))],
    ...(has ? {} : { digest: { at: "09:00", timezone } }),
  };
}

/** Save the choice: read again, so nothing saved meanwhile is undone. Answers what to say. */
export async function saveSummary(timezone) {
  const now = await call("notifications.preferences.get");
  if (!now.ok) return `${BUILD_COPY.summaryNot} ${now.error.message}`;
  const body = summaryPut(now.body?.mine, timezone);
  const put = await createAction("notifications.preferences.put", { body }).run();
  return put.ok ? BUILD_COPY.summarySaved : `${BUILD_COPY.summaryNot} ${put.error.message}`;
}

const zone = () => {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

// ---------------------------------------------------------------------------
// Where it runs
// ---------------------------------------------------------------------------

const HOSTS = Object.freeze([
  Object.freeze({
    id: "here",
    label: "This computer",
    describe:
      "Work pauses while it sleeps, and it stays stopped after a restart until you start it.",
  }),
  Object.freeze({
    id: "service",
    label: "This computer, as an installed service",
    describe: "Keeps running when this window is closed and after a restart.",
  }),
  Object.freeze({
    id: "server",
    label: "Run continuously on a server",
    describe: "Needs an always-on Linux or macOS computer running Home.",
  }),
]);

/**
 * The places a harness can run, from what Home says of this computer: as a service only where
 * that is supported, with the command that installs it where it is not there yet. Pure.
 */
export function hostChoices(availability) {
  const isKnown = availability !== null;
  const said = (id) => list(availability?.statements).find((s) => s?.id === id);
  const unsupported = said("windows-unsupported");
  const absent = said("no-restart-after-reboot");
  return {
    choices: HOSTS.filter((h) => h.id !== "service" || unsupported === undefined),
    unsupported: unsupported === undefined ? null : text(unsupported.text),
    install: absent === undefined ? null : text(absent.verb) || "crewhaus hangar install",
    isKnown,
  };
}

// ---------------------------------------------------------------------------
// Build and rehearse
// ---------------------------------------------------------------------------

const stepOf = (session, id) => list(session?.steps).find((s) => s?.step === id);
const stepState = (session, id) => stepOf(session, id)?.state;

/**
 * How the last build went, from the setup's step and the build that is there: a build that was
 * made and does not start is there, and so is an earlier one when the next was not made.
 */
function buildEnd(at, build) {
  if (at === "unknown") return BUILD_COPY.buildUnknown;
  if (at !== "failed") return null;
  if (build === null) return BUILD_COPY.notBuilt;
  return build.byLastStep === true ? BUILD_COPY.builtRed : BUILD_COPY.notRebuilt;
}

/** What the page says of the build a setup has. `end` is what went wrong, or `null`. Pure. */
export function buildModel(session, jobs = []) {
  const build = session?.built?.build ?? null;
  const at = stepState(session, "build");
  const last = lastJob(jobs, session?.harness, "harness-build");
  const end = buildEnd(at, build);
  const said = at === "failed" ? (last?.said ?? null) : null;
  return {
    working: at === "working",
    build,
    end: end === null ? null : [end, said].filter(Boolean).join(" "),
    check:
      build === null
        ? null
        : build.startCheck === "passed"
          ? ["ok", BUILD_COPY.starts]
          : build.startCheck === "failed"
            ? ["bad", BUILD_COPY.startsNot]
            : ["info", BUILD_COPY.unchecked],
    stale: build?.stale === true,
  };
}

/** How a rehearsal that is over is said: only one that completed is done. Pure. */
export const rehearsalEnd = ({ state, reason } = {}) =>
  state === "completed" || state === "running"
    ? BUILD_COPY[state === "running" ? "rehearsing" : "rehearsed"]
    : [BUILD_COPY.notRehearsed, reason === undefined ? "" : (REHEARSAL_WHY[reason] ?? "")]
        .filter(Boolean)
        .join(" ");

/**
 * What went wrong with a setup's last rehearsal, when it left none that says so itself: the words
 * of its job, or what it needs; `null` when nothing did. `remedy` words what a step needs. Pure.
 */
export function rehearseProblem(session, jobs = [], remedy = () => "") {
  const step = stepOf(session, "rehearse");
  // One of an earlier build says nothing of the one that is there.
  if (session?.built?.triedSinceBuild !== true) return null;
  if (session.built.rehearsal?.byLastStep === true) return null;
  if (step?.state === "unknown") return BUILD_COPY.rehearsalUnknown;
  if (step?.state !== "failed" && step?.state !== "needs-user-action") return null;
  const said = lastJob(jobs, session?.harness, "harness-rehearse")?.said ?? remedy(step.remedy);
  return [BUILD_COPY.notRehearsed, said].filter(Boolean).join(" ");
}

/** Whether a step on the harness is at work: the page looks again until it is not. Pure. */
export const isWorking = (session) =>
  ["build", "rehearse", "activate"].some((step) => stepState(session, step) === "working");

/**
 * Look again until what is at work has ended, then draw the page as it is, said politely and
 * with focus left where it is. `line` is the page's own: a page that went away stops the looks.
 * That Home does not answer is said once, and taken back when it does.
 */
async function watch(kit, line, after) {
  const look = kit.looks(line);
  for (;;) {
    const session = await look();
    if (session === null) return;
    if (kit.isBusy() || isWorking(session)) continue;
    await after(session);
    return;
  }
}

/** Home's jobs, for the words of one that failed; none when they cannot be read. */
const jobsNow = () =>
  api.jobs().then(
    (body) => [...list(body?.pending), ...list(body?.running), ...list(body?.recent)],
    () => [],
  );

/**
 * The page that builds a harness and rehearses the build. `ended` is the step that was at work
 * and has ended, whose end is said.
 */
export async function buildPage(kit, session, moved, ended = null) {
  const harness = String(session.harness);
  const isAtWork = isWorking(session);
  const [jobs, shown] = await Promise.all([
    jobsNow(),
    session.built?.rehearsal && !isAtWork
      ? call("rehearsals.get", { params: { h: harness, rh: session.built.rehearsal.id } })
      : null,
  ]);
  if (kit.gone()) return;
  const model = buildModel(session, jobs);
  const {
    rehearsable = false,
    sandbox = false,
    example = null,
    rehearsal = null,
  } = session.built ?? {};
  const isBuilt = model.build !== null && !model.stale;
  const rehearsing = stepState(session, "rehearse") === "working";
  const line = el("p", { class: "muted", id: "create-at-work" });
  if (isAtWork) line.textContent = rehearsing ? BUILD_COPY.rehearsing : BUILD_COPY.building;

  const again = async () => {
    const now = await kit.read();
    if (now !== null) await buildPage(kit, now, false);
  };
  const run = (id, body, says) => async () => {
    const request = body();
    if (request === null) return;
    const done = await kit.act(id, { params: kit.params(), body: request }, { says });
    if (done !== null) await again();
  };

  const check = el("input", { type: "checkbox", id: "create-check-start" });
  kit.keep("build/check", check, "checked");
  const buildIt = kit.button(
    "create-build",
    model.build === null ? "Build it" : "Build it again",
    run("creation.build", () => (check.checked ? { check: true } : {}), BUILD_COPY.building),
    isBuilt ? {} : kit.PRIMARY,
  );
  const form = rehearseForm({
    example,
    sandbox,
    idBase: "create-rehearse",
    radios: (legend, name, choices, chosen) =>
      kit.kept(`rehearse/${name}`, legend, name, choices, chosen),
    field: kit.field,
    keep: kit.keep,
  });
  const isRehearsed = rehearsal?.state === "completed";
  const rehearseIt = kit.button(
    "create-rehearse",
    rehearsal === null ? "Rehearse it" : "Rehearse it again",
    run("creation.rehearse", form.body, BUILD_COPY.rehearsing),
    isRehearsed ? {} : kit.PRIMARY,
  );
  if (isAtWork)
    for (const node of [buildIt, rehearseIt]) node.setAttribute("aria-disabled", "true");
  const isReady = isBuilt && (isRehearsed || !rehearsable);
  const last = shown?.ok === true ? shown.body : null;
  const problem = isAtWork ? null : rehearseProblem(session, jobs, kit.remedy);
  // One that can't be read now is still said to have been there, and how it ended.
  const unread =
    shown === null || shown.ok
      ? null
      : `${rehearsalEnd(rehearsal)} It can't be shown now. ${text(shown.error?.message)}`;

  kit.draw(
    "build",
    "Build and rehearse",
    [
      el("section", { "aria-labelledby": "create-build-title" }, [
        el("h3", { id: "create-build-title", text: "Build" }),
        el("p", { class: "muted", text: BUILD_COPY.build }),
        model.build === null
          ? null
          : el("p", {}, [statusBadge("ok", "Built"), " ", statusBadge(...model.check)]),
        model.stale
          ? el("p", {}, [statusBadge("warn", "Rebuild needed"), ` ${BUILD_COPY.stale}`])
          : null,
        model.end === null
          ? null
          : el("p", { class: "reason", id: "create-build-end", text: model.end }),
        kit.tickRow(check, BUILD_COPY.check, BUILD_COPY.checkSays),
        el("div", { class: "modal-actions" }, [buildIt]),
      ]),
      !isBuilt
        ? null
        : rehearsable
          ? el("section", { "aria-labelledby": "create-rehearse-title" }, [
              el("h3", { id: "create-rehearse-title", text: "Rehearse" }),
              el("p", { class: "muted", text: BUILD_COPY.rehearse }),
              ...form.nodes,
              el("div", { class: "modal-actions" }, [rehearseIt]),
            ])
          : el("p", { text: BUILD_COPY.noRehearsal }),
      isAtWork ? line : null,
      !isBuilt || problem === null
        ? null
        : el("p", { class: "reason", id: "create-rehearse-end", text: problem }),
      !isBuilt || unread === null ? null : el("p", { class: "reason", text: unread }),
      last === null || !isBuilt ? null : rehearsalCard(last, "create-rehearsal", kit.keep),
      !isBuilt || !isRehearsed || (last?.shown ?? null) === null
        ? null
        : corrections(kit, harness, String(last.rehearsal.id)),
      el("div", { class: "modal-actions" }, [
        kit.button("create-back", "Back", () => kit.show("summary")),
        isReady && !isAtWork
          ? kit.button("create-go", "Go on", () => kit.show("activate"), kit.PRIMARY)
          : null,
      ]),
      kit.footer([
        kit.twin(`crewhaus create build ${kit.crs()}`),
        kit.twin(`crewhaus create rehearse ${kit.crs()}`),
      ]),
    ],
    moved,
  );
  if (ended === "build") announce(model.end ?? BUILD_COPY.built);
  if (ended === "rehearse") announce(problem ?? rehearsalEnd(rehearsal ?? {}));
  if (!isAtWork) return;
  void watch(kit, line, (now) => buildPage(kit, now, false, rehearsing ? "rehearse" : "build"));
}

/** "Something's wrong": the answer it should have given, or where to change what it does. */
function corrections(kit, harness, rh) {
  const slot = el("div");
  const open = kit.button("create-wrong", BUILD_COPY.wrong, () => {
    const answer = kit.field(
      "create-expected",
      BUILD_COPY.expected,
      el("textarea", { class: "input", rows: "3" }),
    );
    kit.keep(`corrected/${rh}`, answer.input);
    const save = async () => {
      const expected = answer.input.value.trim();
      answer.fail(null);
      if (expected === "") return answer.fail(BUILD_COPY.expectedNeeded);
      const done = await kit.act(
        "creation.corrections.add",
        { params: kit.params(), body: { rh, expected } },
        { to: ({ status }) => ([400, 409, 422].includes(status) ? answer : null) },
      );
      if (done === null) return;
      kit.saved(`corrected/${rh}`);
      const kept = el("p", { tabindex: "-1", text: BUILD_COPY.corrected });
      slot.replaceChildren(kept);
      kit.land(kept);
    };
    slot.replaceChildren(
      el("div", { class: "card" }, [
        answer.node,
        el("div", { class: "modal-actions" }, [
          kit.button("create-expected-save", "Keep it as an example", save, kit.PRIMARY),
        ]),
        el("p", {}, [
          "Or change ",
          el("a", {
            href: hrefHarness(harness, "quality", "criteria"),
            text: "what counts as a good answer",
          }),
          ", or ",
          el("a", { href: hrefHarness(harness, "setup", "spec"), text: "its settings" }),
          ".",
        ]),
      ]),
    );
    answer.input.focus();
  });
  slot.appendChild(open);
  return slot;
}

// ---------------------------------------------------------------------------
// Activate
// ---------------------------------------------------------------------------

/** What an activation came to, for the page after it. Pure. */
export function startWords(start) {
  if (start?.state === "installing") return { text: BUILD_COPY.installing, command: "" };
  if (start?.state === "starting") return { text: BUILD_COPY.starting, command: "" };
  if (start?.state === "not-started")
    return { text: text(start.message), command: text(start.verb) };
  return null;
}

/**
 * The page that shows every check, asks where it runs, and activates it. `looked` is what a
 * person asked to have looked at again, whose answer is said: the checks, or the service.
 */
export async function activatePage(kit, session, moved, looked = null) {
  if (session.state === "activated") return activatedPage(kit, session, moved, null);
  const harness = String(session.harness);
  const ctx = { id: harness, dir: session.folder ?? "" };
  const [asked, where, prefs] = await Promise.all([
    call("creation.gates", { params: kit.params() }),
    call("harnesses.availability", { params: { h: harness } }),
    call("notifications.preferences.get"),
  ]);
  if (kit.gone()) return;
  const runs = session.built?.runsContinuously === true;
  const places = hostChoices(where.ok ? where.body : null);
  const choice = summaryChoice(prefs);
  const lookAgain = (what) => async () => {
    const now = await kit.read();
    if (now !== null) await activatePage(kit, now, false, what);
  };

  /** What the owner has to confirm for the build on the page: its box and its error line. */
  const acks = new Map();
  const isOwner = asked.ok && asked.body.owner === true;
  const extra = (row) => {
    if (row.id === "rehearsal" && !row.passed && row.ack.length === 0) {
      return kit.button("create-to-rehearse", "Rehearse it", () => kit.show("build"));
    }
    if (row.ack.length === 0) return null;
    if (!isOwner) return el("p", { text: BUILD_COPY.ownerOnly });
    return el(
      "div",
      {},
      row.ack.map((name) => {
        const box = el("input", { type: "checkbox", id: `create-ack-${name}` });
        const confirm = kit.confirmRow(box, ACKNOWLEDGED[name] ?? name);
        // Kept for this build only: another one asks again.
        kit.keep(`activate/ack/${shown}/${name}`, box, "checked");
        box.addEventListener("change", drawCommand);
        acks.set(name, confirm);
        return confirm.node;
      }),
    );
  };
  const checks = el("div", { id: "create-checks" });
  /** The build whose checks are on the page: the one a press activates, and no other. */
  let shown = asked.ok ? text(asked.body.deployment) : "";
  const command = el("div");
  /** The same activation in a terminal, as the page stands; none where none can be made here. */
  function drawCommand() {
    const at = runs ? host.value() : "here";
    const ticked = [...acks].filter(([, { input }]) => input.checked);
    const line = [
      `crewhaus create activate ${kit.crs()} --deployment ${shown} --host ${at}`,
      ...ticked.map(([name]) => `--ack ${name}`),
    ].join(" ");
    command.replaceChildren(...(shown === "" || at === "server" ? [] : [kit.twin(line)]));
  }
  const drawChecks = (gates) => {
    acks.clear();
    checks.replaceChildren(gateList(gateRows(gates, ctx), extra));
    drawCommand();
  };

  const host = kit.kept(
    "activate/host",
    "Where does it run?",
    "create-host",
    places.choices,
    "here",
  );
  const onServer = el("div", { id: "create-server", hidden: true }, [
    el("p", {}, [
      BUILD_COPY.server,
      el("a", { href: hrefLibrary(), text: BUILD_COPY.serverExport }),
      BUILD_COPY.serverStarts,
    ]),
  ]);
  if (asked.ok) drawChecks(asked.body.gates);
  else checks.replaceChildren(el("p", { class: "reason", text: asked.error.message }));
  // Only where something is missing: a button that is there and can't be seen would take focus.
  const asService =
    places.isKnown && places.install === null
      ? null
      : el("div", { id: "create-service", hidden: true }, [
          el("p", { text: places.isKnown ? BUILD_COPY.service : BUILD_COPY.serviceUnknown }),
          places.install === null ? null : commandLine(places.install),
          kit.button("create-look-service", "Check again", lookAgain("service")),
        ]);
  const start = el("input", { type: "checkbox", id: "create-start", checked: true });
  kit.keep("activate/start", start, "checked");
  const summary = el("input", {
    type: "checkbox",
    id: "create-summary",
    checked: choice.ticked,
    "aria-describedby": choice.own ? "create-summary-own" : null,
  });
  kit.keep("activate/summary", summary, "checked");

  const activate = async () => {
    const missing = [...acks.values()].filter(({ input }) => !input.checked);
    // Each says so beside its box, and focus goes to the first.
    for (const { fail } of missing.reverse()) fail(BUILD_COPY.confirm);
    if (missing.length > 0) return;
    const body = {
      deployment: shown,
      host: runs ? host.value() : "here",
      start: runs && start.checked,
      ...(acks.size > 0 ? { acknowledge: [...acks.keys()] } : {}),
    };
    const refused = { answer: null };
    const done = await kit.act(
      "creation.activate",
      { params: kit.params(), body },
      {
        says: BUILD_COPY.activating,
        to: (answer) => {
          if (!Array.isArray(answer.error.details?.gates)) return null;
          refused.answer = answer;
          return { fail: () => {} };
        },
      },
    );
    if (refused.answer !== null) {
      const { reason, details } = refused.answer.error;
      if (reason === "build_changed" && text(details.deployment) !== "") shown = details.deployment;
      drawChecks(details.gates);
      kit.tell(refused.answer.error);
      return;
    }
    if (done === null) return;
    // A request of its own: whatever it answers, the harness is activated.
    const notice = summary.checked ? await saveSummary(zone()) : null;
    const now = await kit.read();
    const told = { deployment: done.deployment?.id, start: done.start, notice };
    if (now !== null) await activatedPage(kit, now, true, told);
  };
  // With no checks to show there is nothing to confirm: they are read again first.
  const button = asked.ok
    ? kit.button("create-activate", "Activate it", activate, kit.PRIMARY)
    : kit.button("create-look", "Check again", lookAgain("checks"), kit.PRIMARY);
  const actions = el("div", { class: "modal-actions" }, [
    kit.button("create-back", "Back", () => kit.show("build")),
    button,
  ]);
  /** What the picked place needs: the service's command, or the way to a server and no button. */
  const place = () => {
    const at = runs ? host.value() : "here";
    onServer.hidden = at !== "server";
    if (asService !== null) asService.hidden = at !== "service";
    button.hidden = at === "server";
    startRow.hidden = at === "server";
    drawCommand();
  };
  const startRow = kit.tickRow(start, BUILD_COPY.start);
  for (const input of host.inputs) input.addEventListener("change", place);
  place();

  kit.draw(
    "activate",
    "Activate",
    [
      el("p", { class: "muted", text: BUILD_COPY.checks }),
      session.built?.build?.stale === true
        ? el("p", {}, [statusBadge("warn", "Rebuild needed"), ` ${BUILD_COPY.stale}`])
        : null,
      checks,
      runs
        ? el("div", {}, [
            host.node,
            places.unsupported === null
              ? null
              : el("p", { class: "muted", text: places.unsupported }),
            asService,
            onServer,
            startRow,
          ])
        : el("p", { text: "It runs when you ask it to, on this computer." }),
      kit.tickRow(summary, BUILD_COPY.summary),
      choice.own
        ? el("p", { class: "muted", id: "create-summary-own" }, [
            `${BUILD_COPY.summarySet} `,
            el("a", {
              href: hrefFleet("settings", "notifications"),
              text: "Change them in Settings",
            }),
          ])
        : null,
      actions,
      kit.footer([kit.twin(`crewhaus create gates ${kit.crs()}`), command]),
    ],
    moved,
  );
  if (looked === "checks" && asked.ok) announce(BUILD_COPY.checksRead);
  if (looked === "checks" && !asked.ok) announce(asked.error.message);
  if (looked !== "service") return;
  const isHere = asService === null;
  announce(
    isHere
      ? BUILD_COPY.serviceHere
      : places.isKnown
        ? BUILD_COPY.serviceNotYet
        : BUILD_COPY.serviceUnknown,
  );
  // The button that was pressed is gone: its place is the choice it was about.
  const picked = document.getElementById("create-host-service");
  if (isHere && document.activeElement?.id === "create-heading") picked?.focus();
}

/** What it came to: that it is activated, whether it runs, and where. */
async function activatedPage(kit, session, moved, told) {
  const harness = String(session.harness);
  const step = list(session.steps).find((s) => s?.step === "activate");
  const isAtWork = step?.state === "working";
  const needsPackages = step?.remedy === "install-runtime-packages";
  const [card, jobs] = await Promise.all([
    availabilityCard({ id: harness }),
    needsPackages ? jobsNow() : [],
  ]);
  if (kit.gone()) return;
  const said = lastJob(jobs, harness, "harness-install")?.said ?? null;
  const start = needsPackages
    ? { text: [BUILD_COPY.install, said].filter(Boolean).join(" "), command: "" }
    : isAtWork
      ? { text: BUILD_COPY.installing, command: "" }
      : startWords(told?.start);
  const line = el("p", { id: "create-start-says", text: start?.text ?? "" });
  // The build that runs, and never one that was built since: nobody was shown that one here.
  const newest = session.built?.build;
  const active = newest?.state === "active" ? newest.deployment : told?.deployment;
  const retry = async () => {
    const body = { deployment: active, host: "here", start: true };
    const done = await kit.act("creation.activate", { params: kit.params(), body });
    const now = done === null ? null : await kit.read();
    if (now !== null) await activatedPage(kit, now, false, { ...told, start: done.start });
  };
  kit.draw(
    "activate",
    BUILD_COPY.activated,
    [
      start === null ? null : line,
      start === null || start.command === "" ? null : commandLine(start.command),
      needsPackages && active !== undefined
        ? kit.button("create-start-again", "Try again", retry, kit.PRIMARY)
        : null,
      told?.notice ? el("p", { class: "muted", id: "create-notice", text: told.notice }) : null,
      card,
      el("p", {}, [
        el("a", { class: "btn btn-primary", href: hrefHarness(harness), text: "Open the harness" }),
      ]),
    ],
    moved,
  );
  if (!isAtWork) return;
  void watch(kit, line, async (now) => {
    const isStopped = list(now.steps).some((s) => s?.remedy === "install-runtime-packages");
    // What became of the start, as Home kept it: never a guess that it went well.
    const start = now.built?.start ?? { state: "not-started", message: BUILD_COPY.startUnknown };
    announce(isStopped ? BUILD_COPY.install : startWords(start).text);
    await activatedPage(kit, now, false, { ...told, start });
  });
}
