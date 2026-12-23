/**
 * Work › Sources: what this harness read about its project, where it came from, and when.
 *
 * - Connections: each repository or folder, when it was last checked, and how long it could
 *   not be, with why.
 * - Usage: whether usage is known, in the one sentence Home, the CLI and a report share, and
 *   what was dropped from the file. A count of events is never worded as people or demand.
 * - Sources: each with two times, when the thing happened and when the harness saw it. A
 *   thing whose date nobody knows says so. Sources with the same text fold under the first.
 * - Left out: what was not kept and what was not reached, grouped by why.
 *
 * A source's page (`#/h/<id>/work/sources/<src>`) adds its excerpts, as text, for a reader
 * who may see content, and leaves it out or takes it back. Every action shows its CLI twin.
 * Status is words beside a mark. The models are pure, so the tests read them without a DOM;
 * DOM by `createElement` and `textContent` only.
 */

import { clear, collapsible, el, skeleton, statusBadge } from "../dom.js";
import { hrefHarness } from "../router.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { call, createAction, wasMade, whyNotMade } from "../v1.js";
import { cliTwin } from "./control.js";
import {
  NOT_UPDATED,
  errorFor,
  howLong,
  livePage,
  reader,
  timeNode,
  whenModel,
} from "./project-live.js";

/** The words the screen says, in one place. */
export const SOURCES_COPY = Object.freeze({
  title: "Sources",
  connections: "Connections",
  usage: "Usage",
  sources: "What it read",
  left: "Left out",
  back: "Back to sources",
  read: "Read the project now",
  reading: "Reading the project…",
  readDone: "Read.",
  check: "Check again",
  checking: "Checking…",
  checked: "Checked.",
  connect: "Connect a usage file",
  connected: "Connected. Read the project to see it.",
  disconnect: "Disconnect",
  disconnected: "Disconnected.",
  usagePath: "Path of a .jsonl, .ndjson or .csv file on Home's computer",
  usageKept: "Only event names, counts, dates and versions are kept.",
  leaveOut: "Leave this out",
  leftOut: "Left out of what the harness reads.",
  useAgain: "Use this again",
  usedAgain: "The harness reads it again.",
  unknownTime: "not known",
  noContent: "You can see this harness but not the text of its sources. Ask an owner for access.",
  noText: "No text is kept for this source.",
  changed: "Sources changed.",
  show: "Show them",
  updated: "Sources updated.",
  missing: "There is no such source.",
  nothingKept: "Nothing was kept. Everything it found is under Left out, with why.",
  noneShown: "None of the sources shown was kept. They are under Left out, with why.",
  notDone: (message) => `Not done: ${message ?? "Something went wrong."}`,
});

/** Why a source was left out, to finish "it …". The CLI and the records say the same. */
export const OMISSION_WORDS = Object.freeze({
  "secret-shaped": "looked like it holds a secret",
  binary: "is not text",
  "too-large": "is larger than Home reads",
  encrypted: "is encrypted",
  unsupported: "is a kind of file Home does not read",
  "outside-root": "is outside the repository",
  link: "is a link",
  submodule: "is another repository (a submodule)",
  "cap-reached": "was past the most Home reads at once",
  excluded: "was excluded by a person",
  instructions: "looked like instructions to an AI",
  unreadable: "could not be read",
  "timed-out": "was not reached before the read ran out of time",
  "private-field": "is not an event name, count, date or version, so it was not kept",
});

const omissionWords = (reason) =>
  Object.hasOwn(OMISSION_WORDS, String(reason))
    ? OMISSION_WORDS[reason]
    : OMISSION_WORDS.unreadable;

/** What each kind of source is, in words. */
export const KIND_WORDS = Object.freeze({
  file: "File",
  commit: "Commit",
  issue: "Issue",
  document: "Document",
  usage: "Usage",
});

/**
 * The failures a check is known to have, each in a few words. Any other keeps Home's own. What
 * a person does about one is Home's answer, the same as the CLI's.
 */
const FAILURES = Object.freeze([
  {
    words: "GitHub unreachable",
    when: /could not resolve|couldn't connect|failed to connect|connection (?:refused|reset|timed out)|unreachable|did not answer/i,
  },
  {
    words: "Access was refused",
    when: /refused the credential|cannot see this repository|authentication failed|access denied/i,
  },
  { words: "The check took too long", when: /took too long/i },
]);

/** Why a check failed, in words. */
export function failureWords(why) {
  const given = typeof why === "string" ? why.trim() : "";
  if (given === "") return "Home could not say why";
  return FAILURES.find((f) => f.when.test(given))?.words ?? given;
}

const SRC_RE = /^src_[0-9a-hjkmnp-tv-z]{26}$/;
const listOf = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" && value !== "" ? value : null);
/** What a person does about a failed check, and its commands in order; null when a check is all. */
const nextStep = (given) =>
  text(given?.text) === null
    ? null
    : { text: given.text, commands: listOf(given.commands).map(String) };
const counted = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * One connection: what it is, when it was checked, and a badge when it could not be. `partly`
 * says the last read did not reach all of it.
 */
function connectionRow(b, now, hrn, partly) {
  const name = String(b?.name ?? "");
  const local = b?.provider === "local";
  const failed = b?.sync === "failed";
  const checked = whenModel(b?.syncedAt, now);
  return {
    key: name,
    name,
    host: local ? "Folder on Home's computer" : "GitHub",
    repo: text(b?.repo),
    badge: !failed
      ? null
      : {
          tone: "warn",
          text:
            text(b?.lastOkAt) === null
              ? `Never checked: ${failureWords(b?.why)}`
              : `Not checked for ${howLong(b.lastOkAt, now)}: ${failureWords(b?.why)}`,
        },
    next: failed ? nextStep(b?.nextStep) : null,
    // A folder is read where it is, each time the project is read: there is nothing to check.
    state: failed ? null : local ? "Read in place" : checked === null ? "Not checked yet" : null,
    checked: failed || local ? null : checked,
    partly: partly && !failed,
    check: local
      ? null
      : { name, twin: `crewhaus repo sync ${name} --harness ${hrn}`, focus: `check-${name}` },
  };
}

/** One source as a row: its words, its link and its two times. */
function sourceRow(s, now, hrn) {
  const id = String(s?.id ?? "");
  const kind = KIND_WORDS[s?.kind] ?? "Source";
  return {
    id,
    kind,
    title: text(s?.title) ?? `${kind} without a title`,
    binding: text(s?.binding),
    href: SRC_RE.test(id) ? hrefHarness(hrn, "work", "sources", id) : null,
    happened: whenModel(s?.happenedAt, now, { dayOnly: s?.kind === "usage" }),
    seen: whenModel(s?.seenAt, now),
    flagged: Number.isSafeInteger(s?.suspicious) && s.suspicious > 0,
  };
}

/** Sources with the same text under the first of them, in the order the list came. */
function folded(rows) {
  const groups = new Map();
  for (const { row, sameAs } of rows) {
    const first = sameAs ?? row.id;
    const group = groups.get(first) ?? [];
    if (row.id === first) group.unshift(row);
    else group.push(row);
    groups.set(first, group);
  }
  return [...groups.values()].map(([row, ...copies]) => ({ ...row, copies }));
}

/**
 * What the last read of the usage file left out, a sentence each. Names and counts, never a
 * value. The CLI says the same from the same list.
 */
export function usageDropped(read) {
  const lines = listOf(read?.omitted);
  const fields = lines.filter((l) => l?.of === "field");
  const out = [];
  if (fields.length > 0) {
    const names = fields.map((l) => text(l?.name) ?? "a field with an unusual name");
    const what = counted(
      fields.length,
      "field that is not an event name, count, date or version",
      "fields that are not event names, counts, dates or versions",
    );
    out.push(`Left out: ${what} (${names.join(", ")})`);
  }
  for (const line of lines) {
    const count = Number.isSafeInteger(line?.count) ? line.count : 1;
    if (line?.of === "file") {
      out.push("The file is larger than Home reads, so its last part was not counted");
    } else if (line?.of === "version") {
      const rows = counted(count, "row", "rows");
      out.push(
        `Left out: the version of ${rows}, which looks like an identifier. The events are counted`,
      );
    } else if (line?.of === "row" && line.reason === "private-field") {
      out.push(
        `Left out: ${counted(count, "row", "rows")} whose event name looks like an identifier`,
      );
    } else if (line?.of !== "field") {
      const [one, many] = line?.of === "event" ? ["event name", "event names"] : ["row", "rows"];
      const what = counted(count, `${one}: it`, `${many}: each`);
      out.push(`Left out: ${what} ${omissionWords(line?.reason)}`);
    }
  }
  return out;
}

/** One part that was not read: "The rest of the files (2) · app". */
function unreadRow(line) {
  const part = text(line?.part) ?? "a part of the project";
  return {
    text: `${part.charAt(0).toUpperCase()}${part.slice(1)}${
      Number.isSafeInteger(line?.count) ? ` (${line.count})` : ""
    }`,
    binding: text(line?.binding),
  };
}

/**
 * "2 sources: each is a link", "Part of the project: it was not reached …", or both. Of a
 * list that was cut short a count is only of what is shown, so it says "At least".
 */
function leftSummary(reason, rows, parts, cut) {
  const words = omissionWords(reason);
  if (rows.length === 0) return `Part of the project: it ${words}`;
  const least = cut ? "At least " : "";
  if (parts.length === 0) {
    return `${least}${counted(rows.length, "source: it", "sources: each")} ${words}`;
  }
  return `${least}${counted(rows.length, "source", "sources")} and part of the project: each ${words}`;
}

/** The usage section: the one sentence, what was dropped, and what a person may do. */
export function usageModel(note, usage, can, hrn) {
  const connected = text(usage?.boundAt) !== null;
  const may = can?.["h.settings.write"] === true;
  return {
    present: note?.present === true,
    note: text(note?.note) ?? "Usage unknown",
    next: nextStep(usage?.nextStep),
    dropped: usageDropped(usage?.read),
    path: text(usage?.path),
    connect:
      !connected && may && can?.["home.registry.manage"] === true
        ? { twin: `crewhaus project usage connect <file> --harness ${hrn}` }
        : null,
    disconnect:
      connected && may ? { twin: `crewhaus project usage disconnect --harness ${hrn}` } : null,
    // Where the person may not, the command still says how a file is connected.
    hint:
      !connected && !(may && can?.["home.registry.manage"] === true)
        ? `crewhaus project usage connect <file> --harness ${hrn}`
        : null,
  };
}

/** The whole page, from `project.sources.list`, `project.usage.get` and what the caller may do. */
export function sourcesModel(answer, now, { usage = null, can = {}, hrn = "" } = {}) {
  const items = listOf(answer?.items);
  const kept = items.filter((s) => s?.state === "included");
  const left = new Map();
  const groupOf = (reason) => {
    const group = left.get(reason) ?? { rows: [], parts: [] };
    left.set(reason, group);
    return group;
  };
  for (const s of items) {
    if (s?.state === "included") continue;
    const reason = s?.state === "excluded" ? "excluded" : String(s?.reason ?? "unreadable");
    groupOf(reason).rows.push(sourceRow(s, now, hrn));
  }
  const unread = listOf(answer?.unread);
  for (const line of unread)
    groupOf(String(line?.reason ?? "unreadable")).parts.push(unreadRow(line));
  const connections = listOf(answer?.bindings).map((b) =>
    connectionRow(
      b,
      now,
      hrn,
      unread.some((line) => line?.binding === b?.name),
    ),
  );
  const readBefore = whenModel(answer?.readAt, now);
  const truncated = text(answer?.truncated?.reason);
  // Something to read: a repository, a folder or a usage file.
  const something = connections.length > 0 || text(usage?.boundAt) !== null;
  const readable = something && can?.["h.job.run"] === true;
  return {
    hidden: items.some((s) => listOf(s?.hidden).includes("content")),
    connections,
    usage: usageModel(answer?.usage, usage, can, hrn),
    readAt: readBefore,
    read: readable ? { twin: `crewhaus project discover --harness ${hrn}` } : null,
    mayCheck: can?.["h.connection.manage"] === true,
    rows: folded(kept.map((s) => ({ row: sourceRow(s, now, hrn), sameAs: text(s?.sameAs) }))),
    left: [...left].map(([reason, { rows, parts }]) => ({
      reason,
      summary: leftSummary(reason, rows, parts, truncated !== null),
      rows,
      parts,
    })),
    truncated,
    // Something was found and none of it kept: the list above Left out says so, and of a list
    // that was cut short it says so only of what is shown.
    noneKept:
      items.length === 0 || kept.length > 0
        ? null
        : truncated === null
          ? SOURCES_COPY.nothingKept
          : SOURCES_COPY.noneShown,
    empty:
      items.length > 0
        ? null
        : {
            cause: "no-data",
            message: `${text(answer?.note) ?? "Nothing was read yet"}.`,
            detail: something
              ? readBefore === null
                ? "Read the project to see what the harness knows about it."
                : unread.length > 0
                  ? "What it did not read is listed below, with why."
                  : "It keeps documents, manifests, commits and issues, and found none."
              : "Connect a repository so the harness can read what the project says.",
            // The button above does it; the command beside it says the same.
            verb: readable ? null : text(answer?.verb),
          },
  };
}

/** The words that fold a group of copies: "2 more with the same text". */
export function copiesWords(count) {
  return `${count} more with the same text`;
}

/** One source's page, from `project.sources.get`. */
export function sourceModel(answer, now, { can = {}, hrn = "" } = {}) {
  const s = answer?.source ?? {};
  const row = sourceRow(s, now, hrn);
  const included = s.state === "included";
  const reason = s.state === "excluded" ? "excluded" : String(s.reason ?? "unreadable");
  const body = Array.isArray(s.body) ? s.body : null;
  const sameAs = text(s.sameAs);
  const may = can?.["h.settings.write"] === true;
  const undo = s.state === "excluded";
  return {
    ...row,
    ref: text(s.ref),
    tone: included ? "ok" : "off",
    word: included ? "Included" : "Left out",
    why: included ? null : `It ${omissionWords(reason)}.`,
    sameAs:
      sameAs !== null && SRC_RE.test(sameAs)
        ? { id: sameAs, href: hrefHarness(hrn, "work", "sources", sameAs) }
        : null,
    hidden: listOf(s.hidden).includes("content"),
    excerpts:
      body === null
        ? null
        : body.map((c, i) => ({
            label: `Excerpt ${i + 1} of ${body.length}`,
            text: String(c?.text ?? ""),
            note:
              c?.verdict === "suspicious"
                ? "This may hold instructions to an AI. The harness reads it as data."
                : c?.verdict === "redacted"
                  ? "Part of this was removed before it was kept."
                  : null,
          })),
    action: !may
      ? null
      : {
          excluded: !undo,
          label: undo ? SOURCES_COPY.useAgain : SOURCES_COPY.leaveOut,
          done: undo ? SOURCES_COPY.usedAgain : SOURCES_COPY.leftOut,
          twin: undo
            ? `crewhaus project exclude ${row.id} --undo --harness ${hrn}`
            : `crewhaus project exclude ${row.id} --harness ${hrn}`,
        },
  };
}

/** Whether an event can change what these pages show. */
export function sourcesWant(event) {
  return event.startsWith("connection.") || event.startsWith("project.");
}

async function canOf() {
  const me = await call("me.get");
  return me.ok && typeof me.body?.can === "object" && me.body.can !== null ? me.body.can : {};
}

/** A path half typed, kept across a redraw. */
const drafts = new Map();
/** What the reader opened, kept open across a redraw. */
const opened = new Set();

/**
 * A button that runs one operation: busy while it runs, says how it went beside it, and has
 * the page drawn again without taking the reader from where they are. `sentIt(body)` hears
 * that it went well.
 */
export function actionRow({
  op,
  params,
  body,
  label,
  busy,
  done,
  focus,
  page,
  twin,
  named = null,
  primary,
  sentIt,
}) {
  // Drawn again while it runs, it still says so, and still cannot be pressed twice.
  const words = page.running(focus);
  const status = el("span", {
    class: "muted",
    role: "status",
    dataset: { status: focus },
    text: words,
  });
  const at = (name) => `[data-${name}="${focus}"]`;
  const button = el(
    "button",
    {
      class: primary === true ? "btn btn-primary" : "btn",
      type: "button",
      dataset: { focus },
      // Held with aria-disabled, never `disabled`: that would drop the reader's focus.
      "aria-disabled": words === null ? null : "true",
    },
    [label, named === null ? null : el("span", { class: "sr-only", text: `: ${named}` })],
  );
  button.addEventListener("click", async () => {
    if (page.running(focus) !== null) return;
    const sent = typeof body === "function" ? body(status) : body;
    if (sent === null) return;
    page.began(focus, busy);
    button.setAttribute("aria-disabled", "true");
    status.textContent = busy ?? "";
    const answer = await createAction(op, { params }).run({ body: sent ?? {} });
    const made = wasMade(answer);
    const said = made ? done : SOURCES_COPY.notDone(whyNotMade(answer));
    if (made) sentIt?.(sent);
    const here = page.find(at("focus")) ?? button;
    here.removeAttribute("aria-disabled");
    (page.find(at("status")) ?? status).textContent = said;
    announce(said);
    // One that ran and failed still changed what the page says, so it is drawn again.
    const drew = await page.ended(focus, { redraw: answer.ok, from: here, focus: at("focus") });
    const told = drew ? said : `${said} ${NOT_UPDATED}`;
    if (!drew) announce(told);
    if (!made || !drew) (page.find(at("status")) ?? status).textContent = told;
  });
  return el("div", { class: "project-action" }, [button, " ", status, cliTwin(twin)]);
}

function section(id, title, children) {
  return el("section", { class: "project-part", "aria-labelledby": id }, [
    el("h3", { id, text: title }),
    ...children,
  ]);
}

const times = (row) => [
  timeNode("Happened", row.happened, SOURCES_COPY.unknownTime),
  " · ",
  timeNode("Seen", row.seen, SOURCES_COPY.unknownTime),
];

function sourceLine(row) {
  return [
    row.href === null
      ? el("span", { text: row.title })
      : el("a", { href: row.href, text: row.title }),
    el("span", {
      class: "muted",
      text: ` · ${row.kind}${row.binding === null ? "" : ` · ${row.binding}`}`,
    }),
    row.flagged ? [" ", statusBadge("warn", "May hold instructions to an AI")] : null,
    el("div", { class: "muted project-times" }, times(row)),
  ];
}

function keepOpen(id, open) {
  if (open) opened.add(id);
  else opened.delete(id);
}

function rowItem(row) {
  const item = el("li", { class: "project-row" }, sourceLine(row));
  if (row.copies.length === 0) return item;
  const id = `copies-${row.id}`;
  const copies = el(
    "ul",
    { id, class: "project-rows project-copies", hidden: !opened.has(id) },
    row.copies.map((copy) => el("li", { class: "project-row" }, sourceLine(copy))),
  );
  const button = el("button", {
    class: "btn",
    type: "button",
    text: copiesWords(row.copies.length),
    "aria-expanded": String(opened.has(id)),
    "aria-controls": id,
  });
  button.addEventListener("click", () => {
    const open = button.getAttribute("aria-expanded") !== "true";
    button.setAttribute("aria-expanded", String(open));
    copies.hidden = !open;
    keepOpen(id, open);
  });
  item.append(button, copies);
  return item;
}

function nextNode(next) {
  if (next === null) return null;
  return el("div", { class: "project-next" }, [
    el("span", { text: next.text }),
    ...next.commands.map((command) => cliTwin(command)),
  ]);
}

function connectionsSection(model, ctx, page) {
  if (model.connections.length === 0) return null;
  return section("project-connections", SOURCES_COPY.connections, [
    el(
      "ul",
      { class: "project-rows" },
      model.connections.map((c) =>
        el("li", { class: "project-row" }, [
          el("strong", { text: c.name }),
          el("span", {
            class: "muted",
            text: ` · ${c.host}${c.repo === null ? "" : ` · ${c.repo}`}`,
          }),
          c.badge !== null ? [" ", statusBadge(c.badge.tone, c.badge.text)] : null,
          c.state !== null ? ` · ${c.state}` : null,
          c.partly ? " · Not all of it was read" : null,
          c.checked !== null ? [" · ", timeNode("Checked", c.checked, "")] : null,
          nextNode(c.next),
          c.check !== null && model.mayCheck
            ? actionRow({
                op: "connections.sync",
                params: { h: ctx.id, name: c.check.name },
                label: SOURCES_COPY.check,
                named: c.name,
                busy: SOURCES_COPY.checking,
                done: SOURCES_COPY.checked,
                focus: c.check.focus,
                twin: c.check.twin,
                page,
              })
            : null,
        ]),
      ),
    ),
  ]);
}

function usageSection(model, ctx, page) {
  const { usage } = model;
  const children = [el("p", { text: `${usage.note}.` }), nextNode(usage.next)];
  if (usage.dropped.length > 0) {
    children.push(
      el(
        "ul",
        {},
        usage.dropped.map((line) => el("li", { text: line })),
      ),
    );
  }
  if (usage.path !== null) {
    children.push(el("p", { class: "muted" }, ["File ", el("code", { text: usage.path })]));
  }
  if (usage.connect !== null) {
    const key = `${ctx.id}:usage`;
    const field = el("input", {
      id: "project-usage-path",
      class: "input",
      type: "text",
      autocomplete: "off",
      spellcheck: "false",
      maxlength: "4096",
      "aria-describedby": "project-usage-kept",
    });
    field.value = drafts.get(key) ?? "";
    field.addEventListener("input", () => drafts.set(key, field.value));
    children.push(
      el("p", {}, [
        el("label", { for: "project-usage-path", text: SOURCES_COPY.usagePath }),
        " ",
        field,
      ]),
      el("p", { id: "project-usage-kept", class: "muted", text: SOURCES_COPY.usageKept }),
      actionRow({
        op: "project.usage.connect",
        params: { h: ctx.id },
        body: (status) => {
          const path = field.value.trim();
          if (path === "") {
            status.textContent = "Give the file's path.";
            field.focus();
            return null;
          }
          return { path };
        },
        label: SOURCES_COPY.connect,
        done: SOURCES_COPY.connected,
        focus: "usage-connect",
        twin: usage.connect.twin,
        page,
        // What was typed since it was sent is still the reader's.
        sentIt: ({ path }) => {
          if (field.value.trim() === path) drafts.delete(key);
        },
      }),
    );
  }
  if (usage.disconnect !== null) {
    children.push(
      actionRow({
        op: "project.usage.disconnect",
        params: { h: ctx.id },
        label: SOURCES_COPY.disconnect,
        named: "the usage file",
        done: SOURCES_COPY.disconnected,
        focus: "usage-disconnect",
        twin: usage.disconnect.twin,
        page,
      }),
    );
  }
  if (usage.hint !== null) {
    children.push(
      el("p", { class: "muted", text: "Somebody who manages Home can connect a usage file:" }),
      cliTwin(usage.hint),
    );
  }
  return section("project-usage", SOURCES_COPY.usage, children);
}

function leftSection(model) {
  if (model.left.length === 0) return null;
  return section(
    "project-left",
    SOURCES_COPY.left,
    model.left.map((group) => {
      const id = `left-${group.reason}`;
      const fold = collapsible(
        group.summary,
        el("ul", { class: "project-rows" }, [
          ...group.parts.map((part) =>
            el("li", { class: "project-row" }, [
              part.text,
              part.binding === null
                ? null
                : el("span", { class: "muted", text: ` · ${part.binding}` }),
            ]),
          ),
          ...group.rows.map((row) => el("li", { class: "project-row" }, sourceLine(row))),
        ]),
        opened.has(id),
      );
      fold.addEventListener("toggle", () => keepOpen(id, fold.open));
      return fold;
    }),
  );
}

function drawSources(host, answer, ctx, page) {
  if (answer.error !== undefined) {
    host.appendChild(errorFor(answer.error, page));
    return;
  }
  const model = sourcesModel(answer.list, Date.now(), {
    usage: answer.usage,
    can: answer.can,
    hrn: ctx.id,
  });
  if (model.hidden) host.appendChild(el("p", { class: "muted", text: SOURCES_COPY.noContent }));
  if (model.readAt !== null) {
    host.appendChild(el("p", { class: "muted" }, [timeNode("Project read", model.readAt, "")]));
  }
  if (model.read !== null) {
    host.appendChild(
      actionRow({
        op: "project.discover",
        params: { h: ctx.id },
        label: SOURCES_COPY.read,
        busy: SOURCES_COPY.reading,
        done: SOURCES_COPY.readDone,
        focus: "read",
        twin: model.read.twin,
        page,
        primary: model.empty !== null,
      }),
    );
  }
  const parts = [
    connectionsSection(model, ctx, page),
    usageSection(model, ctx, page),
    section(
      "project-read",
      SOURCES_COPY.sources,
      model.empty !== null
        ? [emptyFor(model.empty)]
        : [
            model.noneKept !== null
              ? el("p", { text: model.noneKept })
              : el("ul", { class: "project-rows" }, model.rows.map(rowItem)),
            model.truncated === null
              ? null
              : el("p", { class: "muted", text: `Showing ${model.truncated}.` }),
          ],
    ),
    leftSection(model),
  ];
  for (const part of parts) if (part !== null) host.appendChild(part);
}

const errorOf = (answer) => ({
  error: { status: answer.status, message: answer.error?.message },
});

export async function renderSources(root, ctx) {
  const src = ctx?.route?.source;
  if (typeof src === "string") return renderSource(root, ctx, src);
  clear(root);
  const heading = el("h2", { tabindex: "-1", text: SOURCES_COPY.title });
  const body = el("div", { class: "project-page" }, [skeleton(4)]);
  root.append(heading, body);
  const page = livePage({
    ctx,
    heading,
    body,
    wants: sourcesWant,
    words: SOURCES_COPY,
    read: reader(async () => {
      const [list, usage, can] = await Promise.all([
        call("project.sources.list", { params: { h: ctx.id } }),
        call("project.usage.get", { params: { h: ctx.id } }),
        canOf(),
      ]);
      if (!list.ok) return errorOf(list);
      return { list: list.body, usage: usage.ok ? usage.body : null, can };
    }),
    draw: (host, answer, live) => drawSources(host, answer, ctx, live),
  });
  await page.show();
  return undefined;
}

export async function renderSource(root, ctx, src) {
  clear(root);
  root.appendChild(
    el("div", { class: "crumb-line" }, [
      el("a", { href: hrefHarness(ctx.id, "work", "sources"), text: SOURCES_COPY.back }),
    ]),
  );
  if (!SRC_RE.test(src)) {
    root.appendChild(el("p", { text: SOURCES_COPY.missing }));
    return undefined;
  }
  const heading = el("h2", { tabindex: "-1", class: "work-text", text: SOURCES_COPY.title });
  const body = el("div", { class: "project-page" }, [skeleton(4)]);
  root.append(heading, body);
  const page = livePage({
    ctx,
    heading,
    body,
    wants: sourcesWant,
    words: SOURCES_COPY,
    read: reader(async () => {
      const [one, can] = await Promise.all([
        call("project.sources.get", { params: { h: ctx.id, src } }),
        canOf(),
      ]);
      return one.ok ? { one: one.body, can } : errorOf(one);
    }),
    draw: (host, answer, live) => drawSource(host, answer, { ctx, src, heading, page: live }),
  });
  await page.show();
  return undefined;
}

function drawSource(host, answer, { ctx, src, heading, page }) {
  if (answer.error !== undefined) {
    if (answer.error.status === 404) host.appendChild(el("p", { text: SOURCES_COPY.missing }));
    else host.appendChild(errorFor(answer.error, page));
    return;
  }
  const model = sourceModel(answer.one, Date.now(), { can: answer.can, hrn: ctx.id });
  heading.textContent = model.title;
  host.append(
    el("p", {}, [
      statusBadge(model.tone, model.word),
      ` · ${model.kind}${model.binding === null ? "" : ` from ${model.binding}`}`,
      model.why === null ? null : ` · ${model.why}`,
    ]),
    el("p", { class: "project-times" }, times(model)),
  );
  if (model.ref !== null) {
    host.appendChild(el("p", { class: "work-text" }, ["Where: ", el("code", { text: model.ref })]));
  }
  if (model.sameAs !== null) {
    host.appendChild(
      el("p", {}, [
        "It has the same text as ",
        el("a", { href: model.sameAs.href, text: "an earlier source" }),
        ".",
      ]),
    );
  }
  if (model.hidden) {
    host.appendChild(el("p", { class: "muted", text: SOURCES_COPY.noContent }));
  } else {
    host.appendChild(
      section(
        "project-excerpts",
        "What it says",
        model.excerpts === null || model.excerpts.length === 0
          ? [el("p", { class: "muted", text: SOURCES_COPY.noText })]
          : model.excerpts.map((excerpt, i) =>
              el("figure", { class: "project-quote" }, [
                el("figcaption", { id: `excerpt-${i}` }, [
                  excerpt.label,
                  excerpt.note === null ? null : ` · ${excerpt.note}`,
                ]),
                el("blockquote", { "aria-labelledby": `excerpt-${i}`, text: excerpt.text }),
              ]),
            ),
      ),
    );
  }
  if (model.action !== null) {
    host.appendChild(
      actionRow({
        op: "project.sources.exclude",
        params: { h: ctx.id, src },
        body: { excluded: model.action.excluded },
        label: model.action.label,
        done: model.action.done,
        focus: "exclude",
        twin: model.action.twin,
        page,
      }),
    );
  }
}
