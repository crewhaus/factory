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
 *   Until Home has answered, the address stays and Retry asks for the result again.
 * - Every act shows its command, is read as done only from its receipt, and says what Home
 *   could not finish. After it the page reads its state again.
 * - **A drawing changes only the parts that say something else now.** What is typed, chosen
 *   or in focus in the others stays, and focus moves to an act's result only from the
 *   control that was pressed, never from where a person has gone on to.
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
  if (app?.recording === true) return { tone: "warn", word: "Almost ready" };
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
    app?.recording === true
      ? // GitHub made it: starting again would make another one.
        {
          line: "Created on GitHub. Home finishes recording it within fifteen minutes.",
          choices: null,
        }
      : app?.state === "creating" || app?.state === "failed"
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

/** The same while access Home issued still stands: the harness holds no copy it can use. */
const WHY_STANDING = Object.freeze({
  absent: "Its copy of its GitHub access is missing.",
  expired: "Its copy of its GitHub access has expired.",
  unreadable: "Its copy of its GitHub access can't be read.",
});

/**
 * One harness and the repository it reaches, with until when, or why not now. `stands` is
 * until when access Home issued still counts though the harness cannot use it. Pure.
 */
export function boundModel(row, names) {
  const harness = text(row?.harness);
  const why = row?.why === null || row?.why === undefined ? null : text(row.why);
  const until = typeof row?.leaseUntil === "string" ? row.leaseUntil : null;
  const verb = text(row?.verb);
  const renews = verb !== "" && verb === githubTwin("github.leases.refresh", { hrn: harness });
  return {
    harness,
    binding: text(row?.binding),
    listed: names?.has(harness) === true,
    name: names?.get(harness) ?? harness,
    repo: text(row?.repo),
    until: why === null ? until : null,
    stands: why === null ? null : until,
    why:
      why === null
        ? until === null
          ? "How long its GitHub access lasts is not known."
          : null
        : until === null
          ? (WHY[why] ?? "It has no GitHub access now.")
          : (WHY_STANDING[why] ?? "It cannot use its GitHub access now."),
    note: text(row?.note) === "" ? null : row.note,
    /** Whether Home can issue its access again, where the harness is. */
    renews,
    /** The command that ends the access of a harness Home cannot renew it for. */
    ends: verb !== "" && !renews ? verb : null,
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

const CHOICES_KEPT = "hangar.github.choices";

/** The choices kept for the way back, as this form holds them, or `null`. Pure. */
export function choicesFrom(kept) {
  let raw;
  try {
    raw = JSON.parse(text(kept));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object") return null;
  return {
    where: raw.where === "organization" ? "organization" : "personal",
    org: text(raw.org),
    elsewhere: raw.elsewhere === true,
    host: text(raw.host),
    access: raw.access === "propose" ? "propose" : "read",
    issues: raw.issues === true,
  };
}

/** This tab's storage, which outlives the trip to GitHub; a browser may refuse it. */
function kept(use) {
  try {
    return use(window.sessionStorage) ?? null;
  } catch {
    return null;
  }
}
const keepChoices = (choices) =>
  kept((storage) => storage.setItem(CHOICES_KEPT, JSON.stringify(choices)));
/** What was chosen before leaving for GitHub, once. */
function takeChoices() {
  const found = kept((storage) => storage.getItem(CHOICES_KEPT));
  kept((storage) => storage.removeItem(CHOICES_KEPT));
  return choicesFrom(found);
}

/**
 * The person's own GitHub account: linked, and as whom; or what linking it needs. `meRead`
 * says that Home answered who asks; `self` is their id, or undefined on a Home nobody signs in
 * to, where every link is theirs. `links` is their answer of `access.links.list`, `apps` those
 * of `github.status`, or `null` when it could not be read. Pure.
 */
export function accountModel({ meRead, self, links, apps, mayConnect }) {
  if (meRead !== true || links?.ok !== true || !Array.isArray(links.body?.items)) {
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
        // By name: another account of theirs may still be linked.
        ended:
          text(l.login) !== ""
            ? `@${l.login} is no longer linked`
            : "That GitHub account is no longer linked",
      })),
    };
  }
  // Someone who may not read Home's apps may still link: Home says so when there is none.
  if (apps === null || list(apps).some((a) => a?.state === "connected")) return { state: "ready" };
  return mayConnect
    ? { state: "connect-first", line: "Connect GitHub first." }
    : { state: "ask", line: "Ask Home's owner to connect GitHub." };
}

// ---------------------------------------------------------------------------
// Small parts
// ---------------------------------------------------------------------------

/** The ids of the controls at work: one that is drawn again meanwhile is born at work. */
const working = new Set();

/**
 * Run `work` for one press. The button says it is at work with `aria-disabled`, never
 * `disabled`, so focus stays on it, and a second press does nothing.
 */
async function pressed(control, work) {
  if (control.getAttribute("aria-disabled") === "true") return;
  const { id } = control;
  control.setAttribute("aria-disabled", "true");
  if (id !== "") working.add(id);
  try {
    await work();
  } finally {
    working.delete(id);
    control.removeAttribute("aria-disabled");
    if (id !== "") document.getElementById(id)?.removeAttribute("aria-disabled");
  }
}

/** Whether focus is on `control`, or on the one drawn in its place, or nowhere. */
function focusFree(control) {
  const active = document.activeElement;
  return (
    active === null ||
    active === document.body ||
    active === control ||
    (control !== null && text(control?.id) !== "" && active.id === control.id)
  );
}

/** Add or take one id among those that describe a control. */
function describe(control, id, on) {
  const others = text(control.getAttribute("aria-describedby"))
    .split(" ")
    .filter((word) => word !== "" && word !== id);
  const ids = on ? [id, ...others] : others;
  if (ids.length === 0) control.removeAttribute("aria-describedby");
  else control.setAttribute("aria-describedby", ids.join(" "));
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
function linkOut(address, label, attrs = {}) {
  const href = safeHref(address);
  return href === null
    ? el("span", { text: label })
    : el("a", { ...attrs, href, rel: "noopener noreferrer", text: label });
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
function resultBox(result) {
  return el("div", { class: "github-result" }, [
    el("p", null, [el("strong", { text: result.heading })]),
    ...result.lines.map(sentence),
  ]);
}

const button = (label, work, attrs = {}) => {
  const control = el("button", {
    class: "btn",
    type: "button",
    text: label,
    "aria-disabled": working.has(attrs.id) ? "true" : null,
    onClick: () => void pressed(control, work),
    ...attrs,
  });
  return control;
};

/**
 * The line under a button for why it did nothing: shown, tied to the button, and said at
 * once. The next press clears it, so it never stands beside another answer.
 */
function refusalLine(control) {
  const id = `${control.id}-why`;
  const node = el("p", { class: "field-issue", id, hidden: true });
  return {
    node,
    clear: () => {
      node.textContent = "";
      node.hidden = true;
      describe(control, id, false);
    },
    says: (message) => {
      node.textContent = message;
      node.hidden = false;
      describe(control, id, true);
      if (focusFree(control)) control.focus();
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
 * Start one flow and go where it leads: a fresh command for this press. `leaving` runs right
 * before the page is left. Answers what to say when the page stays where it is.
 */
async function goToGithub(operation, opts, leaving) {
  const answer = await createAction(operation, opts).run();
  const path = wasMade(answer) ? pathToGithub(answer) : null;
  if (path !== null) {
    leaving?.();
    window.location.assign(path);
    return null;
  }
  return whyNotMade(answer) ?? "Home did not answer with a page to go to. Try again.";
}

/**
 * A button that goes to GitHub, with its own line for a refusal. `opts` answers what to send,
 * or `null` when a field needs another answer first. `attrs` holds its id.
 */
function githubButton(label, operation, opts, signal, attrs, leaving) {
  const control = button(
    label,
    async () => {
      why.clear();
      const sends = opts();
      if (sends === null) return;
      const refused = await goToGithub(operation, sends, leaving);
      if (signal?.aborted !== true && refused !== null) why.says(refused);
    },
    attrs,
  );
  const why = refusalLine(control);
  return [control, why.node];
}

// ---------------------------------------------------------------------------
// Your GitHub account: here, and in Your account
// ---------------------------------------------------------------------------

const accountOf = ({ me, links, apps }) =>
  accountModel({
    meRead: me?.ok === true,
    self: me?.body?.principal?.id,
    links,
    apps,
    mayConnect: can(me, "home.settings.manage"),
  });

const UNREAD = "Can't reach GitHub's connections right now.";

/**
 * The person's own GitHub account: link it, or who it is linked to, with Unlink. `again`
 * draws whatever holds it afresh, once the button it is given has unlinked, and is told in
 * words which account that was; `here` says it is on the GitHub page. One function for that page and for Your account.
 */
export async function githubAccount({ me, links, apps, signal, again, here = false }) {
  const model = accountOf({ me, links, apps });
  if (model.state === "linked") {
    return el(
      "div",
      { class: "github-account" },
      model.links.map((link) => {
        const unlink = button(
          "Unlink",
          async () => {
            why.clear();
            const answer = await createAction("access.links.revoke", {
              params: { lnk: link.id },
              body: {},
            }).run();
            if (signal?.aborted === true) return;
            if (!wasMade(answer)) return why.says(whyNotMade(answer) ?? "It is still linked.");
            const read = await again(unlink, link.ended);
            const unread = read?.seen === false;
            announce(`${link.ended}.${unread ? ` ${UNREAD}` : ""}`, { assertive: unread });
          },
          { id: `github-unlink-${link.id}`, "aria-describedby": `github-linked-${link.id}` },
        );
        const why = refusalLine(unlink);
        return el("div", null, [
          el("p", { id: `github-linked-${link.id}`, text: link.line }),
          unlink,
          why.node,
          sameAs(githubTwin("access.links.revoke", { lnk: link.id })),
        ]);
      }),
    );
  }
  if (model.state === "ready") {
    return el("div", { class: "github-account" }, [
      el("p", {
        class: "muted",
        text: "Link it so that Home knows which GitHub account is yours.",
      }),
      ...githubButton("Link GitHub", "me.links.github.start", () => ({ body: {} }), signal, {
        id: "github-link",
      }),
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
// Drawing again, and where focus is
// ---------------------------------------------------------------------------

/**
 * Make `nodes` the children of `root`, in order. One that is there already and stays in its
 * order is never taken off the page, so what is typed or in focus in it stays as it is.
 */
function arrange(root, nodes) {
  for (const child of [...root.childNodes]) if (!nodes.includes(child)) root.removeChild(child);
  let at = root.firstChild;
  for (const node of nodes) {
    if (node === at) at = at.nextSibling;
    else root.insertBefore(node, at);
  }
}

/**
 * Where focus is inside `root` before it is drawn again; `null` when it is free to move (it
 * is on the pressed `control`, or nowhere) or is on another part of the console.
 */
function placeOf(root, control) {
  const node = document.activeElement;
  if (focusFree(control) || !root.contains(node)) return null;
  const { selectionStart: start, selectionEnd: end } = node;
  return { node, id: text(node.id), says: node.textContent, start, end };
}

/** Put focus back where it was: on the same control, or on the one drawn in its place. */
function putBack(root, was) {
  if (document.activeElement === was.node) return true;
  const node = was.node.isConnected
    ? was.node
    : was.id !== ""
      ? document.getElementById(was.id)
      : [...root.querySelectorAll(was.node.tagName)].find((n) => n.textContent === was.says);
  if (node === null || node === undefined) return false;
  node.focus();
  if (typeof was.start === "number") node.setSelectionRange?.(was.start, was.end);
  return true;
}

/** Focus the first of `ids` that is on the page. */
function focusFirst(ids) {
  for (const id of ids) {
    const node = document.getElementById(id);
    if (node !== null) return node.focus();
  }
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const cardId = (con) => `github-app-${con}`;
const reposId = (con) => `github-repositories-${con}`;
/** Beside an app's Disconnect button, where a disconnect that was not made is told. */
const endsId = (con) => `github-ends-${con}`;
const ACCOUNT_ID = "github-account";
const CONNECT_ID = "github-connect";
const WHERE_ID = "github-step-where";
const CREATE_ID = "github-step-create";
const HARNESSES_ID = "github-harnesses";
const RESULT_ID = "github-result";
const RETRY_ID = "github-retry";
const NO_APP_ID = "github-no-app";

const NO_APP = "This Home has no GitHub App with that id.";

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

export async function renderGithub(host, ctx = {}) {
  const signal = ctx.signal;
  // Every part is drawn in here, so a name, a command or an address wraps wherever it stands.
  const root = el("div", { class: "github-page" });
  const gone = () => signal?.aborted === true;
  const asked = askedOf(ctx.route?.query);
  /** What the page holds between two drawings: the form's draft, and the last result. */
  const state = {
    choices: { ...EMPTY_CHOICES },
    /** Counts the times the form was given its choices: each time it is drawn afresh. */
    filled: 0,
    connecting: false,
    /** `{at, heading, lines}`: `at` is the id of the heading it is drawn under. */
    result: null,
    /** What the address asked for, until Home has answered it. */
    arriving: asked.back !== null || asked.app !== null,
  };
  root.appendChild(skeleton(4));
  clear(host).appendChild(root);

  const read = async () => {
    const flow = state.arriving ? asked.back?.ref : undefined;
    const [status, me, links, feed] = await Promise.all([
      call("github.status", typeof flow === "string" ? { query: { flow } } : {}),
      call("me.get"),
      call("access.links.list", { query: { limit: "500" } }),
      api.harnesses().catch(() => []),
    ]);
    return { status, me, links, harnesses: normalizeRows(feed) };
  };

  let last;
  let view = { apps: [] };
  /** The parts on the page, by name: what each says, and its node. */
  let drawn = new Map();
  /** The field for each app's key: it holds the file a person chose, so it is drawn once. */
  const keyFields = new Map();
  let connect = null;

  /**
   * Draw what was read. Focus goes to the first of `to` that is on the page, unless the
   * person has moved on from `from`, the control they pressed: then it stays with them. On
   * the page's first drawing nothing was pressed (`from` is `null`): focus is still on what
   * brought them here, a link of the menu perhaps, so it moves to what the address asked for.
   */
  const show = async (found, to = [], from = null) => {
    last = found;
    const parts = await partsOf(found);
    if (gone()) return;
    const was = placeOf(root, from);
    const free = was === null && (from === null || focusFree(from));
    const next = new Map();
    for (const { key, says, make } of parts) {
      const sign = JSON.stringify(says);
      const before = drawn.get(key);
      next.set(key, before?.sign === sign ? before : { sign, node: make() });
    }
    drawn = next;
    connect?.tell(view.apps.length === 0);
    arrange(
      root,
      [...next.values()].map((part) => part.node),
    );
    const moves = was === null ? free : !putBack(root, was);
    if (!moves || to.length === 0) return;
    focusFirst([
      ...to,
      ...(state.result === null ? [] : [placeResult(state.result.at)]),
      RETRY_ID,
      ...view.apps.slice(0, 1).map((app) => cardId(app.connection)),
      CONNECT_ID,
      ACCOUNT_ID,
      RESULT_ID,
    ]);
  };

  let reads = 0;
  /**
   * Read Home's state again and draw it, unless a later read is on its way. Answers whether it
   * could be read, and whether what the address asked for was told.
   */
  const again = async (to, from) => {
    reads += 1;
    const turn = reads;
    const found = await read();
    if (gone()) return { seen: false, told: false };
    const came = turn === reads ? arrive(found) : undefined;
    if (turn === reads) await show(found, came?.to ?? to, from);
    // After the shell has said the page's title, which it does as the page arrives.
    if (came?.says !== undefined) later(came.says);
    return { seen: found.status.ok, told: came?.says !== undefined };
  };
  const later = (words, opts) =>
    setTimeout(() => {
      if (!gone()) announce(words, opts);
    }, 0);

  /** Run one command of the page and say what it came to, under the heading `at`. */
  const act = async (operation, opts, { at, notAt = at, done, not, to, stays }) => {
    const from = document.activeElement;
    const answer = await createAction(operation, opts).run();
    if (gone()) return;
    const made = wasMade(answer);
    const why = made ? undefined : whyNotMade(answer);
    const result = {
      at: made ? at : notAt,
      heading: made ? done : not,
      lines: [
        ...(why === undefined ? [] : [why]),
        ...leftOpen(answer).filter((note) => note !== why),
        ...(text(answer.body?.next) !== "" ? [answer.body.next] : []),
      ],
    };
    state.result = result;
    const { seen } = await again(made ? [to] : [stays, to], from);
    if (gone()) return;
    announce([`${result.heading}.`, ...result.lines, ...(seen ? [] : [UNREAD])].join(" "), {
      assertive: !made || !seen,
    });
  };

  /**
   * What the address asked for, once Home has answered: the result of a way back, in the step
   * it changed, or one app's card. `undefined` while Home has not answered, so a later read
   * asks again. Someone who may not read Home's apps is never told more about their own
   * account than how it stands.
   */
  const arrive = ({ status }) => {
    if (!state.arriving) return undefined;
    const refused = status.status === 403 && asked.back?.step === "account";
    if (!status.ok && !refused) return undefined;
    state.arriving = false;
    view = viewOf(status);
    if (asked.back === null) {
      return view.apps.some((a) => a.connection === asked.app)
        ? { to: [cardId(asked.app)] }
        : { to: [NO_APP_ID], says: NO_APP };
    }
    const result = status.body?.flow ?? null;
    const back = backModel(asked.back, result);
    let at = headingFor(back.step, back.connection, view);
    if (back.step === "create") {
      // GitHub made the app: what was chosen for it is done with. Otherwise it is asked once.
      const chosen = takeChoices();
      const made = back.known && ["app-created", "app-pending"].includes(result.outcome);
      if (chosen !== null && !made) fill(chosen);
      if (at === CREATE_ID) {
        state.connecting = true;
        if (chosen === null) at = WHERE_ID;
      }
    }
    // What Home knows is said in the step it changed; the rest only that you are back.
    state.result = {
      at: back.known ? at : RESULT_ID,
      heading: back.heading,
      lines: back.lines,
    };
    // The address has done its part: a reload, or a copy of it, repeats nothing.
    window.history?.replaceState?.(window.history.state, "", hrefFleet("connections", "github"));
    return { to: [at], says: [`${back.heading}.`, ...back.lines].join(" ") };
  };

  /** Give the form these choices: it is drawn afresh with them. */
  const fill = (choices) => {
    state.choices = { ...choices };
    state.filled += 1;
  };

  /** The headings a result can be told under, on the page as it is drawn now. */
  let spots = new Set();
  const placeResult = (at) => (spots.has(at) ? at : RESULT_ID);
  const resultIn = (id) =>
    state.result !== null && placeResult(state.result.at) === id ? state.result : null;
  const resultAt = (id) => {
    const result = resultIn(id);
    return result === null ? null : resultBox(result);
  };

  // ---- One app -----------------------------------------------------------

  function appCard(card, { settings, checks, keyWords }) {
    const { connection: con, name } = card;
    const described = { "aria-describedby": cardId(con) };
    const pick = (label, id) => [
      ...githubButton(
        label,
        "github.installations.start",
        () => ({ params: { con }, body: {} }),
        signal,
        { class: "btn btn-primary", id, ...described },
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
            settings && card.again.choices !== null
              ? button(
                  "Start again",
                  () => {
                    fill(card.again.choices);
                    state.connecting = true;
                    state.result = null;
                    return show(last, [CREATE_ID], document.activeElement);
                  },
                  { id: `github-again-${con}`, ...described },
                )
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
              i.on === "open"
                ? el("p", null, [
                    linkOut(i.page, i.label, {
                      class: "btn",
                      id: `github-open-${i.connection}`,
                      ...described,
                    }),
                  ])
                : null,
              ...(i.on === "pick" && settings
                ? pick("Continue to GitHub", `github-pick-${i.connection}`)
                : []),
            ]),
          ]),
      checks && card.made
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
                    to: checkId,
                    stays: checkId,
                  },
                ),
              { id: checkId, ...described },
            ),
            sameAs(githubTwin("github.installations.sync", { con })),
          ])
        : null,
      settings && card.made ? disconnectPart(card) : null,
    ]);
  }

  function disconnectPart({ connection: con, name }) {
    const id = `github-disconnect-${con}`;
    return el("div", { class: "github-act", id: endsId(con) }, [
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
                { params: { con }, body: { confirmName: name } },
                {
                  at: RESULT_ID,
                  // Not made, it is told where the person is: beside the button.
                  notAt: endsId(con),
                  done: `${name} is disconnected`,
                  not: `${name} is not disconnected`,
                  to: RESULT_ID,
                  stays: id,
                },
              ),
            // The card may have been drawn again while the dialog was open.
            onClose: () => {
              if (focusFree(null)) document.getElementById(id)?.focus();
            },
          }),
        { class: "btn btn-danger", id, "aria-describedby": cardId(con) },
      ),
      resultAt(endsId(con)),
      sameAs(githubTwin("github.disconnect", { con, appName: name })),
    ]);
  }

  /** The field for an app's key, the same one for as long as it says the same. */
  function keyField(card, settings, keyWords) {
    const sign = JSON.stringify([settings, card.settings, keyWords]);
    const before = keyFields.get(card.connection);
    if (before?.sign === sign) return before.node;
    const node = newKeyField(card, settings, keyWords);
    keyFields.set(card.connection, { sign, node });
    return node;
  }

  /** Home has no key for an app: the file GitHub gives its owner is read here, and sent once. */
  function newKeyField(card, settings, keyWords) {
    const id = `github-key-${card.connection}`;
    const why = el("p", { class: "field-issue", id: `${id}-error`, hidden: true });
    const says = (message) => {
      why.textContent = message;
      why.hidden = false;
      input.setAttribute("aria-invalid", "true");
      describe(input, `${id}-error`, true);
      if (focusFree(send)) input.focus();
      announce(message, { assertive: true });
    };
    const input = el("input", {
      type: "file",
      id,
      accept: ".pem",
      "aria-describedby": `${id}-hint`,
    });
    const send = button(
      "Give Home this key",
      async () => {
        why.hidden = true;
        input.removeAttribute("aria-invalid");
        describe(input, `${id}-error`, false);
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
        const at = cardId(card.connection);
        state.result = { at, heading: "Home has the key", lines: [] };
        const { seen } = await again([at], send);
        if (gone()) return;
        announce(`Home has the key.${seen ? "" : ` ${UNREAD}`}`, { assertive: !seen });
      },
      { id: `${id}-send`, "aria-describedby": cardId(card.connection) },
    );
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

  /**
   * The steps. They are drawn once for the choices they were given, so what is typed or in
   * focus there stays; `tell` changes the few words that depend on the rest of the page.
   */
  function connectPart() {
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
      { class: "btn btn-primary", id: "github-go", "aria-describedby": CREATE_ID },
      // Kept in this tab for the way back, so nothing is asked twice.
      () => keepChoices(choices),
    );
    const title = el("h2", { class: "card-title", id: CONNECT_ID, tabindex: "-1" });
    const first = el("p", { text: "GitHub is not connected yet." });
    /** A place for the page's result under one step, filled again only when it changes. */
    const slot = (id) => {
      const node = el("div");
      let shown = "null";
      return {
        node,
        tell: () => {
          const result = resultIn(id);
          const now = JSON.stringify(result);
          if (now === shown) return;
          shown = now;
          clear(node);
          if (result !== null) node.appendChild(resultBox(result));
        },
      };
    };
    const slots = [slot(WHERE_ID), slot(CREATE_ID)];
    const node = el("section", { class: "card github-connect", "aria-labelledby": CONNECT_ID }, [
      title,
      first,
      el("p", {
        class: "muted",
        text: "Home makes a GitHub App of your own. You choose what it may reach, and its key stays on this computer.",
      }),
      el("ol", { class: "github-steps" }, [
        step("Where are your repositories?", WHERE_ID, [
          slots[0].node,
          el("fieldset", { "aria-labelledby": WHERE_ID }, [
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
          slots[1].node,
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
    const tell = (none) => {
      const says = none ? "Connect GitHub" : "Connect another account";
      if (title.textContent !== says) title.textContent = says;
      first.hidden = !none;
      for (const { tell: telling } of slots) telling();
    };
    return { node, tell };
  }

  // ---- Harnesses -------------------------------------------------------------

  const sameLine = (says, command) =>
    el("p", { class: "muted small same-as" }, [says, el("code", { tabindex: "0", text: command })]);

  function harnessesPart({ rows, note, truncated, refreshes }) {
    return el("section", { class: "card", "aria-labelledby": HARNESSES_ID }, [
      el("h2", { class: "card-title", id: HARNESSES_ID, tabindex: "-1", text: "Harnesses" }),
      resultAt(HARNESSES_ID),
      note !== "" ? el("p", { class: "muted", text: note }) : null,
      rows.length === 0 && note === ""
        ? el("div", null, [
            el("p", { text: "No harness uses these repositories yet." }),
            sameLine("To see your repositories' ids: ", "crewhaus repo list"),
            sameLine(
              "Then, in the harness's folder, with a name it will call the repository by: ",
              "crewhaus repo bind <name> <id>",
            ),
          ])
        : null,
      rows.length === 0
        ? null
        : el(
            "ul",
            { class: "home-list github-harnesses" },
            rows.map((row, i) => {
              // Home's bindings come first. Access that has ended may stand beside its own.
              const id = `github-bound-${row.harness}-${row.binding}`;
              const same = (r) => r.harness === row.harness && r.binding === row.binding;
              return harnessRow(row, refreshes, rows.findIndex(same) === i ? id : `${id}-${i}`);
            }),
          ),
      truncated
        ? el("p", { class: "muted", text: "There are more harnesses than this page shows." })
        : null,
    ]);
  }

  function harnessRow(row, refreshes, id) {
    const refresh = row.why !== null && row.renews && refreshes;
    return el("li", null, [
      el("p", { id, tabindex: "-1" }, [
        row.listed ? el("a", { href: hrefHarness(row.harness), text: row.name }) : row.name,
        `: ${row.repo}. `,
        ...(row.until === null
          ? [row.why ?? ""]
          : [
              "GitHub access until ",
              clock(row.until),
              row.note === null ? "; Home renews it while it runs." : ".",
            ]),
        ...(row.stands === null ? [] : [" What Home issued stands until ", clock(row.stands), "."]),
        row.note === null ? null : ` ${row.note}`,
      ]),
      refresh
        ? button(
            "Refresh now",
            () =>
              act(
                "github.leases.refresh",
                { params: { h: row.harness }, body: {} },
                {
                  at: HARNESSES_ID,
                  done: `${row.name} has GitHub access`,
                  not: `${row.name} did not get GitHub access`,
                  to: id,
                  stays: `${id}-refresh`,
                },
              ),
            { id: `${id}-refresh`, "aria-describedby": id },
          )
        : null,
      refresh ? sameAs(githubTwin("github.leases.refresh", { hrn: row.harness })) : null,
      row.ends === null ? null : sameLine("To end it: ", row.ends),
    ]);
  }

  // ---- The whole page ----------------------------------------------------------

  const viewOf = (status) => ({
    apps: list(status.body?.apps).map((app) => appModel(app, status.body?.store)),
  });

  /**
   * The parts of the page, in order: what each says, and how it is made. A part is made again
   * only when it says something else.
   */
  async function partsOf(found) {
    const { status, me, links, harnesses } = found;
    const body = status.ok ? (status.body ?? {}) : {};
    view = viewOf(status.ok ? status : {});
    const settings = can(me, "home.settings.manage");
    // A Home that serves no GitHub says so, and names nothing that would connect it.
    const served = body.present === true || text(body.verb) !== "";
    const none = view.apps.length === 0;
    const names = new Map(
      harnesses.map((h) => [String(h.id), text(h.specName) === "" ? String(h.id) : h.specName]),
    );
    const keyWords = view.apps.some((a) => a.keyMissing)
      ? await noTwinWords("github.apps.key.replace")
      : "";
    for (const con of keyFields.keys()) {
      if (status.ok && !view.apps.some((a) => a.connection === con && a.keyMissing)) {
        keyFields.delete(con);
      }
    }
    const reach = {
      rows: list(body.bound).map((row) => boundModel(row, names)),
      // With no app, `note` says how to connect one, as this page itself does.
      note: text(none ? body.boundNote : body.note),
      truncated: body.truncated === true,
      refreshes: can(me, "h.connection.manage"),
    };
    const reaches = served && (!none || reach.rows.length > 0 || reach.note !== "");
    const open = served && settings && (none || state.connecting);
    // Someone who may not read Home's apps still has an account of their own.
    const accounts = served || status.status === 403;
    spots = new Set([
      ...view.apps.flatMap((a) => [
        cardId(a.connection),
        ...(a.made ? [reposId(a.connection)] : []),
        ...(a.made && settings ? [endsId(a.connection)] : []),
      ]),
      ...(reaches ? [HARNESSES_ID] : []),
      ...(accounts ? [ACCOUNT_ID] : []),
      ...(open ? [WHERE_ID, CREATE_ID] : []),
    ]);
    const account = accounts ? await accountPart(found) : null;

    const parts = [];
    const part = (key, says, make) => parts.push({ key, says, make });
    const top = resultIn(RESULT_ID);
    if (top !== null) part("result", top, () => topResult(top));
    const unknown =
      status.ok &&
      asked.app !== null &&
      state.result === null &&
      !view.apps.some((a) => a.connection === asked.app);
    if (unknown) {
      part("no-app", null, () =>
        el("p", { class: "card", id: NO_APP_ID, tabindex: "-1", text: NO_APP }),
      );
    }
    if (!status.ok) {
      const refused = status.status === 403;
      const detail = status.error?.message;
      part("unread", [refused, detail], () =>
        emptyFor({
          cause: refused ? "no-access" : "connection-failed",
          subject: "GitHub's connections",
          detail,
          ...(refused ? {} : { onAction: retry, actionId: RETRY_ID }),
        }),
      );
    } else if (!served) {
      part("unsupported", body.note, () =>
        emptyFor({ cause: "unsupported", message: text(body.note) }),
      );
    }
    for (const card of view.apps) {
      const may = { settings, checks: can(me, "home.registry.manage"), keyWords };
      const told = [cardId, reposId, endsId].map((id) => resultIn(id(card.connection)));
      part(`app ${card.connection}`, [card, may, told], () => appCard(card, may));
    }
    if (served && !settings) {
      const says = none
        ? "GitHub is not connected yet. An owner of this Home can connect it."
        : OWNER_ONLY;
      part("owner-only", says, () => el("p", { class: "muted", text: says }));
    }
    if (reaches) {
      part("harnesses", [reach, resultIn(HARNESSES_ID)], () => harnessesPart(reach));
    }
    if (account !== null) part("account", account.says, account.make);
    if (served && settings && !none) part("another", open, () => anotherButton(open));
    if (!open) connect = null;
    else {
      part("connect", state.filled, () => {
        connect = connectPart();
        return connect.node;
      });
    }
    return parts;
  }

  /** The result of an act that has no heading of its own on the page. */
  const topResult = (result) =>
    el("section", { class: "card", "aria-labelledby": RESULT_ID }, [
      el("h2", {
        class: "card-title as-named",
        id: RESULT_ID,
        tabindex: "-1",
        text: result.heading,
      }),
      ...result.lines.map(sentence),
    ]);

  async function accountPart({ status, me, links }) {
    const given = { me, links, apps: status.ok ? list(status.body?.apps) : null };
    const inside = await githubAccount({
      ...given,
      signal,
      again: (from, heading) => {
        state.result = { at: ACCOUNT_ID, heading, lines: [] };
        return again([ACCOUNT_ID], from);
      },
      here: true,
    });
    return {
      says: [accountOf(given), resultIn(ACCOUNT_ID)],
      make: () =>
        el("section", { class: "card", "aria-labelledby": ACCOUNT_ID }, [
          el("h2", {
            class: "card-title",
            id: ACCOUNT_ID,
            tabindex: "-1",
            text: "Your GitHub account",
          }),
          resultAt(ACCOUNT_ID),
          inside,
        ]),
    };
  }

  const anotherButton = (open) =>
    button(
      "Connect another account",
      () => {
        state.connecting = !state.connecting;
        state.result = null;
        const to = state.connecting ? WHERE_ID : "github-another";
        return show(last, [to], document.activeElement);
      },
      { id: "github-another", "aria-expanded": open ? "true" : "false" },
    );

  /** Read again after a read that failed, the result the address asks for included. */
  const retry = () => {
    const control = document.getElementById(RETRY_ID);
    if (control === null) return;
    void pressed(control, async () => {
      const { seen, told } = await again([RETRY_ID], control);
      if (gone() || told) return;
      if (seen) announce("Home has read GitHub's connections.");
      else announce(UNREAD, { assertive: true });
    });
  };

  const first = await again([], null);
  if (!first.seen && last !== undefined && last.status.status !== 403) {
    later(UNREAD, { assertive: true });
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
