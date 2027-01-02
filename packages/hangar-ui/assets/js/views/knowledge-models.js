/**
 * Everything the Knowledge screens say, and every decision they make, as pure functions: no
 * DOM and no request, so the tests read each one with a fixed clock.
 *
 * - **A word for every kind.** Stores, states, authors, sources, and what a deletion can't
 *   reach each have one table here, and the tests hold each table to the contract's own list.
 *   A kind this console does not know yet still shows, by the word Home gave it.
 * - **Never a zero for what was not recorded.** An item whose use is not on record says
 *   "use not recorded"; only one whose use is on record can say that no run used it.
 * - **What an item offers is what Home says it offers.** {@link actionOf} turns one offer into
 *   a button, a sentence or a command, and {@link requestOf} into the one call it makes.
 * - **Nobody is named.** A record says what kind of author wrote something and through which
 *   door, never who, so the words do too.
 */

import {
  FOUND_WORDS,
  STORE_WORDS,
  idParts,
  knowledgeTitle,
  plain,
  storeWord,
} from "../inspect/knowledge-names.js";
import { hrefHarness, withInspect } from "../router.js";
import { whenModel } from "./project-live.js";

export { STORE_WORDS, idParts, knowledgeTitle, storeWord };

const text = (value) => (typeof value === "string" && value !== "" ? value : null);
const listOf = (value) => (Array.isArray(value) ? value : []);
const own = (table, key) => (Object.hasOwn(table, String(key)) ? table[key] : undefined);
const counted = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const capital = (words) => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** A state in a word, and the mark beside it. */
export const LIFECYCLE_WORDS = Object.freeze({
  live: ["Live", "ok"],
  superseded: ["Replaced", "off"],
  expired: ["Expired", "off"],
  archived: ["Archived", "off"],
  cleared: ["Cleared", "off"],
  "deleted-restorable": ["Cleared, can be restored", "warn"],
  retired: ["Retired", "off"],
});

/** Who wrote something, as far as its record says. */
export const AUTHOR_WORDS = Object.freeze({
  agent: "by the harness",
  operator: "by a person",
  extractor: "by the harness, from a conversation",
  sync: "by another harness",
  upstream: "in Thredz",
  unknown: "author not recorded",
});

/** The doors a person's change came through. */
const DOORS = Object.freeze({ hangar: "in Home", cli: "in a terminal" });
/** What the harness works out on its own, and not from one conversation. */
const OWN_LANES = new Set(["watchme", "dream"]);

export function authorWords(author) {
  const kind = own(AUTHOR_WORDS, author?.kind) ?? AUTHOR_WORDS.unknown;
  if (author?.kind === "operator") {
    const door = own(DOORS, author.via);
    return door === undefined ? kind : `${kind}, ${door}`;
  }
  return author?.kind === "extractor" && OWN_LANES.has(author.via) ? AUTHOR_WORDS.agent : kind;
}

/** What something came from. */
export const ORIGIN_WORDS = Object.freeze({
  conversation: "from a conversation",
  "tool-result": "from a tool's answer",
  document: "from a document",
  feedback: "from feedback",
  sync: "from another harness",
  thredz: "from Thredz",
  operator: "from a person",
  unknown: "source not recorded",
});

export const originWords = (origin) => own(ORIGIN_WORDS, origin?.kind) ?? ORIGIN_WORDS.unknown;

export const SCOPE_WORDS = Object.freeze({
  spec: "This harness",
  session: "One conversation",
  tenant: "A customer",
  shared: "Shared",
});

export const BACKEND_WORDS = Object.freeze({ local: "Here", thredz: "Thredz" });

/** What an entry of an item's history records. */
const HISTORY_WORDS = Object.freeze({
  created: "Written",
  corrected: "Corrected",
  superseded: "Stopped being used",
  expired: "Expired",
  archived: "Moved to the archive",
  marked: "Its personal-data mark changed",
});

/**
 * Which of an empty state's causes each reason Home gives is. Home has two more reasons than
 * an empty state has causes.
 */
export const EMPTY_CAUSE_OF = Object.freeze({
  "no-data": "no-data",
  "no-access": "no-access",
  unsupported: "unsupported",
  filtered: "filtered",
  "not-indexed": "not-indexed",
  unreachable: "unreachable",
  expired: "no-data",
  "not-allowed": "unsupported",
});

const NO_REMEDY = Object.freeze({
  unsupported: "This harness doesn't have this.",
  unreachable: "This couldn't be read.",
  expired: "This was kept for a while and is gone now.",
  "not-allowed": "What this harness is allowed to do doesn't include this.",
});

/**
 * An empty list as an empty state reads it. Home's remedy is the sentence; for a list its
 * filters empty, the cause's own sentence stays and the remedy goes under it.
 */
export function emptyOf(empty, { onClear } = {}) {
  const reason = text(empty?.reason) ?? "no-data";
  const cause = own(EMPTY_CAUSE_OF, reason) ?? "no-data";
  const remedy = text(empty?.remedy);
  if (cause === "filtered") {
    return {
      cause,
      ...(remedy !== null ? { detail: remedy } : {}),
      ...(onClear !== undefined ? { onAction: onClear } : {}),
    };
  }
  const message = remedy ?? own(NO_REMEDY, reason);
  return { cause, ...(message !== undefined ? { message } : {}) };
}

// ---------------------------------------------------------------------------
// Ids and addresses
// ---------------------------------------------------------------------------

/** An article's item id in the harness's own wiki. */
export const articleId = (spec, slug) => `wiki~${spec}~-~${slug}`;

/** The harness's spec, as its inventory names it, else as it was registered. */
export function specNameOf(detail) {
  return text(detail?.inventory?.specName) ?? text(detail?.entry?.specName) ?? "-";
}

export const refOfItem = (harness, id) => `${harness}/knowledge/${id}`;

/** The item's inspector, over the page at `page`. */
export const itemHref = (page, harness, id, tab) =>
  withInspect(page, refOfItem(harness, id), tab === undefined ? {} : { tab });

/** An article's page, when it is one of this harness's own. Personal data has no page. */
export function articleHref(harness, item) {
  const { store, partition, localId } = idParts(item?.id);
  return store === "wiki" &&
    item?.category !== "person" &&
    item?.ref?.backend !== "thredz" &&
    partition === "-"
    ? hrefHarness(harness, "knowledge", "wiki", localId)
    : null;
}

/**
 * Whose Thredz something is in: `link` is the harness's Thredz page, and only for what is
 * exactly the crew's own. That page reads with the crew's key and names no space, so for
 * anything else it could show another article of the same name.
 */
export function thredzPlace(harness, item) {
  const { store, partition, localId } = idParts(item?.id);
  const [whose, first, second] = partition.split(".");
  const space = whose === "r" ? second : first;
  const words = [
    whose === "r" ? `The role ${first}'s own` : "The crew's own",
    space === undefined ? null : `in the space ${space}`,
  ]
    .filter((part) => part !== null)
    .join(", ");
  return {
    words,
    crew: whose === "c",
    link:
      partition === "c" && store === "wiki"
        ? hrefHarness(harness, "knowledge", "thredz", "wiki", localId)
        : null,
  };
}

// ---------------------------------------------------------------------------
// One item
// ---------------------------------------------------------------------------

/** An item's state: its lifecycle, and while it is live the store's own word for it. */
export function stateOf(item) {
  const lifecycle = own(LIFECYCLE_WORDS, item?.lifecycle);
  if (lifecycle === undefined) return { word: plain(item?.lifecycle ?? "unknown"), tone: "off" };
  const [word, tone] = lifecycle;
  if (item.lifecycle !== "live") return { word, tone };
  const status = text(item.status);
  if (status === null || status === "published") return { word, tone };
  // A Thredz article is archived by its status alone: Home keeps no lifecycle for it.
  if (status === "archived") {
    const [archived, off] = LIFECYCLE_WORDS.archived;
    return { word: archived, tone: off };
  }
  return { word: plain(status), tone: "info" };
}

export const isArchived = (item) => item?.lifecycle === "archived" || item?.status === "archived";

/** How often an item was used, or that nobody knows. */
export function useWords(usage) {
  if (usage?.recorded !== true) return "use not recorded";
  const runs = Number.isSafeInteger(usage.runs) ? usage.runs : 0;
  return runs === 0 ? "no use on record" : `used in ${counted(runs, "run", "runs")}`;
}

/** Articles and datasets have a confidence. A fact has none, whatever its record holds. */
export function confidenceWords(item) {
  const has = ["wiki", "datasets"].includes(item?.ref?.store);
  const value = item?.confidence;
  if (!has || typeof value !== "number" || !(value >= 0 && value <= 1)) return null;
  return `confidence ${Math.round(value * 100)}%`;
}

/** One line of a list. */
export function rowModel(item, { now, harness, page }) {
  const id = String(item?.id ?? "");
  const store = String(item?.ref?.store ?? idParts(id).store);
  const replacedBy = text(item?.supersededBy);
  return {
    id,
    kind: storeWord(store),
    title: text(item?.title) ?? `${storeWord(store)} without a title`,
    href: itemHref(page, harness, id),
    state: stateOf(item),
    from: originWords(item?.origin),
    author: authorWords(item?.author),
    use: useWords(item?.usage),
    usedHref: itemHref(page, harness, id, "used"),
    thredz: item?.ref?.backend === "thredz",
    personal: item?.category === "person",
    confidence: confidenceWords(item),
    checked: item?.verified === true,
    version: item?.version === undefined ? null : `version ${item.version}`,
    updated: whenModel(item?.updatedAt ?? item?.createdAt, now),
    // A fact is never edited in place: its one date is when it was written.
    dated: text(item?.updatedAt) === null ? "written" : "changed",
    expires: whenModel(item?.expiresAt, now, { dayOnly: true }),
    replacedBy: replacedBy === null ? null : itemHref(page, harness, replacedBy),
    cases: store === "datasets" ? hrefHarness(harness, "quality", "datasets") : null,
    article: articleHref(harness, item),
  };
}

// ---------------------------------------------------------------------------
// What an item offers
// ---------------------------------------------------------------------------

const WHY = "Why (kept with the history)";

/**
 * Each change Home offers on an item: its operation, its button, what it says, and what it
 * says while it runs.
 */
export const OFFERS = Object.freeze({
  correct: {
    operation: "knowledge.facts.correct",
    label: "Correct…",
    title: "Correct this fact",
    says: "The harness stops using the old fact. Earlier runs keep showing what they saw.",
    go: "Save the correction",
    busy: "Saving…",
    done: "Correction saved.",
    reason: WHY,
  },
  forget: {
    operation: "knowledge.facts.forget",
    label: "Forget…",
    title: "Forget this fact",
    says: "It stops being used and stays in the history with your reason.",
    go: "Forget it",
    busy: "Forgetting…",
    done: "The harness stopped using it.",
    reason: WHY,
  },
  mark: {
    operation: "knowledge.facts.mark",
    label: "Mark as personal data…",
    title: "Mark this as personal data",
    says: "It leaves search and is never shared. Only an owner can delete it.",
    go: "Mark it",
    busy: "Marking…",
    done: "Marked as personal data.",
  },
  unmark: {
    operation: "knowledge.facts.mark",
    label: "Not personal data…",
    title: "This is not personal data",
    says: "It can be found by search again, and shared where this harness shares what it knows.",
    go: "Take the mark off",
    busy: "Taking the mark off…",
    done: "It is not marked as personal data any more.",
  },
  archive: {
    operation: "knowledge.wiki.archive",
    label: "Archive…",
    title: "Archive this article",
    says: "The harness stops reading it. Every version stays.",
    go: "Archive it",
    busy: "Archiving…",
    done: "Archived. The harness stopped reading it.",
  },
  unarchive: {
    operation: "knowledge.wiki.archive",
    label: "Restore",
    title: "Restore this article",
    says: "The harness reads it again.",
    go: "Restore it",
    busy: "Restoring…",
    done: "Restored. The harness reads it again.",
  },
  restore: {
    operation: "knowledge.working.restore",
    label: "Restore",
    title: "Put this back",
    says: "What was cleared with it goes back too.",
    go: "Put it back",
    busy: "Putting it back…",
    done: "Put back.",
  },
  rollback: {
    operation: "knowledge.wiki.rollback",
    label: "Roll back…",
    title: "Roll back this article",
    says: "An earlier version's text becomes a new version. Nothing is lost.",
    go: "Roll back",
    busy: "Rolling back…",
    done: "Rolled back. The earlier text is the newest version now.",
  },
  revise: {
    operation: "knowledge.wiki.revise",
    label: "Edit",
    title: "Edit this article",
    says: "Saving makes a new version. The one before stays.",
    go: "Save",
    busy: "Saving…",
    done: "Article saved.",
  },
  signals: {
    operation: "knowledge.wiki.signals",
    label: "Mark as checked",
    title: "Mark this article as checked",
    says: "It says a person read this version and agrees with it.",
    go: "Mark it",
    busy: "Marking…",
    done: "Marked as checked.",
  },
  "revise-fields": {
    operation: "knowledge.records.revise",
    label: "Edit fields…",
    title: "Edit this record's fields",
    says: "Only the fields you change are sent to Thredz.",
    go: "Save the fields",
    busy: "Saving…",
    done: "Record saved.",
  },
  "save-to-thredz": {
    operation: "knowledge.thredz.save",
    label: "Save to Thredz…",
    title: "Save this article to Thredz",
    says: "It is added to the wiki this harness reads. The copy here stays.",
    go: "Save to Thredz",
    busy: "Saving to Thredz…",
    done: "Saved to Thredz. The harness reads it from now on.",
  },
  trash: {
    operation: "knowledge.thredz.trash",
    label: "Move to Thredz's trash…",
    title: "Move this article to Thredz's trash",
    says: "Thredz keeps it for 30 days.",
    go: "Move it to the trash",
    busy: "Moving it to the trash…",
    done: "Moved to Thredz's trash.",
  },
  retire: {
    operation: "knowledge.lessons.retire",
    label: "Retire…",
    title: "Retire this lesson",
    says: "New runs don't get this lesson.",
    go: "Retire it",
    busy: "Retiring…",
    done: "Retired. New runs don't get it.",
    reason: "Why (optional)",
  },
  clear: {
    operation: "knowledge.working.clear",
    label: "Clear working memory…",
    title: "Clear working memory",
    says: "What the harness is in the middle of moves to the trash.",
    go: "Move to the trash",
    busy: "Moving to the trash…",
    done: "Working memory cleared.",
  },
  erase: {
    operation: "knowledge.erase",
    label: "Delete personal data…",
    title: "Delete personal data",
    says: "This can't be undone. Look at what it deletes first.",
    go: "Delete it",
    busy: "Deleting…",
    done: "Deleted.",
  },
});

/** A trash snapshot's stamp in the command that restores it, or null when it is not there. */
const STAMP_IN =
  /^crewhaus state restore --trash (\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{1,4})?)$/;
export const stampOf = (command) => STAMP_IN.exec(text(command) ?? "")?.[1] ?? null;

/** Which row of {@link OFFERS} an offer is, for this item as it stands. */
function offerKind(op, item) {
  if (op === "mark") return item?.category === "person" ? "unmark" : "mark";
  if (op === "restore") return item?.ref?.store === "wiki" ? "unarchive" : "restore";
  // Home offers a Thredz article the same things whatever its state.
  if (op === "archive") return isArchived(item) ? "unarchive" : "archive";
  return own(OFFERS, op) === undefined || op === "unmark" || op === "unarchive" ? null : op;
}

/**
 * One offer as the console shows it: `{kind, label, button, reason, command, link}`. Only an
 * offer Home supports and this console knows is a button; anything else is words, and its
 * command when it has one.
 */
export function actionOf(item, offer, harness) {
  const kind = offerKind(offer?.op, item);
  const command = text(offer?.cliTwin);
  const reason = text(offer?.reason);
  if (kind === null) {
    return { kind: null, op: String(offer?.op ?? ""), label: null, button: false, reason, command };
  }
  const row = OFFERS[kind];
  const label = row.label;
  const base = { kind, op: offer.op, label, operation: row.operation, command };
  if (offer.supported !== true) {
    return { ...base, button: false, reason: reason ?? "This can't be done here." };
  }
  if (kind === "restore" && stampOf(command) === null) {
    return { ...base, button: false, reason: "This command puts it back." };
  }
  if (item?.ref?.backend === "thredz" && (kind === "revise" || kind === "revise-fields")) {
    const place = thredzPlace(harness, item);
    if (kind === "revise") {
      return place.link !== null
        ? {
            ...base,
            button: false,
            reason: null,
            link: { href: place.link, label: "Edit in Thredz" },
          }
        : { ...base, button: false, reason: `${place.words}. Change its text in Thredz.` };
    }
    if (!place.crew) {
      return {
        ...base,
        button: false,
        reason: "Home can't show this record's fields. Change them in Thredz.",
      };
    }
  }
  return { ...base, button: true, reason: null };
}

export const actionsOf = (item, harness) =>
  listOf(item?.operations).map((offer) => actionOf(item, offer, harness));

/**
 * The one call a change makes: `{operation, params, body}`. `values` is what the person
 * filled in. `kind` is a row of {@link OFFERS}.
 */
export function requestOf(kind, item, values, harness) {
  const { operation } = OFFERS[kind];
  const onItem = { operation, params: { h: harness, item: item?.id } };
  const expectVersion = values?.version ?? item?.version;
  switch (kind) {
    case "correct":
      return { ...onItem, body: { text: values.text, reason: values.reason } };
    case "forget":
      return { ...onItem, body: { reason: values.reason } };
    case "mark":
      return { ...onItem, body: { category: "person" } };
    case "unmark":
      return { ...onItem, body: { category: null } };
    case "archive":
      return { ...onItem, body: { archived: true, expectVersion } };
    case "unarchive":
      return { ...onItem, body: { archived: false, expectVersion } };
    case "rollback":
      return { ...onItem, body: { toVersion: values.toVersion, expectVersion } };
    case "revise":
      return {
        ...onItem,
        body: {
          ...(values.title !== undefined ? { title: values.title } : {}),
          body: values.body,
          expectVersion,
        },
      };
    case "signals":
      return { ...onItem, body: { verified: true, expectVersion } };
    case "revise-fields":
      return { ...onItem, body: { fields: values.fields, expectUpdatedAt: values.updatedAt } };
    case "save-to-thredz":
      return {
        ...onItem,
        body: {
          expectVersion,
          ...(values?.thredzVersion !== undefined
            ? { expectThredzVersion: values.thredzVersion }
            : {}),
        },
      };
    case "trash":
      return { ...onItem, body: {} };
    case "retire":
      return { ...onItem, body: values.reason === "" ? {} : { reason: values.reason } };
    case "restore":
      return { operation, params: { h: harness }, body: { stamp: values.stamp } };
    case "clear":
      return {
        operation,
        params: { h: harness },
        body: { ...workingBody(values), fingerprint: values.fingerprint },
      };
    default:
      return {
        operation,
        params: { h: harness },
        body: {
          items: [item?.id],
          includeSources: values.includeSources === true,
          digest: values.digest,
          confirmName: values.name,
        },
      };
  }
}

/** What a clear is about: how much, and whose. */
export const workingBody = ({ scope, session, spec }) => ({
  scope,
  ...(text(session) !== null ? { session } : {}),
  ...(text(spec) !== null ? { spec } : {}),
});

/** What a clear can move, in the order the dialog offers it. */
export const CLEAR_SCOPES = Object.freeze([
  ["focus", "What it is focused on"],
  ["plans", "Plans"],
  ["goals", "Goals"],
  ["all", "All of its working memory"],
]);

/** Which of them an item is part of. */
export function clearScopeOf(item) {
  const store = item?.ref?.store;
  return store === "plans" || store === "goals" ? store : store === "focus" ? "focus" : "all";
}

/** What a receipt says of search: a change it will show soon, or why it never will. */
export function searchNote(receipt) {
  const index = listOf(receipt?.effects).find((effect) => effect?.kind === "index");
  if (index === undefined || index.status === "done") return null;
  return index.status === "skipped" ? text(index.note) : "Search shows it soon.";
}

// ---------------------------------------------------------------------------
// Deleting personal data
// ---------------------------------------------------------------------------

/** What is deleted from each store: one of it, and several. */
export const ERASED_WORDS = Object.freeze({
  facts: ["line about it in the fact file", "lines about it in the fact file"],
  "fact-archive": ["line about it in the kept history", "lines about it in the kept history"],
  "session-summaries": ["conversation summary", "conversation summaries"],
  "wiki-versions": ["article version", "article versions"],
  "working-memory": ["part of working memory", "parts of working memory"],
  trash: ["trash snapshot", "trash snapshots"],
  "shared-store": ["copy in the shared store", "copies in the shared store"],
  "pulled-copies": ["line another harness pulled", "lines another harness pulled"],
  "search-index": ["search index", "search indexes"],
});

/** What a deletion can't reach, and what to do about it. */
export const RESIDUE_WORDS = Object.freeze({
  "session-logs":
    "The conversations themselves and what runs saved of them. A summary can be made again while they last.",
  "usage-lines": "The usage log. It holds no text.",
  backups: "Backups you made.",
  thredz: "Anything kept in Thredz.",
  "shared-retraction":
    "A note in the shared store that tells other harnesses to drop their copies. It holds no text.",
  "origin-harness": "The harness that shared it keeps its own copy. Mark and delete it there too.",
  "dream-reports":
    "Notes from earlier consolidations that quote it, until newer ones replace them.",
  "unread-stores":
    "A place a copy may be that could not be read: a harness's facts, or a shared store. Fix it, then look again.",
  "unread-here":
    "Part of what this harness keeps could not be looked in: its trash, working memory, conversation summaries, articles or facts are behind a link or can't be read. Fix it, then look again.",
  "shared-elsewhere":
    "A shared store that knowledge sync was pointed at with --shared or CREWHAUS_SHARED_DIR is not known here. The command deletes the copies there too when you name it with --shared.",
  "shared-unconfirmed":
    "A line in the shared store names this as its source and could not be matched to it, so it is left.",
  "pulled-unconfirmed":
    "A copy another harness pulled names this as its source and could not be matched to it, so it is left.",
  "shared-other-harness":
    "A line in the shared store that another harness shared. Only that harness's owner can delete it.",
});

const erasedWords = (store, count) => {
  const [one, many] = own(ERASED_WORDS, store) ?? [
    `part of something else (${store})`,
    `parts of something else (${store})`,
  ];
  return counted(count, one, many);
};

/** A dry run as the dialog shows it. Anything it refuses, or finds nothing of, can't go on. */
export function erasePlanModel(plan, now) {
  const targets = listOf(plan?.targets).filter(
    (t) => Number.isSafeInteger(t?.count) && t.count > 0,
  );
  const refusals = listOf(plan?.refusals).map((r) => ({
    item: knowledgeTitle({ id: r?.item }),
    reason: text(r?.reason) ?? "Home can't delete this.",
  }));
  return {
    will: targets.map((t) => erasedWords(String(t.store ?? ""), t.count)),
    cannot: listOf(plan?.residue).map((left) => {
      const code = String(left?.code ?? "");
      const words =
        own(RESIDUE_WORDS, code) ?? `Something else that can't be deleted here (${code}).`;
      const until = whenModel(left?.until, now, { dayOnly: true });
      return until === null ? words : `${words} Kept until ${until.text}.`;
    }),
    refusals,
    ready: targets.length > 0 && refusals.length === 0,
  };
}

const sentence = (words) => `${capital(words)}${/[.!?]$/.test(words) ? "" : "."}`;

/**
 * What is wrong with a deletion as a whole, in Home's own sentence: no place still holds
 * anything that Home knows of. Null when its receipt names places, or says nothing.
 */
export function erasureNote(receipt) {
  const whole = listOf(receipt?.effects).find(
    (effect) => effect?.status === "failed" && effect.kind === "erasure",
  );
  const note = text(whole?.note);
  return note === null ? null : sentence(note);
}

/** What a deletion that did not finish left behind, a line each. Never that it was deleted. */
export function notErased(receipt) {
  const left = listOf(receipt?.effects).filter(
    (effect) =>
      effect?.status === "failed" &&
      effect.kind !== "index" &&
      !(effect.kind === "erasure" && text(effect.note) !== null),
  );
  return left.map((effect) => {
    const what = own(ERASED_WORDS, effect.kind)?.[1];
    const note = text(effect.note);
    const name = what === undefined ? "Not all of it was deleted" : `Not deleted: ${what}`;
    return note === null ? `${name}.` : `${name}. ${sentence(note)}`;
  });
}

// ---------------------------------------------------------------------------
// Where an item was used
// ---------------------------------------------------------------------------

/** How something got into a run. `crewhaus knowledge usage` says the same. */
const VIA_WORDS = Object.freeze({
  recall: "recalled at the start",
  tail: "part of the current plan",
  retrieve: "found in the documents",
  tool: "returned by a tool",
});

export const USE_FOOTNOTE =
  "This shows what was in the run's context, not why a decision was made.";

/** One item's use, from `knowledge.items.usage`. */
export function usageModel(answer, { now, page, harness }) {
  const note = text(answer?.note);
  const people = listOf(answer?.hidden).includes("people")
    ? "Runs about a person are left out."
    : null;
  if (answer?.recorded !== true) {
    return { state: "not-recorded", words: "Not recorded.", note, people, uses: [], older: [] };
  }
  const run = (id) => ({ id, href: withInspect(page, `${harness}/run/${id}`) });
  const runs = listOf(answer.runs);
  const last = whenModel(answer.lastUsedAt, now);
  return {
    state: runs.length === 0 ? "none" : "used",
    words:
      runs.length === 0
        ? "No use on record."
        : `Used in ${counted(runs.length, "run", "runs")}${last === null ? "" : `, last ${last.text}`}.`,
    note,
    people,
    uses: listOf(answer.uses).map((use) => ({
      ...run(String(use?.run ?? "")),
      when: whenModel(use?.at, now),
      how: own(VIA_WORDS, use?.via) ?? VIA_WORDS.tool,
      version: use?.version === undefined ? null : `version ${use.version}`,
      flag:
        use?.status === "included"
          ? null
          : use?.status === "warned"
            ? "flagged"
            : "hidden for safety",
    })),
    older: listOf(answer.older).map((id) => run(String(id))),
    decisions: listOf(answer.decisions).map((d) => ({
      id: String(d?.decision ?? ""),
      href: withInspect(page, `${harness}/decision/${String(d?.decision ?? "")}`),
      when: whenModel(d?.at, now),
      run: String(d?.run ?? ""),
    })),
    truncated: answer.truncated === true ? "Only the newest are listed." : null,
  };
}

/** One entry of an item's history, newest first. */
export function historyModel(answer, { now, item = null }) {
  const current = typeof item?.version === "number" ? item.version : null;
  const offers = listOf(item?.operations).some((o) => o?.op === "rollback" && o.supported === true);
  return listOf(answer?.rows)
    .map((row) => {
      const version = typeof row?.version === "number" ? row.version : null;
      const isNow = version !== null && version === current;
      return {
        what:
          version !== null
            ? `Version ${version}${isNow ? ", the current one" : ""}`
            : (own(HISTORY_WORDS, row?.what) ?? plain(row?.what ?? "Changed")),
        when: whenModel(row?.at, now),
        author: row?.author === undefined ? null : authorWords(row.author),
        reason: text(row?.reason),
        body: text(row?.body),
        version,
        rollback: offers && version !== null && !isNow ? version : null,
      };
    })
    .reverse();
}

/** The versions an article can go back to, newest first. */
export function versionsOf(answer, item) {
  const current = typeof item?.version === "number" ? item.version : Number.POSITIVE_INFINITY;
  const found = listOf(answer?.rows)
    .map((row) => row?.version)
    .filter((version) => Number.isSafeInteger(version) && version < current);
  return [...new Set(found)].sort((a, b) => b - a);
}

/** Why Home believes an item, from `knowledge.items.why`. */
export function whyModel(answer, { now, page, harness, can = {} }) {
  // What could not be read is not a no: the button is there, and Home answers it.
  const mayKeep = can === null || can["h.memory.write"] === true;
  const evidence = answer?.evidence ?? {};
  const session = text(answer?.origin?.session);
  const evicts = whenModel(evidence.evictsAt, now, { dayOnly: true });
  const kept = evidence.status === "available" && evicts === null;
  return {
    why: text(answer?.why) ?? "No recorded source.",
    author: authorWords(answer?.author),
    session:
      session === null
        ? null
        : {
            id: session,
            href: withInspect(page, `${harness}/session/${session}`),
            gone: evidence.status === "evicted",
          },
    tools: listOf(answer?.origin?.toolUseIds).map(String),
    sources: listOf(answer?.origin?.sources).map(String),
    evidence:
      evidence.status === "available" && evicts !== null
        ? `This conversation is removed on ${evicts.text}.`
        : kept && session !== null
          ? "This conversation is kept."
          : null,
    keep:
      evidence.status === "available" && evicts !== null && mayKeep
        ? {
            label: "Keep it",
            operation: "knowledge.evidence.keep",
            done: "The conversation is kept.",
          }
        : null,
  };
}

/** Why an item has no text here. */
export function noTextWords(item, { mayRead = true } = {}) {
  if (item?.category === "person") return "This is personal data, so what it says isn't shown.";
  if (item?.ref?.backend === "thredz")
    return "Its text is kept in Thredz. Home only knows its name.";
  if (!mayRead) return "You can see that this exists, not what it says.";
  if (item?.lifecycle === "deleted-restorable") {
    return "This was cleared. Put it back to read it.";
  }
  return "Nothing more is kept of this.";
}

/** Where an item is kept and whose it is, in one line. */
export function placeWords(item) {
  if (item?.ref?.backend === "thredz") return "Kept in Thredz";
  const kind = item?.scope?.kind;
  if (kind === "session") return "Kept here, for one conversation";
  if (kind === "tenant") {
    const id = text(item.scope.id);
    return id === null ? "Kept here, for a customer" : `Kept here, for the customer ${id}`;
  }
  return kind === "shared" ? "Shared by another harness" : "Kept in this harness's folder";
}

// ---------------------------------------------------------------------------
// The Memory list
// ---------------------------------------------------------------------------

export const PAGE_ROWS = 50;
const TAG_MAX = 64;
const ALL_STATES = "all";

export const NO_FILTERS = Object.freeze({
  type: null,
  status: "live",
  scope: null,
  backend: null,
  tag: null,
});

/** The address's filters. A value no list has is dropped, never sent. */
export function filtersOf(query) {
  const known = (name, table) => (own(table, query?.[name]) === undefined ? null : query[name]);
  const tag = text(query?.tag)?.trim() ?? "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a tag holds none, and Home says so
  const tagFits = tag !== "" && tag.length <= TAG_MAX && !/[\u0000-\u001f\u007f]/.test(tag);
  const status = query?.status;
  return {
    type: known("type", STORE_WORDS),
    status:
      status === ALL_STATES || own(LIFECYCLE_WORDS, status) !== undefined
        ? status
        : NO_FILTERS.status,
    scope: known("scope", SCOPE_WORDS),
    backend: known("backend", BACKEND_WORDS),
    tag: tagFits ? tag : null,
  };
}

/** What the address holds of them: nothing for what a list starts with. */
export const addressOf = (filters) =>
  Object.entries(filters).filter(([name, value]) => value !== null && value !== NO_FILTERS[name]);

/** What the list asks Home for. */
export const listQuery = (filters, cursor) => ({
  ...Object.fromEntries(
    Object.entries(filters).filter(
      ([name, value]) => value !== null && !(name === "status" && value === ALL_STATES),
    ),
  ),
  limit: String(PAGE_ROWS),
  ...(text(cursor) !== null ? { cursor } : {}),
});

/** The line above the list: which states it holds. */
export function statesShown(filters) {
  if (filters.status === ALL_STATES) return "Everything is shown, also what isn't in use any more.";
  const [word] = LIFECYCLE_WORDS[filters.status];
  return filters.status === "live"
    ? "Only what is in use is shown."
    : `Only these are shown: ${word.toLowerCase()}.`;
}

// ---------------------------------------------------------------------------
// The Summary
// ---------------------------------------------------------------------------

/** The Summary, from `knowledge.summary`. */
export function summaryModel(answer, { now, harness, page }) {
  const stores = answer?.stores ?? {};
  const known = Object.keys(STORE_WORDS)
    .filter((store) => Number.isSafeInteger(stores[store]) && stores[store] > 0)
    .map((store) => ({
      words: counted(
        stores[store],
        storeWord(store).toLowerCase(),
        storeWord(store, 2).toLowerCase(),
      ),
      // Everything of its kind is counted, so everything of its kind is what the link shows.
      href: `${hrefHarness(harness, "knowledge", "memory")}?type=${store}&status=${ALL_STATES}`,
    }));
  const asOf = whenModel(answer?.freshness?.asOf, now);
  const built = answer?.freshness?.from === "index";
  const saved = answer?.savedHere;
  const items = listOf(saved?.items);
  const since = whenModel(saved?.since, now, { dayOnly: true });
  const notes = listOf(answer?.notes)
    .map((n) => text(n?.message))
    .filter((n) => n !== null);
  const truncated = text(answer?.truncated?.reason);
  return {
    known,
    backends: listOf(answer?.backends)
      .map((b) => text(b?.message))
      .filter((m) => m !== null),
    search: built
      ? `Up to date${asOf === null ? "" : `, ${asOf.text}`}.`
      : "Being brought up to date. Lists are current.",
    usageRecorded: answer?.usageRecorded === true,
    saved:
      items.length === 0
        ? null
        : {
            words: `${counted(items.length, "article was", "articles were")} saved here${
              since === null ? "" : ` since ${since.text}`
            }, while Thredz could not be reached. The harness doesn't read ${
              items.length === 1 ? "it" : "them"
            }.`,
            rows: items.map((item) => ({
              item,
              ...rowModel(item, { now, harness, page }),
              action: actionsOf(item, harness).find((a) => a.kind === "save-to-thredz") ?? null,
            })),
          },
    notes,
    truncated:
      truncated === null ? null : { words: truncated, command: text(answer.truncated.verb) },
    // Of what is kept there Home holds only the names it has seen.
    inThredz: listOf(answer?.backends).some((b) => b?.backend === "thredz"),
  };
}

export const NOT_RECORDED_YET =
  "Which runs used what isn't recorded yet. Rebuild this harness with this version of CrewHaus, then run it.";

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * A snippet in pieces, each marked or not. A range that is out of order, out of bounds or over
 * another is left out, so the pieces always join to the whole text.
 */
export function highlighted(source, ranges) {
  const whole = String(source ?? "");
  const out = [];
  let at = 0;
  for (const range of listOf(ranges)) {
    const [from, to] = Array.isArray(range) ? range : [];
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) continue;
    if (from < at || to <= from || to > whole.length) continue;
    if (from > at) out.push({ text: whole.slice(at, from), mark: false });
    out.push({ text: whole.slice(from, to), mark: true });
    at = to;
  }
  if (at < whole.length) out.push({ text: whole.slice(at), mark: false });
  return out;
}

/** Where a result opens. Three kinds have no inspector, and open the page that lists them. */
function hitHref(hit) {
  const harness = text(hit?.source?.harness);
  const page = own({ criterion: "criteria", grader: "graders", dataset: "datasets" }, hit?.kind);
  if (harness !== null && page !== undefined) return hrefHarness(harness, "quality", page);
  const href = text(hit?.href);
  return href?.startsWith("/#/") === true ? href.slice(1) : null;
}

const severalOf = (kind) => storeWord(kind, 2).toLowerCase();

/** One page of results, from `search.query` for one harness. */
export function searchModel(answer, { now, harness }) {
  const coverage = answer?.coverage ?? {};
  const kinds = listOf(coverage.kinds);
  // Two kinds can share a word (a conversation and its summary), so words are compared.
  const all = new Set([...Object.keys(STORE_WORDS), ...Object.keys(FOUND_WORDS)].map(severalOf));
  const total = Number.isSafeInteger(answer?.total) ? answer.total : 0;
  const words = new Set(kinds.map(severalOf));
  const namesOnly = listOf(coverage.namesOnly).includes(harness);
  return {
    total: `${counted(total, "result", "results")}.`,
    covered: [
      kinds.length === 0
        ? null
        : words.size >= all.size
          ? "Everything this harness keeps was searched."
          : `Searched: ${[...words].join(", ")}.`,
      namesOnly ? "Search is still being built here. Names are searchable now." : null,
      coverage.thredz === "off"
        ? "Names kept in Thredz are not searched."
        : coverage.thredz === "cached"
          ? "Thredz: names only, as Home last saw them."
          : coverage.thredz === "live"
            ? "Thredz: names only."
            : null,
    ].filter((line) => line !== null),
    hits: listOf(answer?.items).map((hit) => ({
      kind: storeWord(hit?.kind),
      title: text(hit?.title) ?? `${storeWord(hit?.kind)} without a title`,
      href: hitHref(hit),
      snippet: highlighted(hit?.snippet?.text ?? "", hit?.snippet?.highlights),
      source: [
        text(hit?.source?.harnessName),
        storeWord(hit?.kind),
        hit?.source?.backend === "thredz" ? "Thredz" : null,
      ]
        .filter((part) => part !== null)
        .join(" · "),
      when: whenModel(hit?.updatedAt, now),
      stale: hit?.freshness?.stale === true,
    })),
    next: text(answer?.next),
    kinds: Object.entries(answer?.facets?.kind ?? {})
      .filter(([, count]) => Number.isSafeInteger(count) && count > 0)
      .map(([kind, count]) => ({ kind, words: `${storeWord(kind, 2)} (${count})` })),
    empty: answer?.empty ?? null,
    truncated: text(answer?.truncated?.reason),
  };
}

/** What a search can be narrowed with, and what each does. */
export const SEARCH_HELP = Object.freeze([
  ["type:fact", "only facts"],
  ["#billing", "only what has this tag"],
  ["since:7d", "only what changed in the last 7 days"],
  ["status:archived", "only what is archived"],
]);

// ---------------------------------------------------------------------------
// Use across a harness
// ---------------------------------------------------------------------------

export const USED_ROWS = 20;
/** What the Usage page covers, said above every list on it. */
export const USAGE_COVERS =
  "This shows what was in a run's context, not why it decided something. For things kept in Thredz, only what a run recalled on its own is counted, not what an agent looked up there. Runs from before Home recorded this don't show.";

/** The three questions, in the order the page asks them. */
export const USED_LISTS = Object.freeze([
  { used: "most", title: "Used most", empty: "No run on record used anything yet." },
  {
    used: "idle",
    title: "No use in 30 days",
    empty: "Everything here was used, or written, in the last 30 days.",
  },
  {
    used: "older",
    title: "Used an earlier version",
    empty:
      "No run on record used an earlier version. Only articles record which version a run saw.",
  },
]);

/** One row of one of them. */
export function usedRow(item, { now, harness, page }) {
  const row = rowModel(item, { now, harness, page });
  const usage = item?.usage ?? {};
  const older = Number.isSafeInteger(usage.older) ? usage.older : 0;
  const last = whenModel(usage.lastUsedAt, now);
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    href: row.usedHref,
    use: capital(row.use),
    last,
    older: older === 0 ? null : `${counted(older, "run", "runs")} saw an earlier version`,
  };
}

// ---------------------------------------------------------------------------
// Thredz
// ---------------------------------------------------------------------------

/** What a Thredz workspace holds. */
export const THREDZ_OBJECT_WORDS = Object.freeze({
  article: "Articles",
  space: "Spaces",
  record: "Records",
  schema: "Record types",
  goal: "Goals",
  task: "Tasks",
  view: "Saved views",
  dashboard: "Dashboards",
  listener: "Listeners",
  webhook: "Webhooks",
  connector: "Links between things",
  activity: "Activity",
  credential: "Keys",
  message: "Messages",
});

/** One key a harness uses with Thredz, from `knowledge.thredz.status`. Never its value. */
export function identityModel(view) {
  const identity = String(view?.identity ?? "");
  const role = identity.startsWith("role:") ? identity.slice("role:".length) : null;
  const source = text(view?.source);
  return {
    name: role === null ? "The crew's key" : `Role ${role}`,
    space: text(view?.space) === null ? "No space is set" : `Space ${view.space}`,
    source: source === null ? "No key was found" : `Read from: ${source}`,
    reachable: view?.reachable === true,
    reach: view?.reachable === true ? "Reachable" : "Not reachable",
    note: text(view?.note),
    objects: listOf(view?.objects).map((o) => ({
      object: own(THREDZ_OBJECT_WORDS, o?.object) ?? plain(o?.object ?? "Something else"),
      read: o?.read === true ? "Yes" : "No",
      write: o?.write === true ? "Yes" : "No",
      reason: text(o?.reason) ?? "",
    })),
  };
}

export const leftOutWords = (count) =>
  Number.isSafeInteger(count) && count > 0
    ? `${counted(count, "more key is", "more keys are")} named in the spec and not looked at here.`
    : null;
