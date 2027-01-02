/**
 * Unsent prose survives a reload: what someone typed into a comment, an
 * issue or a wiki article is kept in THIS TAB's `sessionStorage` until it is
 * sent or cleared.
 *
 * Only prose. A field that can hold a secret is never stashed: a password
 * input, anything marked `data-secret`, and anything whose `autocomplete`
 * names a credential ({@link canStash}). The spec editor's JSON pane is not
 * wired here at all, because a person can paste a key into it. A value over
 * {@link DRAFT_CAP_BYTES} is refused rather than truncated, and every storage
 * call is wrapped: a private window or a full quota loses the draft, never
 * the page.
 *
 * A draft belongs to who typed it, and is shown to nobody else. The tab shows
 * none until it knows who is signed in ({@link keepDraftsFor}), and again from
 * the moment a sign-in is asked for ({@link waitForPerson}). When somebody else
 * is signed in, or nobody is, every draft in it goes.
 *
 * Until it is known who is here, what is typed waits in the page itself: the app
 * asks again until Home says. On a page that was somebody's until their session
 * ended, it is theirs and goes to the storage at once.
 */

/** Every draft key starts with this. */
export const DRAFT_PREFIX = "hangar.draft.";
/** The largest draft kept, in UTF-8 bytes. */
export const DRAFT_CAP_BYTES = 64 * 1024;

/** Who the drafts of this tab were typed by. Not a draft itself. */
const DRAFTS_OF = "hangar.drafts-of";

/**
 * Who is signed in, as the identity check last said it: `null` is nobody, and `undefined` is
 * not known, which it is until the first check answers.
 */
let person;
/** The last person this page was for, while it is not known who it is for now. */
let before;
/** Somebody has signed in since, and Home has not said who. */
let handedOver = false;
/** A sign-in was asked for on a page nobody knows whose it was: what is on it is nobody's. */
let nobodys = false;
/** What was typed while that was not known, by its key. An empty text clears the draft. */
const unclaimed = new Map();
/** What fields that were bound meanwhile do once it is. */
const waiting = new Set();

/** `autocomplete` tokens that name a credential. Any `cc-*` token counts too. */
const CREDENTIAL_TOKENS = new Set(["current-password", "new-password", "one-time-code"]);

/** The storage key for a field on a route. */
export function draftKey(route, field) {
  return `${DRAFT_PREFIX}${String(route ?? "")}.${String(field ?? "")}`;
}

function attr(field, name) {
  if (field && typeof field.getAttribute === "function") {
    const value = field.getAttribute(name);
    if (value !== null) return String(value);
  }
  return null;
}

/**
 * Whether a field's text may be kept. `field` is an element, or a plain
 * `{ type, autocomplete, dataset }` record in a test. Pure.
 */
export function canStash(field) {
  if (field === null || field === undefined || typeof field !== "object") return false;
  const type = String(attr(field, "type") ?? field.type ?? "").toLowerCase();
  if (type === "password") return false;
  if (attr(field, "data-secret") !== null) return false;
  if (field.dataset && typeof field.dataset === "object" && "secret" in field.dataset) return false;
  const auto = String(attr(field, "autocomplete") ?? field.autocomplete ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== "");
  if (auto.some((token) => CREDENTIAL_TOKENS.has(token) || token.startsWith("cc-"))) return false;
  return true;
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

function storageOf(opts) {
  if (opts && opts.storage !== undefined) return opts.storage;
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Keep `value` under `key`, for who is signed in. `opts.field` is checked with {@link canStash};
 * `opts.storage` replaces `sessionStorage` in a test. Returns `{ ok, reason }`; an empty value
 * clears the draft. While it is not known who is signed in, the text goes to who the page was
 * for, or waits in this page when that is not known either.
 */
export function stash(key, value, opts = {}) {
  if (opts.field !== undefined && !canStash(opts.field)) return { ok: false, reason: "secret" };
  const text = String(value ?? "");
  const fits = byteLength(text) <= DRAFT_CAP_BYTES;
  const verdict = fits ? { ok: true, reason: null } : { ok: false, reason: "too-large" };
  if (person === null || nobodys) return { ok: false, reason: "nobody" };
  const owner = person ?? (handedOver ? undefined : before);
  const storage = storageOf(opts);
  const wait = () => {
    unclaimed.set(key, fits ? text : "");
    return verdict;
  };
  if (owner === undefined) return wait();
  if (storage === null) return { ok: false, reason: "no-storage" };
  try {
    if (person === undefined && storage.getItem(DRAFTS_OF) !== owner) return wait();
    if (text === "" || !fits) storage.removeItem(key);
    else storage.setItem(key, text);
    return verdict;
  } catch {
    return { ok: false, reason: "storage-failed" };
  }
}

/** The kept draft, for the person who typed it and is known to be here; or null. */
export function restore(key, opts = {}) {
  const storage = storageOf(opts);
  if (storage === null || typeof person !== "string") return null;
  try {
    if (storage.getItem(DRAFTS_OF) !== person) return null;
    const value = storage.getItem(key);
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

/** Forget a draft (after it was sent). */
export function clearDraft(key, opts = {}) {
  stash(key, "", opts);
}

/**
 * A sign-in was asked for: from now on nobody knows who is here, so no draft is shown and none
 * is deleted. When it was not known before either, what is typed on the page is nobody's: it
 * is kept for no one, and the page is not for whoever comes ({@link keepDraftsFor}).
 */
export function waitForPerson() {
  if (person === undefined && (before === undefined || handedOver)) {
    nobodys = true;
    unclaimed.clear();
  }
  if (typeof person === "string") before = person;
  person = undefined;
}

/** Somebody signed in. Until Home says who, what is typed waits and is in no one's storage. */
export function somebodySignedIn() {
  if (person === undefined) handedOver = true;
}

/** Whether something typed waits in this page, and would be lost with it. */
export const draftsWaiting = () => [...unclaimed.values()].some((text) => text !== "");

/**
 * Keep this tab's drafts for `who`, the id of whoever is signed in now; `null` is nobody. What
 * anyone else typed goes, and so does what nobody can say who typed. Only an identity check that
 * answered calls it: one that failed leaves every draft where it is, and shows none.
 *
 * Answers whether the page on screen is not this person's: it was drawn for, or typed on by,
 * somebody else, or by nobody knows who. The app loads it again then.
 */
export function keepDraftsFor(who, opts = {}) {
  const last = typeof person === "string" ? person : before;
  const others = who !== null && (nobodys || (last !== undefined && last !== who));
  // What was typed on a page while it changed hands was typed by who it was for until then.
  if (who === null || others) unclaimed.clear();
  person = who;
  before = undefined;
  handedOver = false;
  nobodys = false;
  const storage = storageOf(opts);
  try {
    if (storage !== null && (who === null || storage.getItem(DRAFTS_OF) !== who)) {
      const names = Array.from({ length: storage.length }, (_, i) => storage.key(i));
      for (const name of names) if (name?.startsWith(DRAFT_PREFIX)) storage.removeItem(name);
      if (who === null) storage.removeItem(DRAFTS_OF);
      else storage.setItem(DRAFTS_OF, who);
    }
  } catch {
    // no storage to read, so nothing of anyone's is in it
  }
  for (const [key, text] of unclaimed) stash(key, text, opts);
  unclaimed.clear();
  const bound = [...waiting];
  waiting.clear();
  for (const take of bound) take();
  return others;
}

/**
 * A draft of something that has versions (a wiki article) keeps the version
 * it was typed against, so restoring it can never pass it off as an edit of
 * a newer one. Encoded as one JSON string; an empty body encodes as "" so
 * {@link stash} clears it.
 */
export function encodeVersioned(base, body) {
  const text = String(body ?? "");
  if (text === "") return "";
  const version = Number.isInteger(base) && base >= 0 ? base : 0;
  return JSON.stringify({ v: 1, base: version, body: text });
}

/** `{ base, body }` from {@link encodeVersioned}, or null for anything else
 *  — a plain-text draft has no version, so it is never adopted as one. */
export function decodeVersioned(text) {
  if (typeof text !== "string" || text === "") return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || parsed.v !== 1) return null;
  if (!Number.isInteger(parsed.base) || parsed.base < 0) return null;
  if (typeof parsed.body !== "string" || parsed.body === "") return null;
  return { base: parsed.base, body: parsed.body };
}

/**
 * Keep a field's text as it is typed. Returns `{ clear, kept }`: `clear()`
 * once the text has been sent, and the draft that was kept, if any. A field
 * that may hold a secret is left alone.
 *
 * Plain prose (no `opts.base`) goes straight back into an empty field.
 * With `opts.base` — a function returning the version the text is being
 * typed against — each stash carries that version, `kept` is
 * `{ base, body }`, and nothing is put back: the caller decides, because
 * only it knows whether the thing changed since.
 *
 * A field bound before it is known who is signed in has no `kept`. Once it is
 * known, one that is still empty takes its draft; with `opts.base`, `opts.late`
 * is given it instead, while nobody has typed in the field.
 */
export function bindDraft(field, key, opts = {}) {
  if (!canStash(field)) return { clear: () => {}, kept: null };
  const versioned = typeof opts.base === "function";
  const read = () => {
    const raw = restore(key);
    return versioned ? decodeVersioned(raw) : raw;
  };
  const empty = () => String(field.value ?? "") === "";
  const kept = read();
  if (!versioned && kept !== null && empty()) field.value = kept;
  let typed = false;
  if (person === undefined) {
    waiting.add(() => {
      const late = (versioned ? !typed : empty()) ? read() : null;
      if (late === null) return;
      if (versioned) opts.late?.(late);
      else field.value = late;
    });
  }
  field.addEventListener("input", () => {
    typed = true;
    stash(key, versioned ? encodeVersioned(opts.base(), field.value) : field.value, { field });
  });
  return { clear: () => clearDraft(key), kept };
}

/**
 * Whether a part of a page holds something a person is in the middle of: focus inside it, or a
 * typed value in one of its fields. It is never replaced under them. Pure over
 * the nodes it is given.
 */
export function holdsDraft(
  node,
  active = typeof document === "undefined" ? null : document.activeElement,
) {
  if (node === null || node === undefined) return false;
  if (
    active !== null &&
    active !== undefined &&
    typeof node.contains === "function" &&
    node.contains(active)
  ) {
    return true;
  }
  const fields =
    typeof node.querySelectorAll === "function"
      ? [...node.querySelectorAll("input, textarea")]
      : [];
  return fields.some((field) => field.type !== "hidden" && String(field.value ?? "") !== "");
}
