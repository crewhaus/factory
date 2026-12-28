/**
 * Connections › GitHub: Home's own GitHub Apps, the repositories each may use, and which
 * harness reaches which repository and until when (#522).
 *
 * - **One card per app**: its state in a word, the account and server it is on, what harnesses
 *   may do through it, how Home hears of changes, and what is left to do: choose repositories,
 *   wait for an organization's owners, accept permissions, install it again, give Home its key.
 * - **Connect** is four steps. Going to GitHub is one fresh command per press, and the page
 *   leaves only for a path of Home's own that opens once.
 * - **Back from GitHub** the address names a receipt and an outcome. The address proves
 *   nothing: what is said comes from Home (`github.status?flow=`), which answers only the
 *   person who started the flow. When Home knows nothing of it, the page says only that you
 *   are back, and how things stand. Both then leave the address, so a reload repeats nothing.
 * - Every act shows its command, is read as done only from its receipt, and says what Home
 *   could not finish. After it the page reads its state again, and focus stays where the act
 *   was.
 *
 * The models are pure and exported for tests; the page builds DOM with `el` alone.
 */

import { api } from "../api.js";
import { clear, el, skeleton, statusBadge } from "../dom.js";
import { hrefFleet, hrefHarness } from "../router.js";
import { confirmAction } from "../ui/dialog.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { normalizeRows } from "../util.js";
import { call, createAction, discover, wasMade, whyNotMade } from "../v1.js";
import { shellArg } from "./access.js";

const list = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" ? value : "");

// ---------------------------------------------------------------------------
// What the page says
// ---------------------------------------------------------------------------

/** The step each way back from GitHub changed: where its result is drawn, and focus goes. */
export const OUTCOME_STEP = Object.freeze({
  "app-created": "create",
  "app-pending": "create",
  "app-failed": "create",
  installed: "repositories",
  waiting: "repositories",
  "install-failed": "repositories",
  linked: "account",
  "already-linked": "account",
  "link-failed": "account",
});

/** The words for a way back Home does not know: they claim neither that it worked nor not. */
export const BACK_UNKNOWN = Object.freeze({
  heading: "You're back from GitHub",
  next: "This is how it stands.",
});

const FLOW_RE = /^cmd_[0-9a-hjkmnp-tv-z]{26}$/;
const CON_RE = /^con_[0-9a-hjkmnp-tv-z]{26}$/;
const PAGE_RE = /^\/oauth\/github\/(?:form|go)\/[0-9a-f]{48}$/;
/** The contract's own grammar of a GitHub login, and of another server's host. */
export const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::[0-9]{1,5})?$/;

/** The path on Home a start answered, when it is one the page may go to; else `null`. Pure. */
export function pathToGithub(answer) {
  const path = answer?.body?.formUrl ?? answer?.body?.url;
  return typeof path === "string" && PAGE_RE.test(path) ? path : null;
}

/** An address a link may lead to: https alone. Pure. */
export function safeHref(address) {
  try {
    const url = new URL(text(address));
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** What the address asks the page for: a way back from GitHub, or one app's card. Pure. */
export function askedOf(query) {
  const { flow, outcome, app } = query ?? {};
  return {
    back:
      flow === undefined && outcome === undefined
        ? null
        : {
            ref: FLOW_RE.test(text(flow)) ? flow : null,
            step: Object.hasOwn(OUTCOME_STEP, text(outcome)) ? OUTCOME_STEP[outcome] : null,
          },
    app: app === undefined ? null : text(app),
  };
}

/**
 * What the page says of a way back, and the step it is about. Only Home's own result says
 * what happened: without one the outcome in the address picks a step, and nothing more. Pure.
 */
export function backModel(back, result) {
  if (
    result !== null &&
    typeof result === "object" &&
    Object.hasOwn(OUTCOME_STEP, result.outcome)
  ) {
    return {
      known: true,
      step: OUTCOME_STEP[result.outcome],
      connection: typeof result.connection === "string" ? result.connection : null,
      heading: text(result.heading),
      lines: [text(result.next)].filter((line) => line !== ""),
    };
  }
  return {
    known: false,
    step: back?.step ?? null,
    connection: null,
    heading: BACK_UNKNOWN.heading,
    lines: [BACK_UNKNOWN.next],
  };
}

const READS = Object.freeze({
  metadata: "repository details",
  contents: "files",
  issues: "issues",
  pull_requests: "pull requests",
  checks: "check results",
  actions: "workflow runs",
});

/** What an app can't do while an account has not granted it, in words. Pure. */
export function lacksWords(lacks) {
  const words = list(lacks).map((lack) => {
    const [permission, level] = String(lack).split(":");
    if (level === "write") {
      return permission === "issues" ? "comment on issues" : "open pull requests";
    }
    return `read ${READS[permission] ?? permission}`;
  });
  const each = [...new Set(words)];
  return each.length < 2 ? each.join("") : `${each.slice(0, -1).join(", ")} or ${each.at(-1)}`;
}

const count = (n) => `${n} ${n === 1 ? "repository" : "repositories"}`;

/**
 * One installation: its line, and the way on. `on` is what the way on does: `"pick"` goes to
 * GitHub to choose repositories, `"open"` opens the installation's page there. Pure.
 */
export function installationModel(installation, app) {
  const account = text(installation?.account) || text(app?.account) || "your account";
  const owner =
    app?.accountType === "organization" ? `An owner of ${account} has to` : "You have to";
  const page = safeHref(installation?.settingsUrl);
  const open = { on: page === null ? null : "open", page, label: "Open GitHub" };
  if (installation?.state === "waiting") {
    return {
      line: `Waiting for approval from ${account}'s owners. Home notices when it is approved.`,
      on: null,
      page: null,
    };
  }
  if (installation?.state === "suspended") {
    return {
      line: `Suspended on GitHub for ${account}. ${owner} end the suspension there.`,
      ...open,
    };
  }
  if (list(installation?.lacks).length > 0) {
    return {
      line: `The app can't ${lacksWords(installation.lacks)} in ${account}. ${owner} accept its new permissions on GitHub.`,
      ...open,
    };
  }
  const repositories = Number(installation?.repositories ?? 0);
  if (repositories === 0) {
    return { line: "No repositories yet. Choose some on GitHub.", on: "pick", page: null };
  }
  return {
    line:
      installation?.selection === "all"
        ? `Every repository of ${account}: ${count(repositories)}.`
        : `${count(repositories)} of ${account}.`,
    ...open,
    label: "Change them on GitHub",
  };
}

/** An app's state in a word, with its tone. Pure. */
export function appState(app) {
  const installations = list(app?.installations);
  const every = (test) => installations.length > 0 && installations.every(test);
  if (app?.state === "creating") return { tone: "warn", word: "Not created yet" };
  if (app?.state === "failed") return { tone: "bad", word: "Not created" };
  if (app?.state !== "connected") return { tone: "warn", word: text(app?.state) || "Unknown" };
  if (app?.configured?.pem === false) return { tone: "bad", word: "Key missing" };
  if (app?.uninstalled === true) return { tone: "bad", word: "Removed on GitHub" };
  if (installations.length === 0) return { tone: "warn", word: "Needs repositories" };
  if (every((i) => i?.state === "waiting")) return { tone: "warn", word: "Waiting for approval" };
  if (every((i) => i?.state === "suspended")) return { tone: "bad", word: "Suspended" };
  if (installations.some((i) => list(i?.lacks).length > 0)) {
    return { tone: "warn", word: "Needs permission" };
  }
  return { tone: "ok", word: "Connected" };
}

const STORE_WORDS = Object.freeze({
  file: "Its key is kept in a private file on this computer.",
  keychain: "Its key is kept in this computer's keychain.",
});

/** One app's card: its name, its state, and a line for each thing it says. Pure. */
export function appModel(app, store) {
  const connection = text(app?.connection);
  const made = app?.state === "connected";
  const org = app?.accountType === "organization";
  const account = text(app?.account) || "Your account";
  const host = typeof app?.host === "string" ? app.host : null;
  const does = app?.access === "propose" ? "Read and open pull requests" : "Read only";
  const installations = list(app?.installations);
  const again =
    app?.state === "creating" || app?.state === "failed"
      ? {
          line: `Not created on GitHub yet.${app.state === "creating" ? " Home removes this by itself." : ""}`,
          // The choices it was started with, so nothing is asked twice.
          choices: {
            ...EMPTY_CHOICES,
            where: text(app?.account) === "" ? "personal" : "organization",
            org: text(app?.account),
            elsewhere: host !== null && host !== "github.com",
            host: host !== null && host !== "github.com" ? host : "",
            access: app?.access === "propose" ? "propose" : "read",
            issues: app?.issuesWrite === true,
          },
        }
      : null;
  return {
    connection,
    name: text(app?.name) || connection,
    state: appState(app),
    lines: [
      `${account}, ${host === null ? "on a GitHub server Home cannot read" : `on ${host}`}.`,
      `${does}${app?.issuesWrite === true ? ", and comment on issues" : ""}.`,
      ...(made
        ? [
            app?.updates === "webhooks"
              ? "Home hears at once when the app or its repositories change on GitHub."
              : "Home checks GitHub for changes every 15 minutes, because it has no public address.",
            ...(app?.configured?.pem === true && Object.hasOwn(STORE_WORDS, text(store))
              ? [STORE_WORDS[store]]
              : []),
          ]
        : []),
    ],
    again,
    made,
    settings: safeHref(app?.settingsUrl),
    keyMissing: made && app?.configured?.pem === false,
    repositories: !made
      ? null
      : {
          line:
            app?.uninstalled === true
              ? `The app was removed from ${text(app?.account) || "your account"} on GitHub.`
              : installations.length === 0
                ? `Choose the repositories of ${org ? account : "your account"} it may use, on GitHub.`
                : null,
          go:
            app?.uninstalled === true
              ? "Install it again"
              : installations.length === 0
                ? "Continue to GitHub"
                : null,
          installations: installations.map((i) => ({
            connection: text(i?.connection),
            ...installationModel(i, app),
          })),
        },
  };
}

const WHY = Object.freeze({
  absent: "GitHub access has not been issued yet.",
  expired: "GitHub access has expired.",
  unreadable: "GitHub access can't be read.",
});

/** One harness and the repository it reaches, with until when, or why not now. Pure. */
export function boundModel(row, names) {
  const harness = text(row?.harness);
  const why = row?.why === null || row?.why === undefined ? null : text(row.why);
  return {
    harness,
    binding: text(row?.binding),
    name: names?.get(harness) ?? harness,
    repo: text(row?.repo),
    until: why === null && typeof row?.leaseUntil === "string" ? row.leaseUntil : null,
    why: why === null ? null : (WHY[why] ?? "It has no GitHub access now."),
  };
}

const TWINS = Object.freeze({
  "github.apps.start": () => "crewhaus github connect",
  "github.installations.start": ({ con }) => `crewhaus github install ${shellArg(con)}`,
  "github.installations.sync": ({ con }) => `crewhaus github sync ${shellArg(con)}`,
  "github.leases.refresh": ({ hrn }) => `crewhaus github refresh --harness ${shellArg(hrn)}`,
  "github.disconnect": ({ con, appName }) =>
    `crewhaus github disconnect ${shellArg(con)} --confirm ${shellArg(appName)}`,
  "access.links.revoke": ({ lnk }) => `crewhaus access unlink ${shellArg(lnk)}`,
});

/** The command that does the same as an act of this page, as it is pasted. Pure. */
export const githubTwin = (operation, params = {}) => TWINS[operation]?.(params) ?? null;

/** What Home could not finish of a command: the note of every effect that failed. Pure. */
export const leftOpen = (answer) =>
  list(answer?.body?.receipt?.effects).flatMap((e) =>
    e?.status === "failed" && text(e?.note) !== "" ? [e.note] : [],
  );

/** What the Connect form holds before anyone chose anything. */
export const EMPTY_CHOICES = Object.freeze({
  where: "personal",
  org: "",
  elsewhere: false,
  host: "",
  access: "read",
  issues: false,
});

/** A server's address as its host: what a person pastes may have a scheme and a slash. Pure. */
export const hostOf = (value) =>
  text(value)
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/+$/, "");

/** The choices as a request, or the field that needs another answer and why. Pure. */
export function connectBody(choices) {
  const org = text(choices?.org).trim();
  const host = hostOf(choices?.host);
  if (choices?.where === "organization" && !LOGIN_RE.test(org)) {
    return {
      field: "org",
      message:
        org === ""
          ? "Type the organization's name on GitHub."
          : "A GitHub organization's name is letters, digits and dashes.",
    };
  }
  if (choices?.elsewhere === true && !HOST_RE.test(host)) {
    return { field: "host", message: "Type its address, such as ghe.example.com." };
  }
  return {
    body: {
      account: choices?.where === "organization" ? "organization" : "personal",
      ...(choices?.where === "organization" ? { org } : {}),
      ...(choices?.elsewhere === true && host !== "github.com" ? { host } : {}),
      access: choices?.access === "read" ? "read" : "propose",
      issuesWrite: choices?.issues === true,
    },
  };
}

/**
 * The person's own GitHub account: linked, and as whom; or what linking it needs. `links` is
 * their answer of `access.links.list`, `apps` those of `github.status`, or `null` when it could
 * not be read. Pure.
 */
export function accountModel({ self, links, apps, mayConnect }) {
  if (links?.ok !== true || !Array.isArray(links.body?.items)) {
    return { state: "unread", line: "Your linked accounts couldn't be read." };
  }
  const mine = links.body.items.filter(
    (l) =>
      l?.provider === "github" &&
      l.state !== "revoked" &&
      l.revokedAt === undefined &&
      (self === undefined || l.principal === self),
  );
  if (mine.length > 0) {
    return {
      state: "linked",
      links: mine.map((l) => ({
        id: text(l.id),
        line:
          text(l.login) !== "" ? `Linked as @${l.login} on GitHub` : "Linked to a GitHub account",
      })),
    };
  }
  if (apps === null) {
    return { state: "unread", line: "Home could not say whether GitHub is connected." };
  }
  if (list(apps).some((a) => a?.state === "connected")) return { state: "ready" };
  return mayConnect
    ? { state: "connect-first", line: "Connect GitHub first." }
    : { state: "ask", line: "Ask Home's owner to connect GitHub." };
}

// ---------------------------------------------------------------------------
// Small parts
// ---------------------------------------------------------------------------

/**
 * Run `work` for one press. The button says it is at work with `aria-disabled`, never
 * `disabled`, so focus stays on it, and a second press does nothing.
 */
async function pressed(control, work) {
  if (control.getAttribute("aria-disabled") === "true") return;
  control.setAttribute("aria-disabled", "true");
  try {
    await work();
  } finally {
    control.removeAttribute("aria-disabled");
  }
}

const sameAs = (command) =>
  command === null
    ? null
    : el("p", { class: "muted small same-as" }, [
        "Same as ",
        el("code", { tabindex: "0", text: command }),
      ]);

const noCommand = (reason) =>
  reason === "" ? null : el("p", { class: "muted small", text: reason });

/** A link to a page elsewhere, or its words alone when the address is not one to follow. */
function linkOut(address, label, className = null) {
  const href = safeHref(address);
  return href === null
    ? el("span", { text: label })
    : el("a", { class: className, href, rel: "noopener noreferrer", text: label });
}

/** A sentence of Home's, with each https address in it as a link. */
function sentence(line) {
  return el(
    "p",
    null,
    String(line)
      .split(/(https:\/\/[^\s]*[^\s.,;:!?)])/)
      .filter((part) => part !== "")
      .map((part) => (safeHref(part) === null ? part : linkOut(part, part))),
  );
}

/** What an act or a way back came to: a heading, and what to do next. */
function resultBox(result, id) {
  return el("div", { class: `github-result ${result.ok === false ? "is-bad" : ""}`.trim() }, [
    el("p", { class: "github-result-heading", id: id ?? null }, [
      el("strong", { text: result.heading }),
    ]),
    ...result.lines.map(sentence),
  ]);
}

const button = (label, work, attrs = {}) => {
  const control = el("button", {
    class: "btn",
    type: "button",
    text: label,
    onClick: () => void pressed(control, work),
    ...attrs,
  });
  return control;
};

/** The line under a button for why it did nothing: shown, and said at once. */
function refusalLine() {
  const node = el("p", { class: "field-issue", hidden: true });
  return {
    node,
    says: (message, control) => {
      node.textContent = message;
      node.hidden = false;
      control.focus();
      announce(message, { assertive: true });
    },
  };
}

/** One labelled text field, its hint, and its own error. */
function textField({ id, label, hint, value, onInput }) {
  const input = el("input", {
    class: "input",
    type: "text",
    id,
    value,
    autocomplete: "off",
    autocapitalize: "none",
    spellcheck: "false",
    "aria-describedby": hint === undefined ? null : `${id}-hint`,
    onInput: () => onInput(input.value),
  });
  const error = el("p", { class: "field-issue", id: `${id}-error`, hidden: true });
  const hints = hint === undefined ? [] : [`${id}-hint`];
  return {
    node: el("div", { class: "field" }, [
      el("label", { for: id, text: label }),
      hint === undefined ? null : el("p", { class: "muted small", id: `${id}-hint`, text: hint }),
      input,
      error,
    ]),
    clear: () => {
      error.hidden = true;
      input.removeAttribute("aria-invalid");
      if (hints.length === 0) input.removeAttribute("aria-describedby");
      else input.setAttribute("aria-describedby", hints.join(" "));
    },
    fail: (message) => {
      error.textContent = message;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", [`${id}-error`, ...hints].join(" "));
      input.focus();
      announce(message, { assertive: true });
    },
  };
}

/** A box or a circle, with its label beside it. */
function tick({ type, name, id, label, checked, onPick }) {
  const input = el("input", {
    type,
    name: name ?? null,
    id,
    checked,
    onChange: () => onPick(input),
  });
  return el("div", { class: "create-tick" }, [input, el("label", { for: id, text: label })]);
}

/** Why an operation has no command, in the contract's own words. */
async function noTwinWords(operation) {
  const table = await discover().catch(() => null);
  return text(list(table?.operations).find((op) => op?.id === operation)?.noTwinReason);
}

const can = (me, permission) =>
  // A Home that cannot say who asks decides each command itself, and says why it refuses one.
  me?.ok === true ? me.body?.can?.[permission] === true : true;

const OWNER_ONLY =
  "An owner of this Home can connect GitHub, choose its repositories and disconnect it.";

// ---------------------------------------------------------------------------
// Going to GitHub
// ---------------------------------------------------------------------------

/**
 * Start one flow and go where it leads: a fresh command for this press. Answers what to say
 * when the page stays where it is.
 */
async function goToGithub(operation, opts) {
  const answer = await createAction(operation, opts).run();
  const path = wasMade(answer) ? pathToGithub(answer) : null;
  if (path !== null) {
    window.location.assign(path);
    return null;
  }
  return whyNotMade(answer) ?? "Home did not answer with a page to go to. Try again.";
}

/**
 * A button that goes to GitHub, with its own line for a refusal. `opts` answers what to send,
 * or `null` when a field needs another answer first.
 */
function githubButton(label, operation, opts, signal, attrs = {}) {
  const why = refusalLine();
  const control = button(
    label,
    async () => {
      const sends = opts();
      if (sends === null) return;
      const refused = await goToGithub(operation, sends);
      if (signal?.aborted !== true && refused !== null) why.says(refused, control);
    },
    attrs,
  );
  return [control, why.node];
}

// ---------------------------------------------------------------------------
// Your GitHub account: here, and in Your account
// ---------------------------------------------------------------------------

/**
 * The person's own GitHub account: link it, or who it is linked to, with Unlink. `again`
 * draws whatever holds it afresh and moves focus there; `here` says it is on the GitHub page.
 * One function for that page and for Your account.
 */
export async function githubAccount({ me, links, apps, signal, again, here = false }) {
  const self = me?.ok === true ? me.body?.principal?.id : undefined;
  const model = accountModel({
    self,
    links,
    apps,
    mayConnect: can(me, "home.settings.manage"),
  });
  if (model.state === "linked") {
    const why = refusalLine();
    return el("div", { class: "github-account" }, [
      ...model.links.map((link) => {
        const unlink = button("Unlink", async () => {
          const answer = await createAction("access.links.revoke", {
            params: { lnk: link.id },
            body: {},
          }).run();
          if (signal?.aborted === true) return;
          if (!wasMade(answer))
            return why.says(whyNotMade(answer) ?? "It is still linked.", unlink);
          await again();
          announce("Your GitHub account is no longer linked.");
        });
        return el("div", null, [
          el("p", { text: link.line }),
          unlink,
          sameAs(githubTwin("access.links.revoke", { lnk: link.id })),
        ]);
      }),
      why.node,
    ]);
  }
  if (model.state === "ready") {
    return el("div", { class: "github-account" }, [
      el("p", {
        class: "muted",
        text: "Link it so that Home knows which GitHub account is yours.",
      }),
      ...githubButton("Link GitHub", "me.links.github.start", () => ({ body: {} }), signal),
      noCommand(await noTwinWords("me.links.github.start")),
    ]);
  }
  return el("div", { class: "github-account" }, [
    model.state === "connect-first" && !here
      ? el("p", null, [el("a", { href: hrefFleet("connections", "github"), text: model.line })])
      : el("p", { class: "muted", text: model.line }),
  ]);
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const cardId = (con) => `github-app-${con}`;
const reposId = (con) => `github-repositories-${con}`;
const ACCOUNT_ID = "github-account";
const CONNECT_ID = "github-connect";
const CREATE_ID = "github-step-create";
const RESULT_ID = "github-result";

/** Where focus goes for a step, on the page as it is drawn: the heading of what it changed. */
function headingFor(step, connection, view) {
  if (step === "account") return ACCOUNT_ID;
  const app =
    view.apps.find((a) => a.connection === connection) ??
    (connection === null ? view.apps[0] : undefined);
  if (step === "create") return app === undefined ? CREATE_ID : cardId(app.connection);
  if (step === "repositories" && app?.made === true) return reposId(app.connection);
  return RESULT_ID;
}

export async function renderGithub(root, ctx = {}) {
  const signal = ctx.signal;
  const gone = () => signal?.aborted === true;
  const asked = askedOf(ctx.route?.query);
  /** What the page holds between two drawings: the form's draft, and the last result. */
  const state = {
    choices: { ...EMPTY_CHOICES },
    connecting: false,
    /** `{at, heading, lines, ok}`: `at` is the id of the heading it is drawn under. */
    result: null,
  };
  clear(root).appendChild(skeleton(4));

  const read = async (flow) => {
    const [status, me, links, feed] = await Promise.all([
      call("github.status", flow === undefined ? {} : { query: { flow } }),
      call("me.get"),
      call("access.links.list", { query: { limit: "500" } }),
      api.harnesses().catch(() => []),
    ]);
    return { status, me, links, harnesses: normalizeRows(feed) };
  };

  let last;
  /** Draw what was read, then put focus on `focusId` when it is there. */
  const show = async (found, focusId) => {
    last = found;
    await draw(found);
    if (gone() || focusId === undefined) return;
    document.getElementById(focusId)?.focus();
  };
  const again = async (focusId) => {
    const fresh = await read();
    if (!gone()) await show(fresh, focusId);
  };

  /** Run one command of the page and say what it came to, under the heading `at`. */
  const act = async (operation, opts, { at, done, not, focusId }) => {
    const answer = await createAction(operation, opts).run();
    if (gone()) return;
    const made = wasMade(answer);
    const why = made ? undefined : whyNotMade(answer);
    state.result = {
      at,
      ok: made,
      heading: made ? done : not,
      lines: [
        ...(why === undefined ? [] : [why]),
        ...leftOpen(answer).filter((note) => note !== why),
        ...(text(answer.body?.next) !== "" ? [answer.body.next] : []),
      ],
    };
    await again(made ? focusId : (opts.stays ?? focusId));
    if (gone()) return;
    announce([`${state.result.heading}.`, ...state.result.lines].join(" "), { assertive: !made });
  };

  const resultAt = (id) => (state.result?.at === id ? resultBox(state.result) : null);

  // ---- One app -----------------------------------------------------------

  function appCard(card, me, keyWords) {
    const { connection: con, name } = card;
    const settings = can(me, "home.settings.manage");
    const checks = card.made && can(me, "home.registry.manage");
    const pick = (label, id) => [
      ...githubButton(
        label,
        "github.installations.start",
        () => ({ params: { con }, body: {} }),
        signal,
        { class: "btn btn-primary", id },
      ),
      sameAs(githubTwin("github.installations.start", { con })),
    ];
    const checkId = `github-check-${con}`;
    const repositories = card.repositories;
    return el("section", { class: "card github-card", "aria-labelledby": cardId(con) }, [
      el("div", { class: "rollup" }, [
        el("h2", { class: "card-title as-named", id: cardId(con), tabindex: "-1", text: name }),
        statusBadge(card.state.tone, card.state.word),
      ]),
      resultAt(cardId(con)),
      ...card.lines.map((line) => el("p", { class: "muted", text: line })),
      card.again === null
        ? null
        : el("div", null, [
            el("p", { text: card.again.line }),
            settings
              ? button("Start again", () => {
                  state.choices = { ...card.again.choices };
                  state.connecting = true;
                  return show(last, CREATE_ID);
                })
              : null,
          ]),
      card.keyMissing ? keyField(card, settings, keyWords) : null,
      repositories === null
        ? null
        : el("div", { class: "github-repositories" }, [
            el("h3", { id: reposId(con), tabindex: "-1", text: "Repositories" }),
            resultAt(reposId(con)),
            repositories.line === null ? null : el("p", { text: repositories.line }),
            ...(repositories.go !== null && settings
              ? pick(repositories.go, `github-pick-${con}`)
              : []),
            ...repositories.installations.flatMap((i) => [
              el("p", { text: i.line }),
              i.on === "open" ? el("p", null, [linkOut(i.page, i.label, "btn")]) : null,
              ...(i.on === "pick" && settings
                ? pick("Continue to GitHub", `github-pick-${i.connection}`)
                : []),
            ]),
          ]),
      checks
        ? el("div", { class: "github-act" }, [
            button(
              "Check now",
              () =>
                act(
                  "github.installations.sync",
                  { params: { con }, body: {} },
                  {
                    at: reposId(con),
                    done: "Home has read this app on GitHub again",
                    not: "Home could not read this app on GitHub",
                    focusId: checkId,
                  },
                ),
              { id: checkId, "aria-describedby": cardId(con) },
            ),
            sameAs(githubTwin("github.installations.sync", { con })),
          ])
        : null,
      settings && card.made ? disconnectPart(card) : null,
    ]);
  }

  function disconnectPart({ connection: con, name }) {
    const id = `github-disconnect-${con}`;
    return el("div", { class: "github-act" }, [
      button(
        "Disconnect",
        () =>
          confirmAction({
            level: "typed",
            title: `Disconnect ${name}`,
            lead: "Harnesses lose GitHub access, and the app's keys are deleted from this computer.",
            confirmName: name,
            action: "Disconnect",
            onConfirm: () =>
              void act(
                "github.disconnect",
                { params: { con }, body: { confirmName: name }, stays: id },
                {
                  at: RESULT_ID,
                  done: `${name} is disconnected`,
                  not: `${name} is not disconnected`,
                  focusId: RESULT_ID,
                },
              ),
          }),
        { class: "btn btn-danger", id, "aria-describedby": cardId(con) },
      ),
      sameAs(githubTwin("github.disconnect", { con, appName: name })),
    ]);
  }

  /** Home has no key for an app: the file GitHub gives its owner is read here, and sent once. */
  function keyField(card, settings, keyWords) {
    const id = `github-key-${card.connection}`;
    const why = el("p", { class: "field-issue", id: `${id}-error`, hidden: true });
    const says = (message) => {
      why.textContent = message;
      why.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", `${id}-error ${id}-hint`);
      input.focus();
      announce(message, { assertive: true });
    };
    const input = el("input", {
      type: "file",
      id,
      accept: ".pem",
      "aria-describedby": `${id}-hint`,
    });
    const send = button("Give Home this key", async () => {
      const [file] = input.files ?? [];
      if (file === undefined) return says("Choose the .pem file GitHub gave you.");
      // The key goes in this one request. Nothing on the page holds it before or after.
      const answer = await createAction("github.apps.key.replace", {
        params: { con: card.connection },
        body: { privateKey: await file.text() },
      }).run();
      input.value = "";
      if (gone()) return;
      if (!wasMade(answer)) return says(whyNotMade(answer) ?? "Home did not take the key.");
      state.result = {
        at: cardId(card.connection),
        ok: true,
        heading: "Home has the key",
        lines: [],
      };
      await again(cardId(card.connection));
      announce("Home has the key.");
    });
    return el("div", { class: "github-key" }, [
      el("p", { text: "Home does not have this app's key." }),
      ...(settings
        ? [
            el("div", { class: "field" }, [
              el("label", { for: id, text: "The app's new key" }),
              el("p", { class: "muted small", id: `${id}-hint` }, [
                "On GitHub, open ",
                linkOut(card.settings, "the app's settings"),
                ", generate a private key, and choose the .pem file here.",
              ]),
              input,
              why,
            ]),
            send,
            noCommand(keyWords),
          ]
        : [el("p", { class: "muted", text: "An owner of this Home can give it a new one." })]),
    ]);
  }

  // ---- Connect -------------------------------------------------------------

  function connectPart(none) {
    const { choices } = state;
    const set = (change) => Object.assign(choices, change);
    const step = (title, id, children) =>
      el("li", null, [el("h3", { id, tabindex: "-1", text: title }), ...children]);
    const org = textField({
      id: "github-org",
      label: "The organization's name",
      value: choices.org,
      onInput: (value) => set({ org: value }),
    });
    const host = textField({
      id: "github-host",
      label: "Its address",
      hint: "Such as ghe.example.com.",
      value: choices.host,
      onInput: (value) => set({ host: value }),
    });
    org.node.hidden = choices.where !== "organization";
    host.node.hidden = !choices.elsewhere;
    const review = el("p", {
      text: "Turn on branch protection on GitHub, so that a pull request needs a review.",
    });
    review.hidden = choices.access !== "propose";
    const where = (id, label) =>
      tick({
        type: "radio",
        name: "github-where",
        id: `github-where-${id}`,
        label,
        checked: choices.where === id,
        onPick: () => {
          set({ where: id });
          org.node.hidden = id !== "organization";
        },
      });
    const access = (id, label) =>
      tick({
        type: "radio",
        name: "github-access",
        id: `github-access-${id}`,
        label,
        checked: choices.access === id,
        onPick: () => {
          set({ access: id });
          review.hidden = id !== "propose";
        },
      });
    const [go, why] = githubButton(
      "Continue to GitHub",
      "github.apps.start",
      () => {
        org.clear();
        host.clear();
        const asks = connectBody(choices);
        if (asks.body !== undefined) return { body: asks.body };
        (asks.field === "org" ? org : host).fail(asks.message);
        return null;
      },
      signal,
      { class: "btn btn-primary", id: "github-go" },
    );
    return el("section", { class: "card github-connect", "aria-labelledby": CONNECT_ID }, [
      el("h2", {
        class: "card-title",
        id: CONNECT_ID,
        tabindex: "-1",
        text: none ? "Connect GitHub" : "Connect another account",
      }),
      none ? el("p", { text: "GitHub is not connected yet." }) : null,
      el("p", {
        class: "muted",
        text: "Home makes a GitHub App of your own. You choose what it may reach, and its key stays on this computer.",
      }),
      el("ol", { class: "github-steps" }, [
        step("Where are your repositories?", "github-step-where", [
          el("fieldset", { "aria-labelledby": "github-step-where" }, [
            where("personal", "My account"),
            where("organization", "An organization"),
            org.node,
          ]),
          tick({
            type: "checkbox",
            id: "github-elsewhere",
            label: "My GitHub is at another address",
            checked: choices.elsewhere,
            onPick: (input) => {
              set({ elsewhere: input.checked });
              host.node.hidden = !input.checked;
            },
          }),
          host.node,
        ]),
        step("What may harnesses do?", "github-step-may", [
          el("fieldset", { "aria-labelledby": "github-step-may" }, [
            access("read", "Read only"),
            access("propose", "Read and open pull requests"),
          ]),
          tick({
            type: "checkbox",
            id: "github-issues",
            label: "Comment on issues",
            checked: choices.issues,
            onPick: (input) => set({ issues: input.checked }),
          }),
          el("p", { text: "It never merges. You review every change." }),
          review,
        ]),
        step("Create the app on GitHub", CREATE_ID, [
          resultAt(CREATE_ID),
          el("p", { class: "muted", text: "GitHub asks you to confirm its name and permissions." }),
          go,
          why,
          sameAs(githubTwin("github.apps.start")),
        ]),
        step("Choose repositories", "github-step-choose", [
          el("p", {
            class: "muted",
            text: "GitHub brings you back here, and you choose which ones it may use.",
          }),
        ]),
      ]),
    ]);
  }

  // ---- Harnesses -------------------------------------------------------------

  function harnessesPart(status, me, names) {
    const rows = list(status.bound).map((row) => boundModel(row, names));
    const note = text(status.note);
    const refreshes = can(me, "h.connection.manage");
    return el("section", { class: "card", "aria-labelledby": "github-harnesses" }, [
      el("h2", { class: "card-title", id: "github-harnesses", tabindex: "-1", text: "Harnesses" }),
      resultAt("github-harnesses"),
      note !== "" ? el("p", { class: "muted", text: note }) : null,
      rows.length === 0 && note === ""
        ? el("div", null, [
            el("p", { text: "No harness uses these repositories yet." }),
            sameLine("To give a harness one: ", "crewhaus repo bind <name> <connection>"),
          ])
        : null,
      rows.length === 0
        ? null
        : el(
            "ul",
            { class: "home-list github-harnesses" },
            rows.map((row) => harnessRow(row, refreshes)),
          ),
      status.truncated === true
        ? el("p", { class: "muted", text: "There are more harnesses than this page shows." })
        : null,
    ]);
  }

  const sameLine = (says, command) =>
    el("p", { class: "muted small same-as" }, [says, el("code", { tabindex: "0", text: command })]);

  function harnessRow(row, refreshes) {
    const id = `github-bound-${row.harness}-${row.binding}`;
    return el("li", null, [
      el("p", { id, tabindex: "-1" }, [
        el("a", { href: hrefHarness(row.harness), text: row.name }),
        `: ${row.repo}. `,
        ...(row.until === null
          ? [row.why ?? ""]
          : ["GitHub access until ", clock(row.until), "; Home renews it while it runs."]),
      ]),
      row.why !== null && refreshes
        ? button(
            "Refresh now",
            () =>
              act(
                "github.leases.refresh",
                { params: { h: row.harness }, body: {}, stays: `${id}-refresh` },
                {
                  at: "github-harnesses",
                  done: `${row.name} has GitHub access`,
                  not: `${row.name} did not get GitHub access`,
                  focusId: id,
                },
              ),
            { id: `${id}-refresh`, "aria-describedby": id },
          )
        : null,
      row.why !== null && refreshes
        ? sameAs(githubTwin("github.leases.refresh", { hrn: row.harness }))
        : null,
    ]);
  }

  // ---- The whole page ----------------------------------------------------------

  let view = { apps: [] };

  async function draw({ status, me, links, harnesses }) {
    if (!status.ok) {
      clear(root).appendChild(
        emptyFor({
          cause: status.status === 403 ? "no-access" : "connection-failed",
          subject: "GitHub's connections",
          detail: status.error?.message,
          ...(status.status === 403 ? {} : { onAction: () => void again() }),
        }),
      );
      return;
    }
    const body = status.body ?? {};
    const apps = list(body.apps);
    view = { apps: apps.map((app) => appModel(app, body.store)) };
    const settings = can(me, "home.settings.manage");
    // A Home that serves no GitHub says so, and names nothing that would connect it.
    const served = body.present === true || text(body.verb) !== "";
    const none = apps.length === 0;
    const names = new Map(
      harnesses.map((h) => [String(h.id), text(h.specName) === "" ? String(h.id) : h.specName]),
    );
    const keyWords = view.apps.some((a) => a.keyMissing)
      ? await noTwinWords("github.apps.key.replace")
      : "";
    const account = await githubAccount({
      me,
      links,
      apps,
      signal,
      again: () => again(ACCOUNT_ID),
      here: true,
    });
    if (gone()) return;
    const unknownApp =
      asked.app !== null &&
      !view.apps.some((a) => a.connection === asked.app) &&
      state.result === null;
    clear(root);
    if (state.result?.at === RESULT_ID) {
      root.appendChild(
        el("section", { class: "card", "aria-labelledby": RESULT_ID }, [
          el("h2", {
            class: "card-title as-named",
            id: RESULT_ID,
            tabindex: "-1",
            text: state.result.heading,
          }),
          ...state.result.lines.map(sentence),
        ]),
      );
    }
    if (unknownApp) {
      root.appendChild(
        el("p", { class: "card", text: "This Home has no GitHub App with that id." }),
      );
    }
    if (!served) {
      root.appendChild(emptyFor({ cause: "unsupported", message: text(body.note) }));
      return;
    }
    for (const card of view.apps) root.appendChild(appCard(card, me, keyWords));
    if (!settings) {
      root.appendChild(
        el("p", {
          class: "muted",
          text: none
            ? "GitHub is not connected yet. An owner of this Home can connect it."
            : OWNER_ONLY,
        }),
      );
    }
    if (!none) root.appendChild(harnessesPart(body, me, names));
    root.appendChild(
      el("section", { class: "card", "aria-labelledby": ACCOUNT_ID }, [
        el("h2", {
          class: "card-title",
          id: ACCOUNT_ID,
          tabindex: "-1",
          text: "Your GitHub account",
        }),
        resultAt(ACCOUNT_ID),
        account,
      ]),
    );
    if (!settings) return;
    const open = none || state.connecting;
    if (!none) {
      root.appendChild(
        button(
          "Connect another account",
          () => {
            state.connecting = !state.connecting;
            return show(last, state.connecting ? "github-step-where" : "github-another");
          },
          { id: "github-another", "aria-expanded": open ? "true" : "false" },
        ),
      );
    }
    if (open) root.appendChild(connectPart(none));
  }

  const ref = asked.back?.ref ?? undefined;
  const first = await read(ref);
  if (gone()) return;
  let focusId;
  let says = null;
  if (asked.back !== null) {
    const result = first.status.ok ? (first.status.body?.flow ?? null) : null;
    const back = backModel(asked.back, result);
    view = { apps: list(first.status.body?.apps).map((app) => appModel(app, null)) };
    focusId = headingFor(back.step, back.connection, view);
    // What Home knows is said in the step it changed; the rest only that you are back.
    if (focusId === CREATE_ID) state.connecting = true;
    state.result = {
      at: back.known ? focusId : RESULT_ID,
      ok: true,
      heading: back.heading,
      lines: back.lines,
    };
    says = [`${back.heading}.`, ...back.lines].join(" ");
    // The address has done its part: a reload, or a copy of it, repeats nothing.
    window.history?.replaceState?.(window.history.state, "", hrefFleet("connections", "github"));
  } else if (asked.app !== null && CON_RE.test(asked.app)) focusId = cardId(asked.app);
  // Focus is there before this resolves, so the shell keeps it and not the page's title.
  await show(first, focusId);
  if (gone()) return;
  if (says !== null) {
    // The shell says the page's title as it arrives; this follows it.
    setTimeout(() => {
      if (!gone()) announce(says);
    }, 0);
  }
}

/** An hour and a minute here, as a machine reads it too. */
function clock(iso) {
  const at = new Date(iso);
  return el("time", {
    datetime: iso,
    text: Number.isNaN(at.getTime())
      ? iso
      : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
  });
}
