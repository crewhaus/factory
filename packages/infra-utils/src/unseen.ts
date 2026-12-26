/**
 * The characters a reader never sees, as two sets with two jobs.
 *
 * {@link UNSEEN_SOURCE} is the terminal's set: what is taken out of, or escaped in, a string
 * before it is printed. {@link withoutUnseen} takes out the masker's: what is not there when
 * a secret is looked for in a text, so a value or a name with one of these inside is still
 * found whole. harness-supervisor's env scrubber, run-inspect's maskers and spec-patch's differ
 * read the same one, and ask the same two questions of a name: {@link isSecretField} and
 * {@link isSecretFlag}.
 *
 * This module imports nothing, so a reader that needs only the set loads only the set.
 */

/**
 * The characters a reader never sees and a terminal may act on: C0 controls other than
 * newline and tab, DEL, C1 controls, the format characters (`\p{Cf}`: bidirectional
 * overrides and isolates, zero-width marks, tag characters), the line and paragraph
 * separators, and every other default-ignorable code point (the combining grapheme
 * joiner U+034F, the Hangul fillers, the variation selectors outside U+FE00-U+FE0F).
 * The variation selectors U+FE00-U+FE0F stay: an emoji presentation selector is an
 * ordinary part of a name.
 */
export const UNSEEN_SOURCE =
  "[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\p{Cf}\\p{Zl}\\p{Zp}]|(?![\\uFE00-\\uFE0F])\\p{Default_Ignorable_Code_Point}";

// Everything below but the pictograph pattern goes without the `u` flag on purpose. With it,
// Bun takes some code units that are no surrogate pair (one from U+D800 or U+F800 up, then
// one from U+FC00 up) for one character and finds neither, and a lookbehind sees half of an
// emoji beyond U+FFFF. Every text a server scrubs is asked about, often by one scrubber after
// another, so no character costs a callback, whichever ones a text is made of.

/** The variation selectors an emoji or a keycap may hold. */
const SELECTORS = "\\uFE00-\\uFE0F";
/** What {@link UNSEEN_SOURCE} names up to U+FFFF. A test compares this, and the pairs below,
 *  with {@link UNSEEN_SOURCE} at every code point. */
const UNSEEN_UNITS =
  "\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u00AD\\u034F\\u0600-\\u0605\\u061C\\u06DD\\u070F\\u0890\\u0891\\u08E2\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u206F\\u3164\\uFEFF\\uFFA0\\uFFF0-\\uFFFB";
/** What it names beyond U+FFFF, and the first halves of those pairs. */
const UNSEEN_PAIRS =
  "\\uD804[\\uDCBD\\uDCCD]|\\uD80D[\\uDC30-\\uDC3F]|\\uD82F[\\uDCA0-\\uDCA3]|\\uD834[\\uDD73-\\uDD7A]|[\\uDB40-\\uDB43][\\uDC00-\\uDFFF]";
const UNSEEN_LEADS = "\\uD804\\uD80D\\uD82F\\uD834\\uDB40-\\uDB43";

/** Finds something in every well-formed text that may hold one of the set: one class of
 *  characters, by far the cheapest search. */
const MAY_HOLD_RE = new RegExp(`[${UNSEEN_UNITS}${UNSEEN_LEADS}${SELECTORS}]`);
const UNSEEN_RE = new RegExp(`[${UNSEEN_UNITS}]|${UNSEEN_PAIRS}`, "g");
const SELECTOR_RE = new RegExp(`[${SELECTORS}]`);
const PICTOGRAPH_RE = /^\p{Extended_Pictographic}$/u;

/** `text` without each half of a surrogate pair standing alone; every pair stays. */
function withoutLoneHalves(text: string): string {
  let out = "";
  let from = 0;
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    const next = text.charCodeAt(at + 1);
    if (unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      at += 1;
      continue;
    }
    out += text.slice(from, at);
    from = at + 1;
  }
  return out + text.slice(from);
}

/**
 * `text`, which is well formed, without each variation selector that is no part of what is
 * drawn: one that stands neither after an emoji (`❤` then U+FE0F) nor before the keycap mark
 * U+20E3.
 */
function withoutLooseSelectors(text: string): string {
  let out = "";
  let from = 0;
  // Each character found before a selector, and whether it is an emoji.
  const emoji = new Map<number, boolean>();
  for (let at = text.search(SELECTOR_RE); at !== -1 && at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit < 0xfe00 || unit > 0xfe0f || text.charCodeAt(at + 1) === 0x20e3) continue;
    const before = text.charCodeAt(at - 1);
    const isLowHalf = before >= 0xdc00 && before <= 0xdfff;
    const base = isLowHalf ? (text.codePointAt(at - 2) as number) : before;
    let drawn = emoji.get(base);
    if (drawn === undefined) {
      drawn = at > 0 && PICTOGRAPH_RE.test(String.fromCodePoint(base));
      emoji.set(base, drawn);
    }
    if (drawn) continue;
    out += text.slice(from, at);
    from = at + 1;
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * `text` as a secret is looked for in it: without the characters {@link UNSEEN_SOURCE}
 * names, without half of a surrogate pair standing alone, and without a variation selector
 * U+FE00-U+FE0F that is not part of what is drawn. An emoji and a keycap keep theirs.
 *
 * A lone half is no character, and two of them brought together are one: every lone half is
 * taken out before the set is, so taking characters out never makes a new one, and what is
 * left holds none of the set. Used to look for a secret, never to decide what a terminal
 * shows. Newline and tab stay, so this never joins two lines.
 */
export function withoutUnseen(text: string): string {
  const wellFormed = text.isWellFormed();
  if (wellFormed && !MAY_HOLD_RE.test(text)) return text;
  const paired = wellFormed ? text : withoutLoneHalves(text);
  return withoutLooseSelectors(paired.replace(UNSEEN_RE, ""));
}

/** Whether `text` holds a character {@link withoutUnseen} takes out. */
export function holdsUnseen(text: string): boolean {
  return withoutUnseen(text) !== text;
}

/**
 * Whether a value under `name` is a secret, whatever it looks like. The name is read without its
 * invisible characters, so a split one is the same name.
 */
export function isSecretField(name: string, isSecretName: (name: string) => boolean): boolean {
  return isSecretName(withoutUnseen(name));
}

/** A `--flag` / `-f`, and its name. */
const FLAG_RE = /^--?([A-Za-z][A-Za-z0-9_-]*)$/;

/**
 * Whether an argument list's `element` is a flag with a secret's name (`--api-key`), read
 * without its invisible characters. The element after one is the secret.
 */
export function isSecretFlag(element: unknown, isSecretName: (name: string) => boolean): boolean {
  if (typeof element !== "string") return false;
  const name = FLAG_RE.exec(withoutUnseen(element))?.[1];
  return name !== undefined && isSecretName(name);
}
