/**
 * Access (`#/settings/access`, the owner's), Setup › Access (one harness) and Connections
 * › Hosts, over the versioned API's `access.*` and Home's own reads.
 *
 * - Members: who can sign in to this Home and what they can do, in words. [Remove] first
 *   shows what removing them would settle (queued work cancelled, approvals asked again,
 *   runs still running), then removes them on the server in one receipted request: every
 *   grant, token, link and invite, and every way they are signed in. It is offered only
 *   when every list was read whole; otherwise the page shows the command that removes
 *   them. What it says afterwards is worded from that one receipt: "signed out everywhere"
 *   only when the receipt shows it.
 * - Invite someone: a role (each with one line of what it allows), where, and how long the
 *   link works. The link arrives sealed to this tab and is opened here, in a secure
 *   context only; outside one, the page says where to open Home instead.
 * - Apps and scripts: service tokens, listed by their prefix and last use; a new token is
 *   shown once. [Revoke] first shows what it settles, as [Remove] does.
 * - Setup › Access: someone who manages access can remove a grant for that harness alone,
 *   after the same question.
 *
 * Every action shows its command-line twin. The models are pure and exported for tests;
 * the pages build DOM with `el` only.
 */

import { clear, copyBtn, el, skeleton } from "../dom.js";
import { canSeal, makeSeal } from "../sealed.js";
import { shellQuote } from "../supervision.js";
import { emptyFor } from "../ui/empty.js";
import { call, createAction, wasMade, whyNotMade } from "../v1.js";

/** A value as one argument of a command a person may paste: bare when plainly safe, else quoted. Pure. */
export function shellArg(value) {
  const text = String(value);
  return /^[A-Za-z0-9_.:@/-]+$/.test(text) ? text : shellQuote(text);
}

/** Whether a list's row still counts: not revoked, not ended, not expired. Pure. */
export function isLive(row) {
  if (row === null || typeof row !== "object") return false;
  if (row.live === false) return false;
  if (row.state === "revoked" || row.state === "ended") return false;
  return row.revokedAt === undefined;
}

/** Whether a list was read whole: it answered, and nothing was left out. Pure. */
export function readWhole(answer) {
  return (
    answer?.ok === true &&
    Array.isArray(answer.body?.items) &&
    answer.body.truncated === undefined &&
    answer.body.next === undefined
  );
}

/** Why the page cannot remove a member itself, or `null` when it can. Pure. */
export function removalBlocked(answers) {
  const lists = Object.values(answers ?? {});
  if (lists.some((answer) => answer?.ok !== true)) {
    return "Some of this Home's access lists couldn't be read, so this page can't remove anyone.";
  }
  if (lists.some((answer) => !readWhole(answer))) {
    return "This Home holds more access records than this page reads, so this page can't remove anyone.";
  }
  return null;
}

/** The command that removes a member, by their id. Pure. */
export function memberTwin(row) {
  return `crewhaus access revoke --member ${shellArg(row.id)}`;
}

/** The roles, each with one line of what it allows. */
export const ROLE_LINES = Object.freeze([
  Object.freeze({
    id: "viewer",
    label: "Viewer",
    line: "Can see harnesses, results and decisions.",
  }),
  Object.freeze({
    id: "operator",
    label: "Operator",
    line: "Can run work, pause, and decide routine approvals.",
  }),
  Object.freeze({
    id: "maintainer",
    label: "Maintainer",
    line: "Can also change setup, quality and deployments.",
  }),
  Object.freeze({
    id: "owner",
    label: "Owner",
    line: "Can do everything, including access and security.",
  }),
]);

/** How long an invite link works, and its default. */
export const INVITE_EXPIRIES = Object.freeze([
  Object.freeze({ id: "24h", label: "24 hours", ms: 24 * 3_600_000 }),
  Object.freeze({ id: "3d", label: "3 days", ms: 3 * 86_400_000 }),
  Object.freeze({ id: "7d", label: "7 days", ms: 7 * 86_400_000 }),
]);

const ROLE_WORD = Object.freeze({
  viewer: "Viewer",
  operator: "Operator",
  maintainer: "Maintainer",
  owner: "Owner",
});

/** What a set of grants lets someone do, in words: "Owner of Home", "Operator on 2 harnesses". Pure. */
export function accessWords(grants, homeOwner = false) {
  if (homeOwner) return "Owner of Home";
  const live = (Array.isArray(grants) ? grants : []).filter((g) => g && g.revokedAt === undefined);
  if (live.length === 0) return "No access";
  const parts = [];
  for (const role of ["owner", "maintainer", "operator", "viewer"]) {
    const of = live.filter((g) => g.role === role);
    if (of.length === 0) continue;
    if (of.some((g) => g.scope === "home")) {
      parts.push(`${ROLE_WORD[role]} of Home`);
      continue;
    }
    const harnesses = of.filter((g) => String(g.scope).startsWith("harness:")).length;
    const groups = of.filter((g) => String(g.scope).startsWith("group:")).length;
    const where = [
      harnesses > 0 ? `${harnesses} harness${harnesses === 1 ? "" : "es"}` : null,
      groups > 0 ? `${groups} group${groups === 1 ? "" : "s"}` : null,
    ].filter((p) => p !== null);
    parts.push(`${ROLE_WORD[role]} on ${where.join(" and ")}`);
  }
  return parts.join(", ");
}

/**
 * The Members table's rows from the five lists: `{id, name, access, links, kind,
 * grants, devices, tokens, linkIds}`, each counting only live rows. A grants list that
 * was not read says so in the Access column, never "No access". Pure.
 */
export function membersModel({ members, grants, links, devices, tokens, owner } = {}) {
  const items = (list) => (Array.isArray(list?.items) ? list.items : []);
  const grantsRead = Array.isArray(grants?.items);
  return items(members).map((m) => {
    const mine = (list) => items(list).filter((row) => row?.principal === m.id && isLive(row));
    const held = mine(grants);
    return {
      id: m.id,
      name: typeof m.displayName === "string" && m.displayName !== "" ? m.displayName : m.id,
      kind: m.kind === "service" ? "service" : "member",
      access:
        m.id === owner
          ? accessWords(held, true)
          : grantsRead
            ? accessWords(held, false)
            : "Access couldn't be read",
      links: mine(links).length,
      grants: held.map((g) => g.id),
      devices: mine(devices).map((d) => d.id),
      tokens: mine(tokens).map((t) => t.id),
      linkIds: mine(links).map((l) => l.id),
    };
  });
}

/** The CLI twin of an invite. Every value is one argument, quoted when it must be. Pure. */
export function inviteTwin(role, where, target) {
  // Each form is spelled whole, so every command the console shows is one a terminal runs.
  const r = shellArg(role);
  if (where === "harness") {
    return `crewhaus access invite --role ${r} --harness ${target ? shellArg(target) : "<h>"}`;
  }
  if (where === "group") {
    return `crewhaus access invite --role ${r} --group ${target ? shellArg(target) : "<g>"}`;
  }
  return `crewhaus access invite --role ${r} --home`;
}

/** The scope a grant or invite is for. Pure. */
export function scopeOf(where, target) {
  if (where === "harness" && target) return `harness:${target}`;
  if (where === "group" && target) return `group:${target}`;
  return "home";
}

/** The sentence beside a new invite link. Pure. */
export function inviteResultWords(expiresAt) {
  const at = Date.parse(String(expiresAt ?? ""));
  const until = Number.isFinite(at)
    ? new Date(at).toLocaleString("en-GB", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "it expires";
  return `Send this link to them. It works once, until ${until}.`;
}

const NOT_SECURE = "Open Home on its own computer or over HTTPS to manage access.";

const twinLine = (command) =>
  el("div", { class: "twin" }, [
    el("span", { class: "twin-label", text: "CLI twin" }),
    el("code", { class: "twin-cmd", tabindex: "0", text: command }),
    copyBtn(command, "copy"),
  ]);

function section(title, children) {
  const id = `access-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return el("section", { class: "card access-card", "aria-labelledby": id }, [
    el("h2", { class: "card-title", id, tabindex: "-1", text: title }),
    ...children,
  ]);
}

/** The five lists the Members table and [Remove] read, each up to one page. */
async function readAccessLists() {
  const [members, grants, links, devices, tokens] = await Promise.all([
    call("access.members.list", { query: { limit: "500" } }),
    call("access.grants.list", { query: { limit: "500" } }),
    call("access.links.list", { query: { limit: "500" } }),
    call("access.devices.list", { query: { limit: "500" } }),
    call("access.tokens.list", { query: { limit: "500" } }),
  ]);
  return { members, grants, links, devices, tokens };
}

/** The Members table's rows from the five answers. Pure. */
function rowsOf(answers, owner) {
  return membersModel({
    members: answers.members.body,
    grants: answers.grants.body,
    links: answers.links.body,
    devices: answers.devices.body,
    tokens: answers.tokens.body,
    owner,
  });
}

/** The owner's Access page. */
export async function renderAccess(root, ctx = {}) {
  clear(root).appendChild(skeleton(4));
  const me = await call("me.get");
  if (ctx.signal?.aborted) return;
  clear(root);
  if (!me.ok || me.body?.can?.["home.access.manage"] !== true) {
    root.appendChild(
      emptyFor({
        cause: "no-access",
        detail: "Only an owner of this Home manages who can sign in.",
      }),
    );
    return;
  }
  if (!canSeal()) {
    root.appendChild(el("p", { class: "notice", text: NOT_SECURE }));
    return;
  }
  const self = me.body?.principal?.id;
  const first = await readAccessLists();
  if (ctx.signal?.aborted) return;
  // The status stays while the lists are drawn again, so each receipt stays shown and is
  // announced; the invite form is never redrawn, so a draft there survives.
  const status = el("p", { class: "access-status", role: "status", "aria-live": "polite" });
  const membersPart = el("div");
  const tokensPart = el("div");
  const draw = (answers) => {
    const rows = rowsOf(answers, self);
    const redraw = async (focusId = "access-members") => {
      const again = await readAccessLists();
      if (ctx.signal?.aborted) return again;
      draw(again);
      document.getElementById(focusId)?.focus();
      return again;
    };
    membersPart.replaceChildren(
      membersSection(rows, self, status, removalBlocked(answers), redraw),
    );
    tokensPart.replaceChildren(
      tokensSection(answers.tokens.body, rows, status, () => redraw("access-apps-and-scripts")),
    );
  };
  draw(first);
  root.appendChild(membersPart);
  root.appendChild(status);
  root.appendChild(inviteSection(ctx.route?.query?.harness ?? ""));
  root.appendChild(tokensPart);
}

function membersSection(rows, self, status, blocked, redraw) {
  const table = el("table", { class: "table" }, [
    el("caption", { class: "sr-only", text: "Members of this Home" }),
    el("thead", null, [
      el("tr", null, [
        el("th", { scope: "col", text: "Name" }),
        el("th", { scope: "col", text: "Access" }),
        el("th", { scope: "col", text: "Linked accounts" }),
        el("th", { scope: "col", text: "Actions" }),
      ]),
    ]),
    el(
      "tbody",
      null,
      rows
        .filter((row) => row.kind === "member")
        .map((row) =>
          el("tr", null, [
            el("th", { scope: "row", text: row.name }),
            el("td", { text: row.access }),
            el("td", { text: String(row.links) }),
            el("td", null, [
              row.id === self
                ? el("span", { class: "muted", text: "You" })
                : removeControl(row, status, blocked, redraw),
            ]),
          ]),
        ),
    ),
  ]);
  return section("Members", [
    el("p", { class: "muted", text: "People who can sign in to this Home, and what they can do." }),
    el("div", { class: "table-scroll", role: "region", "aria-label": "Members", tabindex: "0" }, [
      table,
    ]),
    blocked !== null ? el("p", { class: "muted", text: blocked }) : null,
    twinLine("crewhaus access members"),
  ]);
}

/** How many standing rules a preview names. Pure. */
const ruleCount = (preview) =>
  Array.isArray(preview?.standingRules) ? preview.standingRules.length : 0;

/**
 * What removing someone would settle, in words, from the preview's answer. `rules: false`
 * leaves out the standing rules, for a page that links to them itself. Pure.
 */
export function previewLines(preview, { rules: withRules = true } = {}) {
  if (preview === null || typeof preview !== "object") return [];
  const count = (n) => (Number.isFinite(n) ? n : 0);
  const lines = [];
  const queued = count(preview.queuedRuns);
  const commands = count(preview.acceptedCommands);
  const grants = count(preview.unusedGrants);
  const running = Array.isArray(preview.runningRuns) ? preview.runningRuns.length : 0;
  const rules = withRules ? ruleCount(preview) : 0;
  const unknown = Array.isArray(preview.unknown) ? preview.unknown.length : 0;
  if (queued > 0) lines.push(`${queued} queued ${queued === 1 ? "run is" : "runs are"} cancelled.`);
  if (commands > 0) {
    lines.push(`${commands} waiting ${commands === 1 ? "command is" : "commands are"} refused.`);
  }
  if (grants > 0) {
    lines.push(`${grants} ${grants === 1 ? "approval is" : "approvals are"} asked again.`);
  }
  if (running > 0) {
    lines.push(`${running} ${running === 1 ? "run is" : "runs are"} still running.`);
  }
  if (rules > 0) {
    lines.push(
      `${rules} standing ${rules === 1 ? "rule they made stays" : "rules they made stay"}, for you to review.`,
    );
  }
  if (unknown > 0) {
    lines.push(`${unknown} ${unknown === 1 ? "harness" : "harnesses"} couldn't be checked.`);
  }
  return lines;
}

/** The most runs, and the most harnesses, a removal names. */
const NAMED = 3;

/** A run a removal was asked to stop and did not: their access is gone all the same. */
const notStopped = (effect) => effect?.kind === "run" && effect?.note === "not-stopped";

/** At most a few of these, joined, and how many more there are. */
function someOf(items, separator) {
  const more = items.length - NAMED;
  return `${items.slice(0, NAMED).join(separator)}${more > 0 ? `${separator}and ${more} more` : ""}`;
}

/**
 * How many runs could not be stopped: for each that something else holds, the command that
 * asks Home to stop it; the ones Home has just asked for are named without it. Pure.
 */
function notStoppedSentence(effects) {
  const left = effects.filter(notStopped).map((effect) => {
    const [harness, , run] = String(effect.ref ?? "").split("/");
    return {
      run: run ?? "<run>",
      harness: harness || "<harness>",
      asked: effect.observed === "failed",
    };
  });
  if (left.length === 0) return null;
  const parts = [
    `${left.length} running ${left.length === 1 ? "run" : "runs"} couldn't be stopped.`,
  ];
  const asked = left.filter((each) => each.asked);
  const others = left.filter((each) => !each.asked);
  if (asked.length > 0) {
    const names = asked.map(({ run, harness }) => `${run} on ${harness}`);
    parts.push(`Home asked, and still running: ${someOf(names, ", ")}.`);
  }
  if (others.length > 0) {
    const commands = others.map(
      ({ run, harness }) => `crewhaus runs cancel ${run} --harness ${harness} --server <home>`,
    );
    parts.push(
      `To ask Home to stop ${others.length === 1 ? "it" : "them"}, in a terminal: ${someOf(commands, "; ")}`,
    );
  }
  return parts.join(" ");
}

/** What Home could not look at or settle yet, in words, from a removal's effects. Pure. */
function unsettledSentences(effects) {
  const open = effects.filter(
    (e) => (e?.status === "failed" || e?.status === "unknown") && !notStopped(e),
  );
  const away = open.filter((e) => e.kind === "harness" && e.note === "folder-away");
  const unread = open.filter((e) => e.kind === "harness" && e.note === "running-runs");
  const approvals = open.filter((e) => e.kind === "decision").length;
  const said = [];
  // Home comes back to every harness, run and command it could not settle, by itself.
  const settling = open.some(
    (e) => !away.includes(e) && ["harness", "run", "command"].includes(e.kind),
  );
  if (settling) said.push("Home is still settling what they left.");
  if (unread.length > 0) {
    const names = unread.filter((e) => typeof e.ref === "string").map((e) => e.ref);
    said.push(
      `Couldn't check which of their runs are still running${names.length > 0 ? ` on ${someOf(names, ", ")}` : ""}.`,
    );
  }
  if (away.length > 0) {
    said.push(
      `Couldn't look at ${away.length === 1 ? "a harness whose folder is" : `${away.length} harnesses whose folders are`} not there: ${someOf(
        away.map((e) => String(e.ref ?? "")),
        ", ",
      )}.`,
    );
  }
  if (approvals > 0) {
    said.push(
      `${approvals} ${approvals === 1 ? "approval" : "approvals"} they gave couldn't be asked again.`,
    );
  }
  return said;
}

/**
 * What [Remove] says when it is done, worded from the remove answer's one receipt alone.
 * A receipt that succeeded means they are gone: "signed out everywhere" when it shows no
 * sign-in that could not be ended, then what was settled, what Home still settles by itself,
 * and what it could not stop or look at. The command that removes them is given only for a
 * removal that did not go through. Pure.
 */
export function removalSummary(row, answer) {
  const twin = memberTwin(row);
  if (answer?.ok !== true) {
    const why = typeof answer?.error?.message === "string" ? answer.error.message : "Not done.";
    return `${row.name} was not removed. ${why} In a terminal: ${twin}`;
  }
  const receipt = answer.body?.receipt;
  const effects = Array.isArray(receipt?.effects) ? receipt.effects : [];
  if (receipt?.state !== "succeeded") {
    return `Couldn't confirm that ${row.name} holds nothing more. In a terminal: ${twin}`;
  }
  const signInsLeft = effects.some(
    (e) => e?.kind === "access" && (e.status === "failed" || e.status === "unknown"),
  );
  const settled = answer.body?.settled ?? {};
  const after = [];
  if (settled.queuedRuns > 0) {
    after.push(
      `${settled.queuedRuns} queued ${settled.queuedRuns === 1 ? "run" : "runs"} cancelled.`,
    );
  }
  // The count holds both the runs left as they are and those that could not be stopped.
  const running = (settled.runningRuns ?? 0) - effects.filter(notStopped).length;
  if (running > 0) after.push(`${running} ${running === 1 ? "run is" : "runs are"} still running.`);
  after.push(...unsettledSentences(effects));
  // Last: it may end in a command.
  const left = notStoppedSentence(effects);
  if (left !== null) after.push(left);
  const gone = signInsLeft
    ? `${row.name} has no access now. Their sign-ins couldn't be recorded as ended; they are refused all the same.`
    : `${row.name} is signed out everywhere and has no access now.`;
  return [gone, ...after].join(" ");
}

/**
 * A control that asks in place before it does anything. A click reads what confirming would
 * settle (`access.revocations.preview`, which changes nothing) and shows the question; only
 * the confirming button calls `run(stopRunning)`, and [Cancel] puts the control back and
 * focuses it. `run` answers why it was not done, which is shown beside the question, or
 * nothing. `target` tells the controls of one page apart.
 *
 * The question names the group, and what confirming settles describes the confirming button,
 * which takes focus: someone who hears the page hears both before a second press. No button
 * is `disabled` while it waits, so focus stays where it is.
 */
function confirmInPlace({
  label,
  name,
  tone,
  target,
  question,
  linesOf,
  notes,
  stopText,
  confirm,
  twin,
  run,
}) {
  const holder = el("div", { class: "remove-control" });
  const questionId = `confirm-${target}`;
  const aboutId = `confirm-about-${target}`;
  const waits = (button, on) => button.setAttribute("aria-disabled", String(on));
  const waiting = (button) => button.getAttribute("aria-disabled") === "true";
  const back = () => {
    holder.removeAttribute("role");
    holder.removeAttribute("aria-labelledby");
    holder.replaceChildren(ask);
    ask.focus();
  };
  const ask = el("button", {
    class: `btn ${tone}`,
    type: "button",
    text: label,
    "aria-label": name,
    onClick: async () => {
      // One press, one question: a second while it loads would clear what was ticked in it.
      if (waiting(ask)) return;
      waits(ask, true);
      const preview = await call("access.revocations.preview", { body: { target } });
      waits(ask, false);
      const stopId = `stop-running-${target}`;
      const stop = el("input", { type: "checkbox", id: stopId });
      const said = el("p", { class: "muted", role: "status", "aria-live": "polite" });
      const cancel = el("button", {
        class: "btn btn-ghost",
        type: "button",
        text: "Cancel",
        onClick: () => {
          if (!waiting(cancel)) back();
        },
      });
      const yes = el("button", {
        class: "btn btn-danger",
        type: "button",
        text: confirm,
        "aria-describedby": aboutId,
        onClick: async () => {
          if (waiting(yes)) return;
          waits(yes, true);
          waits(cancel, true);
          const why = await run(stop.checked === true);
          if (why === undefined) return;
          said.textContent = why;
          waits(yes, false);
          waits(cancel, false);
          yes.focus();
        },
      });
      holder.setAttribute("role", "group");
      holder.setAttribute("aria-labelledby", questionId);
      holder.replaceChildren(
        el("p", { id: questionId, text: question }),
        el("div", { id: aboutId }, [
          ...(preview.ok
            ? linesOf(preview.body).map((line) => el("p", { class: "muted" }, line))
            : [el("p", { class: "muted", text: "What else this settles couldn't be read." })]),
          ...notes.map((note) => el("p", { class: "muted", text: note })),
          el("p", { class: "sr-only", text: `There is a checkbox before this: ${stopText}.` }),
        ]),
        el("label", { class: "check", for: stopId }, [stop, ` ${stopText}`]),
        yes,
        cancel,
        el("code", { class: "twin-cmd mono", tabindex: "0", text: twin }),
        said,
      );
      yes.focus();
    },
  });
  holder.appendChild(ask);
  return holder;
}

/**
 * [Remove], then its confirmation in place: what removing them would settle, the choice to
 * stop their running runs too, and Remove or Cancel. When the lists were not read whole,
 * the command that removes them instead, and why.
 */
function removeControl(row, status, blocked, redraw) {
  if (blocked !== null) {
    return el("div", { class: "remove-control" }, [
      el("code", { class: "twin-cmd mono", tabindex: "0", text: memberTwin(row) }),
    ]);
  }
  return confirmInPlace({
    label: "Remove",
    name: `Remove ${row.name}`,
    tone: "btn-danger",
    target: row.id,
    question: `Remove ${row.name}? They're signed out everywhere and lose access now.`,
    linesOf: previewLines,
    notes: [],
    stopText: "Also stop their running runs",
    confirm: `Remove ${row.name}`,
    twin: memberTwin(row),
    run: (stopRunning) => removeMember(row, stopRunning, status, redraw),
  });
}

/** One request removes them on the server; the status is worded from its receipt. */
async function removeMember(row, stopRunning, status, redraw) {
  const answer = await createAction("access.members.remove", {
    params: { prn: row.id },
    body: stopRunning ? { stopRunning: true } : {},
  }).run();
  status.textContent = removalSummary(row, answer);
  await redraw();
}

function inviteSection(harness) {
  const role = el(
    "select",
    { class: "input", id: "invite-role" },
    ROLE_LINES.map((r) =>
      el("option", { value: r.id, selected: r.id === "operator", text: r.label }),
    ),
  );
  const where = el("select", { class: "input", id: "invite-where" }, [
    el("option", { value: "home", text: "All harnesses" }),
    el("option", { value: "group", text: "A group" }),
    el("option", { value: "harness", selected: harness !== "", text: "One harness" }),
  ]);
  const target = el("input", {
    class: "input",
    id: "invite-target",
    type: "text",
    value: harness,
    autocomplete: "off",
  });
  const expires = el(
    "select",
    { class: "input", id: "invite-expires" },
    INVITE_EXPIRIES.map((e) => el("option", { value: e.id, text: e.label })),
  );
  const result = el("div", { class: "invite-result", role: "status", "aria-live": "polite" });
  const twin = el("div");
  const drawTwin = () =>
    twin.replaceChildren(twinLine(inviteTwin(role.value, where.value, target.value.trim())));
  for (const field of [role, where, target]) field.addEventListener("change", drawTwin);
  drawTwin();
  const send = el("button", {
    class: "btn btn-primary",
    type: "button",
    text: "Create invite link",
    onClick: async () => {
      const span = INVITE_EXPIRIES.find((e) => e.id === expires.value) ?? INVITE_EXPIRIES[0];
      const seal = await makeSeal();
      const answer = await createAction("access.invites.create", {
        body: {
          role: role.value,
          scope: scopeOf(where.value, target.value.trim()),
          expiresAt: new Date(Date.now() + span.ms).toISOString(),
          seal: seal.seal,
        },
      }).run();
      if (!answer.ok) {
        result.replaceChildren(
          el("p", { text: answer.error?.message ?? "The invite was not made." }),
        );
        return;
      }
      const code = await seal.open(answer.body.issued, "access.invites.create");
      const link = `${window.location.origin}/invite#c=${encodeURIComponent(code)}`;
      result.replaceChildren(
        el("p", { text: inviteResultWords(answer.body?.invite?.expiresAt) }),
        el("code", { class: "mono", tabindex: "0", text: link }),
        copyBtn(link, "Copy link"),
      );
    },
  });
  // What each role allows, one line each, beside the choice rather than inside it.
  const roleLines = el(
    "ul",
    { class: "muted role-lines", id: "invite-role-lines" },
    ROLE_LINES.map((r) => el("li", { text: `${r.label}: ${r.line}` })),
  );
  role.setAttribute("aria-describedby", "invite-role-lines");
  return section("Invite someone", [
    el("label", { for: "invite-role", text: "Role" }),
    role,
    roleLines,
    el("label", { for: "invite-where", text: "Where" }),
    where,
    el("label", { for: "invite-target", text: "Group or harness (when not all)" }),
    target,
    el("label", { for: "invite-expires", text: "Expires" }),
    expires,
    send,
    result,
    twin,
  ]);
}

/**
 * [Revoke] on a service's token: what it settles first, then Revoke or Cancel. The list is
 * read again only once the token is revoked.
 */
function revokeControl(token, services, status, reload) {
  const service = services.find((row) => row.id === token.principal);
  const name = service?.name ?? String(token.prefixHint ?? token.id);
  return confirmInPlace({
    label: "Revoke",
    name: `Revoke ${name} (${String(token.prefixHint ?? token.id)})`,
    tone: "btn-ghost",
    target: token.id,
    question: `Revoke ${name}?`,
    linesOf: previewLines,
    notes: ["Apps using it stop working at once."],
    stopText: "Also stop its running runs",
    confirm: `Revoke ${name}`,
    twin: `crewhaus access revoke ${shellArg(token.id)}`,
    run: async (stopRunning) => {
      const answer = await createAction("access.tokens.revoke", {
        params: { crd: token.id },
        body: stopRunning ? { stopRunning: true } : {},
      }).run();
      if (!wasMade(answer)) return `It was not revoked. ${whyNotMade(answer) ?? ""}`.trim();
      status.textContent = `${name}: the token is revoked.`;
      await reload();
      return undefined;
    },
  });
}

function tokensSection(list, rows, status, reload) {
  const items = Array.isArray(list?.items) ? list.items : [];
  const services = rows.filter((row) => row.kind === "service");
  const shown = el("div", { class: "token-result", role: "status", "aria-live": "polite" });
  const pick = el(
    "select",
    { class: "input", id: "token-service" },
    services.map((s) => el("option", { value: s.id, text: s.name })),
  );
  return section("Apps and scripts", [
    items.length === 0
      ? el("p", { class: "muted", text: "No tokens yet." })
      : el(
          "ul",
          { class: "home-list" },
          items.map((t) =>
            el("li", null, [
              el("span", { class: "mono", text: String(t.prefixHint ?? t.id) }),
              el("span", {
                class: "muted",
                text: t.lastUsedAt ? ` last used ${t.lastUsedAt}` : " not used yet",
              }),
              revokeControl(t, services, status, reload),
            ]),
          ),
        ),
    services.length === 0
      ? el("p", {
          class: "muted",
          text: "Add a service with `crewhaus access mint --service <name>` to give it a token.",
        })
      : el("div", null, [
          el("label", { for: "token-service", text: "Service" }),
          pick,
          el("button", {
            class: "btn",
            type: "button",
            text: "New token",
            onClick: async () => {
              const seal = await makeSeal();
              const answer = await createAction("access.tokens.mint", {
                body: { principal: pick.value, seal: seal.seal },
              }).run();
              if (!answer.ok) {
                shown.replaceChildren(
                  el("p", { text: answer.error?.message ?? "No token was made." }),
                );
                return;
              }
              const secret = await seal.open(answer.body.issued, "access.tokens.mint");
              shown.replaceChildren(
                el("p", { text: "Copy this token now. You won't see it again." }),
                el("code", { class: "mono", tabindex: "0", text: secret }),
                copyBtn(secret, "Copy token"),
              );
            },
          }),
        ]),
    shown,
    twinLine("crewhaus access tokens"),
  ]);
}

/** A preview's lines on Setup › Access: the standing rules link to where they are reviewed. */
function grantPreviewLines(preview, harness) {
  const rules = ruleCount(preview);
  const lines = previewLines(preview, { rules: false });
  if (rules > 0) {
    lines.push([
      `${rules} standing ${rules === 1 ? "rule they made stays" : "rules they made stay"}. Review them in `,
      el("a", {
        href: `#/h/${encodeURIComponent(harness)}/setup/authority`,
        text: "Setup › Authority",
      }),
      ".",
    ]);
  }
  return lines;
}

/** A role as it is said inside a sentence. */
const roleIn = (role) => (ROLE_WORD[role] ?? String(role)).toLowerCase();

const GRANTED = Object.freeze({
  home: "on all harnesses",
  group: "through a group",
  harness: "on this harness",
});

/** What someone still holds here once one of their grants is gone, or nothing. Pure. */
export function stillHolds(member, others) {
  if (others.length === 0) return [];
  const held = others.map((g) => `${roleIn(g.role)} (${GRANTED[g.scope] ?? "elsewhere"})`);
  return [`${member} can still use it as: ${held.join(", ")}.`];
}

/**
 * [Remove] on a grant for this harness alone, after the same question as everywhere else. It
 * removes that grant and says so by its role; `others` are what they hold here beside it.
 */
function removeGrantControl({ member, grant, others, harness, harnessName, done }) {
  const role = roleIn(grant.role);
  return confirmInPlace({
    label: others.some((g) => typeof g.id === "string") ? `Remove ${role} access` : "Remove",
    name: `Remove ${member}'s ${role} access`,
    tone: "btn-ghost",
    target: grant.id,
    question: `Remove ${member}'s ${role} access to ${harnessName}?`,
    linesOf: (preview) => grantPreviewLines(preview, harness),
    notes: stillHolds(member, others),
    stopText: "Also stop their running runs",
    confirm: `Remove ${member}'s ${role} access`,
    twin: `crewhaus access revoke ${shellArg(grant.id)}`,
    run: async (stopRunning) => {
      const answer = await createAction("access.grants.revoke", {
        params: { grt: grant.id },
        body: stopRunning ? { stopRunning: true } : {},
      }).run();
      if (!wasMade(answer)) return `It was not removed. ${whyNotMade(answer) ?? ""}`.trim();
      await done(`${member}'s ${role} access to ${harnessName} is removed.`);
      return undefined;
    },
  });
}

/** Setup › Access: who can work on this harness, from `home.harnessAccess`. */
export async function renderHarnessAccess(root, ctx = {}) {
  await drawHarnessAccess(root, ctx);
}

/** `said`: what was just done here, shown and focused once the page is read again. */
async function drawHarnessAccess(root, ctx, said) {
  clear(root).appendChild(skeleton(3));
  const [answer, me] = await Promise.all([
    call("home.harnessAccess", { params: { h: ctx.id } }),
    call("me.get"),
  ]);
  if (ctx.signal?.aborted) return;
  clear(root);
  if (!answer.ok) {
    root.appendChild(
      emptyFor({
        cause: answer.status === 403 ? "no-access" : "connection-failed",
        subject: "who can work on this harness",
        detail: answer.error?.message,
      }),
    );
    return;
  }
  const name = String(ctx.detail?.inventory?.specName ?? ctx.detail?.entry?.specName ?? ctx.id);
  const members = Array.isArray(answer.body?.members) ? answer.body.members : [];
  const manages = me.ok && me.body?.can?.["home.access.manage"] === true;
  const done = (words) => drawHarnessAccess(root, ctx, words);
  if (said !== undefined) {
    const note = el("p", { class: "access-status", role: "status", tabindex: "-1", text: said });
    root.appendChild(note);
    note.focus();
  }
  root.appendChild(
    section(`Who can work on ${name}`, [
      el(
        "ul",
        { class: "home-list" },
        members.map((m) =>
          el("li", null, [
            el("span", { text: String(m.name ?? m.principal) }),
            el("span", {
              class: "muted",
              text: ` ${(Array.isArray(m.grants) ? m.grants : [])
                .map(
                  (g) =>
                    `${ROLE_WORD[g.role] ?? g.role} (${g.scope === "home" ? "all harnesses" : g.scope === "group" ? "a group" : "this harness"})`,
                )
                .join(", ")}`,
            }),
            ...(manages && Array.isArray(m.grants) ? m.grants : [])
              .filter((g) => typeof g.id === "string")
              .map((grant) =>
                removeGrantControl({
                  member: String(m.name ?? m.principal),
                  grant,
                  others: m.grants.filter((other) => other !== grant),
                  harness: String(ctx.id),
                  harnessName: name,
                  done,
                }),
              ),
          ]),
        ),
      ),
      manages
        ? el("a", {
            class: "btn",
            href: `#/settings/access?harness=${encodeURIComponent(ctx.id)}`,
            text: "Invite to this harness",
          })
        : null,
      el("p", {
        class: "muted",
        text: "Everyone with access to this Home: crewhaus access members",
      }),
    ]),
  );
}

/** Connections › Hosts: this Home's host, how it is reached, its version and its service. Pure words. */
export function hostLines(status, platform = "") {
  const host = status?.host ?? {};
  const reached = {
    loopback: "on this computer",
    lan: "over the local network",
    proxy: "through a proxy",
  };
  // Home names its computer only to some people; without a name, the line says how this
  // browser reached it, and never guesses which computer that is.
  const where =
    typeof host.name === "string"
      ? `Home runs on ${host.name}, reached ${reached[host.reachedBy] ?? "here"}.`
      : host.loopback === true || host.reachedBy === "loopback"
        ? "Home runs on this computer."
        : `You reach Home ${host.reachedBy === "proxy" ? "through a proxy" : "over the local network"}.`;
  const lines = [
    where,
    `Version ${String(status?.version ?? "unknown")}.`,
    status?.service?.installed === true
      ? "Home runs as a service and starts again after a restart."
      : status?.service?.installed === false
        ? "Home stays stopped after a restart. Install the Home service to change that."
        : "Whether Home starts again after a restart is not known here.",
    "To keep harnesses running when your computer sleeps, install Home on an always-on Linux or macOS machine and open it from there.",
  ];
  if (/win/i.test(platform)) {
    lines.push(
      "The Home service isn't supported on Windows yet. Keep `crewhaus hangar` running instead.",
    );
  }
  return lines;
}

export async function renderHosts(root, ctx = {}) {
  clear(root).appendChild(skeleton(2));
  const status = await call("home.status");
  if (ctx.signal?.aborted) return;
  clear(root);
  if (!status.ok) {
    root.appendChild(
      emptyFor({ cause: "connection-failed", subject: "Home", detail: status.error?.message }),
    );
    return;
  }
  const platform = typeof navigator === "undefined" ? "" : String(navigator.platform ?? "");
  root.appendChild(
    section("This Home", [
      ...hostLines(status.body, platform).map((line) => el("p", { text: line })),
      twinLine("crewhaus hangar status"),
    ]),
  );
}

/** What Your account says for a list that was not read: the failure, never "None.". */
const YOUR_LIST_UNREAD = Object.freeze({
  Devices: "Your devices couldn't be read.",
  "Command-line tokens": "Your command-line tokens couldn't be read.",
  "Linked accounts": "Your linked accounts couldn't be read.",
});

/**
 * The sentence Your account shows for one of its lists in place of the rows: for an answer
 * that is not `ok`, that the list couldn't be read, with the server's message; `null` for
 * an answer that was read, whose rows are shown (and "None." only when it holds none). Pure.
 */
export function yourListWords(title, answer) {
  if (answer?.ok === true && Array.isArray(answer.body?.items)) return null;
  const head = YOUR_LIST_UNREAD[title] ?? `Your ${String(title).toLowerCase()} couldn't be read.`;
  const message = typeof answer?.error?.message === "string" ? answer.error.message : "";
  return message === "" ? head : `${head} ${message}`;
}

/**
 * Your account's access part: the caller's own grants from `me.get`; their linked accounts,
 * GitHub's with the way to link it; and for the owner this Home's devices and tokens that are
 * theirs, each with Revoke. Anyone else hears who revokes one of those.
 */
export async function renderYourAccess(root) {
  const me = await call("me.get");
  if (!me.ok) {
    root.replaceChildren(el("p", { class: "muted", text: "Your access could not be read." }));
    return;
  }
  const self = me.body?.principal?.id;
  const grants = Array.isArray(me.body?.grants) ? me.body.grants : [];
  const children = [el("p", { text: `Your access: ${accessWords(grants, false)}.` })];
  const manages = me.body?.can?.["home.access.manage"] === true && canSeal();
  const [links, github] = await Promise.all([
    call("access.links.list", { query: { limit: "500" } }),
    me.body?.can?.["home.read"] === true ? call("github.status") : null,
  ]);
  const mine = (answer) =>
    (Array.isArray(answer.body?.items) ? answer.body.items : []).filter(
      (row) => row?.principal === self && isLive(row),
    );
  /** The caller's rows of one list, each with the button that revokes it. */
  const revocable = (rows, label, op, param) =>
    el(
      "ul",
      { class: "home-list" },
      rows.map((row) =>
        el("li", null, [
          el("span", { text: label(row) }),
          el("button", {
            class: "btn btn-ghost",
            type: "button",
            text: "Revoke",
            onClick: async (event) => {
              const answer = await createAction(op, {
                params: { [param]: row.id },
                body: {},
              }).run();
              event.target.replaceWith(
                el("span", {
                  class: "muted",
                  text: answer.ok ? "Revoked." : (answer.error?.message ?? "Not revoked."),
                }),
              );
            },
          }),
        ]),
      ),
    );
  const list = (title, answer, label, op, param) => {
    const said = yourListWords(title, answer);
    const rows = said === null ? mine(answer) : [];
    return el("div", null, [
      el("h3", { text: title }),
      rows.length > 0
        ? revocable(rows, label, op, param)
        : el("p", { class: "muted", text: said ?? "None." }),
    ]);
  };
  if (manages) {
    const [devices, tokens] = await Promise.all([
      call("access.devices.list", { query: { limit: "500" } }),
      call("access.tokens.list", { query: { limit: "500" } }),
    ]);
    children.push(
      list("Devices", devices, (d) => String(d.label ?? d.id), "access.devices.revoke", "dev"),
      list(
        "Command-line tokens",
        tokens,
        (t) => String(t.prefixHint ?? t.id),
        "access.tokens.revoke",
        "crd",
      ),
    );
  }
  // GitHub's row is the GitHub page's own, for every member; the others are listed before it.
  const unread = yourListWords("Linked accounts", links);
  const others = unread === null ? mine(links).filter((l) => l.provider !== "github") : [];
  const { githubAccount } = await import("./github.js");
  children.push(
    el("div", null, [
      el("h3", { id: "your-linked-accounts", tabindex: "-1", text: "Linked accounts" }),
      others.length > 0
        ? revocable(others, (l) => String(l.provider ?? l.id), "access.links.revoke", "lnk")
        : null,
      unread !== null
        ? el("p", { class: "muted", text: unread })
        : await githubAccount({
            me,
            links,
            apps: github?.ok === true ? github.body?.apps : null,
            again: async () => {
              await renderYourAccess(root);
              // Focus was on Unlink, which is gone. Someone who has gone on is left there.
              const active = document.activeElement;
              if (active === null || active === document.body) {
                document.getElementById("your-linked-accounts")?.focus();
              }
            },
          }),
    ]),
  );
  if (!manages) {
    children.push(
      el("p", { class: "muted", text: "Ask the owner of this Home to revoke a device or token." }),
    );
  }
  root.replaceChildren(section("Your access", children));
}
