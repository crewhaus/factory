/**
 * Getting a view ready for the masker of the head that shows it.
 *
 * That masker hides a value under a credential's key, and one it knows by its shape or by the
 * word in front of it. {@link beforeMask} reads each text of the view for the rest: a value
 * under a credential's name or after its flag inside a text, one split by a character nobody
 * sees, and one that the layout or the escapes of a JSON text keep from the masker.
 *
 * A text is read in more than one way: for its quoted names and flags, as the JSON it holds, and
 * by the masker, as it stands, without its layout and one string at a time. Each reading answers
 * with the stretches of the text it hides ({@link Edit}), never with a text of its own. All of
 * them are taken out together, so what one reading hides is hidden whatever the others make of
 * the text. The rest of it stays as it came, but for its invisible characters, a carriage return
 * included.
 */
import { defineOwn, maskedKeys } from "@crewhaus/harness-supervisor/masked-keys";
import { isSecretFlag, withoutUnseen } from "@crewhaus/harness-supervisor/unseen";

/** How {@link beforeMask} recognises a secret's key, and what replaces its value. */
export type BeforeMaskOptions = {
  readonly isSecretName: (name: string) => boolean;
  readonly redacted: string;
  /**
   * The masker that runs next, for one text. It writes `***` or `«NAME»` in place of each value
   * it takes out and leaves the rest as it is. A text it changes in another way is hidden whole.
   */
  readonly mask: (text: string) => string;
  /**
   * Whether a string keeps its controls and format characters unless something is hidden in the
   * text without them, here or by the masker: legitimate text (a line ending, a joined emoji, a
   * direction mark) is served as it was. Absent, they are taken out of every string.
   */
  readonly keepsUnseen?: boolean;
};

/** A view is walked only this deep. */
const VIEW_DEPTH = 256;

/** What a subtree past the walk's depth cap becomes: never the subtree itself. */
export const TOO_DEEP_MARKER = "[too deep to show]";

// ---------------------------------------------------------------------------
// The stretches a reading hides
// ---------------------------------------------------------------------------

/** A stretch of a text and what stands in its place. In a list they are in order and apart. */
type Edit = { readonly start: number; readonly end: number; readonly text: string };

const NONE: readonly Edit[] = [];

/** `s` with its edits made. */
function edited(s: string, edits: readonly Edit[]): string {
  let out = "";
  let from = 0;
  for (const { start, end, text } of edits) {
    out += s.slice(from, start) + text;
    from = end;
  }
  return out + s.slice(from);
}

/**
 * Add `next`, which begins no earlier than the last of `edits`: two that overlap become one, and
 * so do two that fill the same empty value.
 */
function add(edits: Edit[], next: Edit): void {
  const last = edits.at(-1);
  if (last === undefined || (next.start >= last.end && next.end > last.start)) edits.push(next);
  else if (next.end > last.end) {
    const text = last.text === next.text ? last.text : last.text + next.text;
    edits[edits.length - 1] = { start: last.start, end: next.end, text };
  }
}

/** What two readings hide in one text. */
function either(a: readonly Edit[], b: readonly Edit[]): readonly Edit[] {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out: Edit[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    // The one that begins first, and of two that begin together the longer one.
    if (y === undefined || (x !== undefined && (x.start - y.start || y.end - x.end) <= 0)) {
      add(out, x as Edit);
      i += 1;
    } else {
      add(out, y);
      j += 1;
    }
  }
  return out;
}

/**
 * The edits `first` of a text, and the edits `second` of what they make of it, as edits of the
 * text. One of `second` that meets a mark of `first` takes its place too.
 */
function inTurn(first: readonly Edit[], second: readonly Edit[]): readonly Edit[] {
  if (first.length === 0) return second;
  const out: Edit[] = [];
  let i = 0;
  // How many characters the edits of `first` taken so far have added.
  let added = 0;
  const take = (): Edit => {
    const edit = first[i] as Edit;
    i += 1;
    added += edit.text.length - (edit.end - edit.start);
    return edit;
  };
  /** Where the mark of the next one of `first` begins and ends in what it makes of the text. */
  const markStart = (): number => (first[i]?.start ?? Number.POSITIVE_INFINITY) + added;
  const markEnd = (): number => markStart() + (first[i]?.text.length ?? 0);
  for (const next of second) {
    while (markEnd() <= next.start) out.push(take());
    let start = next.start - added;
    let end = next.end - added;
    while (markStart() < next.end) {
      const met = take();
      start = Math.min(start, met.start);
      end = Math.max(met.end, next.end - added);
    }
    add(out, { start, end, text: next.text });
  }
  while (i < first.length) out.push(take());
  return out;
}

/**
 * What the masker writes in place of a value: `***`, or the name of the variable whose value it
 * is, as `«NAME»`. A name may hold another variable's value.
 */
const MARK_RE = /\*{3,}|«(?:[^\s"'\\«»]|«[^\s"'\\«»]{1,256}»){1,256}»/g;

/**
 * The stretches of `s` that `marks` stand for, given the `pieces` in front of, between and after
 * them, or `undefined` when `s` is not made of those pieces. A piece may stand inside a value
 * too. Wherever it is found, what is shown of `s` is then what the masker shows. A mark `s` has
 * already is no edit.
 */
function placed(
  s: string,
  pieces: readonly string[],
  marks: readonly string[],
): readonly Edit[] | undefined {
  const edits: Edit[] = [];
  let at = 0;
  for (const [i, piece] of pieces.entries()) {
    const start = i < marks.length ? s.indexOf(piece, at) : s.length - piece.length;
    // The first one begins the text, and the last one ends it.
    if (start < at || (i === 0 && start > 0) || !s.startsWith(piece, start)) return undefined;
    const text = marks[i - 1];
    if (text !== undefined && s.slice(at, start) !== text)
      edits.push({ start: at, end: start, text });
    at = start + piece.length;
  }
  return edits;
}

/**
 * What the masker takes out of a text as it stands, as edits of `seen`: the text itself, or the
 * text without its invisible characters.
 */
function maskedIn(s: string, { mask, redacted }: BeforeMaskOptions, seen = s): readonly Edit[] {
  const answer = mask(s);
  if (answer === s) return NONE;
  const masked = seen === s ? answer : withoutUnseen(answer);
  const pieces: string[] = [];
  const marks: string[] = [];
  let from = 0;
  for (const match of masked.matchAll(MARK_RE)) {
    pieces.push(masked.slice(from, match.index));
    marks.push(match[0]);
    from = match.index + match[0].length;
  }
  pieces.push(masked.slice(from));
  const asWritten = placed(seen, pieces, marks);
  if (asWritten !== undefined) return asWritten;
  // The masker may write one space where any space stood in front of a value.
  const words = pieces.map((piece, i) => (i < marks.length ? piece.trimEnd() : piece));
  const spaced = marks.map((mark, i) => (pieces[i] as string).slice(words[i]?.length) + mark);
  return placed(seen, words, spaced) ?? [{ start: 0, end: seen.length, text: redacted }];
}

/**
 * What the masker takes out of a text that reads `says`, as edits of `seen`, that text without its
 * invisible characters: what it finds without them, and what it finds only while they are there.
 */
function maskedAs(says: string, seen: string, options: BeforeMaskOptions): readonly Edit[] {
  const found = maskedIn(seen, options);
  return says === seen ? found : either(found, maskedIn(says, options, seen));
}

/**
 * The edits `hidden` of a text with what `masked`, a reading by the masker, takes out of it: read
 * as it is, and with those edits made. A value that is hidden may stand in the masker's way, or be
 * what it knows the next one by.
 */
function withMasked(
  s: string,
  hidden: readonly Edit[],
  masked: (text: string) => readonly Edit[],
): readonly Edit[] {
  const found = either(hidden, masked(s));
  if (hidden.length === 0) return found;
  return either(found, inTurn(hidden, masked(edited(s, hidden))));
}

// ---------------------------------------------------------------------------
// Quoted names and flags, in any text
// ---------------------------------------------------------------------------

// A name is read in the text itself, in a JSON text one of its strings holds, and so on three
// texts deep. The quotes there are written with 0, 1, 3 and 7 backslashes, an escape in a
// quoted name with 1, 2, 4 and 8, and one between two strings with 1, 2 and 4.

/** A character written as its JSON escape, at each of those depths. */
const ESCAPED = "\\\\{1,8}(?:u[0-9A-Fa-f]{4}|[bfr])";
const ESCAPED_ALL_RE = new RegExp(ESCAPED, "g");

/**
 * The space around a separator: any run of it as it is, with up to 1,000 written as their JSON
 * escape in between, as the line breaks of a pretty-printed text are inside a JSON string. A
 * group is repeated a bounded number of times on purpose: past some hundred thousand turns the
 * regex engine gives up, and a search that gave up answers as one that found nothing.
 */
const SPACE = "\\s*(?:\\\\{1,4}(?:[nrt]|u00(?:0[9AaDd]|20))\\s*){0,1000}";

/**
 * A quoted name or flag, at each of those depths, and the quote that opens the value after it:
 * `"name":"` in an object, `"--flag","` in a list, or either with its quotes escaped. It begins
 * at the quote in front of the name, and how many backslashes that one has is asked after a
 * match, so a name is read once however many there are.
 */
const QUOTED_NAME_RE = new RegExp(
  `"((?:[A-Za-z0-9_.-]|${ESCAPED}){1,128})(\\\\{0,7})"${SPACE}([:,])${SPACE}\\2"`,
  "g",
);
/** What follows a quoted text that is an object's key. */
const COLON_NEXT_RE = new RegExp(`${SPACE}:`, "y");

/** A quoted name as it reads: its escapes written out, without invisible characters. */
function quotedName(quoted: string): string {
  if (!quoted.includes("\\")) return quoted;
  return withoutUnseen(
    quoted.replace(ESCAPED_ALL_RE, (written) =>
      written.at(-5) === "u" ? String.fromCharCode(Number.parseInt(written.slice(-4), 16)) : "",
    ),
  );
}

/**
 * Where the quoted value that starts at `from` ends: the start of the first quote whose
 * `escapes` backslashes are its own and not the value's, or -1 when the text ends before.
 * `already`: how many backslashes stand before `from`, for a value that began in another string.
 */
function quotedValueEnd(s: string, from: number, escapes: number, already = 0): number {
  for (let at = s.indexOf('"', from); at !== -1; at = s.indexOf('"', at + 1)) {
    let before = 0;
    while (at - before - 1 >= from && s[at - before - 1] === "\\") before += 1;
    if (at - before === from) before += already;
    // A backslash of the value is written as this many of them.
    if (before % (2 * (escapes + 1)) === escapes) return Math.max(from, at - escapes);
  }
  return -1;
}

/**
 * Whether the quoted value that starts at `from` is `redacted` already and nothing else: its
 * own quote follows, or that of a string around it, which ends a value cut short in it.
 */
function replacedAt(s: string, from: number, escapes: number, redacted: string): boolean {
  if (!s.startsWith(redacted, from)) return false;
  const end = from + redacted.length;
  let at = end;
  while (s[at] === "\\") at += 1;
  return s[at] === '"' && at - end <= escapes;
}

/** An escaped line break, tab or space at the end of a text, at each of those depths. */
const ESCAPED_SPACE_END_RE = /\\{1,4}(?:[nrt]|u00(?:0[9AaDd]|20))$/;

/** Where the space that ends at `at` begins, read as {@link SPACE} reads it. */
function spaceStart(s: string, at: number): number {
  let end = at;
  for (;;) {
    const from = end;
    while (end > 0 && /\s/.test(s[end - 1] as string)) end -= 1;
    const escaped = ESCAPED_SPACE_END_RE.exec(s.slice(Math.max(0, end - 9), end));
    if (escaped !== null) end -= escaped[0].length;
    if (end === from) return end;
  }
}

/** Whether what stands at `at` is the value of an object's quoted key. */
function followsKey(s: string, at: number): boolean {
  const colon = spaceStart(s, at) - 1;
  return s[colon] === ":" && s[spaceStart(s, colon) - 1] === '"';
}

/**
 * In any text, the quoted value after a quoted secret's name (`after` is `":"`), or after a
 * quoted secret's flag in a list (`","`), whatever its length and whether or not the text is
 * (whole) JSON: a value is everything to the next quote at the name's own escape depth, or to
 * the end of a text cut short. A value can be cut short with more text after it: a secret's name
 * or flag quoted less deep than the value is outside it, so its own value is hidden whole too.
 * Only a quoted value right there is read; a list or an object is {@link recordsIn}'s, and so is
 * what is quoted deeper than {@link QUOTED_NAME_RE} reads. The depth of each value the text ends
 * inside of is added to `cut`.
 */
function quotedIn(
  s: string,
  options: BeforeMaskOptions,
  after: ":" | ",",
  cut: Set<number>,
): readonly Edit[] {
  if (!s.includes('"')) return NONE;
  const edits: Edit[] = [];
  // Where the last value that is hidden ends, and how many backslashes its quotes have.
  let from = 0;
  let depth = 0;
  QUOTED_NAME_RE.lastIndex = 0;
  for (;;) {
    const match = QUOTED_NAME_RE.exec(s);
    if (match === null) return edits;
    const quoted = match[1] as string;
    const written = match[2] as string;
    const escapes = written.length;
    const inList = match[3] === ",";
    const begins = match.index - escapes;
    const valueAt = match.index + match[0].length;
    QUOTED_NAME_RE.lastIndex = match.index + 1;
    // The quote in front of a name is written like the one after it.
    if (!s.startsWith(written, begins)) continue;
    // In a value that is hidden already, only what is quoted less deep than that value is
    // read, names and flags alike: the value was cut short there, and what follows is not its.
    // So is one whose value begins just where that value ends.
    const inside = valueAt <= from;
    if (inside ? escapes >= depth : inList !== (after === ",")) continue;
    const secret = inList
      ? /^[-\\]/.test(quoted) && isSecretFlag(quotedName(quoted), options.isSecretName)
      : options.isSecretName(quotedName(quoted));
    if (!secret || replacedAt(s, valueAt, escapes, options.redacted)) continue;
    const close = quotedValueEnd(s, valueAt, escapes);
    if (inList && close !== -1 && (s[begins - 1] === "\\" || followsKey(s, begins))) {
      // `"flag": "--api-key", "next": …`: what follows the comma is the object's next key.
      // Only both sides together say so: a line may read `args: "--api-key", "…"`, and a list
      // cut inside its value may go on in the middle of a key. A flag whose first quote is
      // deeper than its last one is the end of a longer string, so it is a value too.
      COLON_NEXT_RE.lastIndex = close + escapes + 1;
      if (COLON_NEXT_RE.test(s)) continue;
    }
    if (close === -1) cut.add(escapes);
    const end = close === -1 ? s.length : close;
    if (inside) {
      // Its start is hidden already; the rest of it goes the same way.
      if (end <= from) continue;
      edits.push({ ...(edits.pop() as Edit), end });
    } else {
      edits.push({ start: valueAt, end, text: options.redacted });
      // What is hidden is read again, for a name less deep than it. The element after a flag
      // may be a flag too, so there its opening quote is read as well.
      QUOTED_NAME_RE.lastIndex = inList ? valueAt - escapes - 1 : valueAt;
    }
    from = end;
    depth = escapes;
  }
}

/**
 * What the strings read so far left open. One text may be recorded as many strings, the lines of a
 * file or the pieces of a stream, so what is open goes on in the strings after it.
 */
type OpenValues = {
  /**
   * The secrets' values that they ended inside of: the backslashes of the quote that ends each,
   * and how many backslashes the last of those strings ends in.
   */
  readonly inside: Map<number, number>;
  /** The secret's name or flag that the last of them ended right behind, when it did. */
  awaited?: AwaitedValue;
};

/**
 * A value that has not begun: `"password":` ends one string, and the next holds the value. How many
 * backslashes the quotes of the name have, what stands behind it, and whether it is a flag that may
 * be an object's value (`"flag": "--api-key",`), where a key may follow.
 */
type AwaitedValue = {
  readonly escapes: number;
  readonly after: ":" | ",";
  readonly isValue: boolean;
};

const noneOpen = (): OpenValues => ({ inside: new Map() });

/** `open` one text further in or out, each depth of quotes changed by `turn`; `turn` may drop one. */
function openAt(
  { inside, awaited }: OpenValues,
  turn: (escapes: number, already: number) => readonly [number, number] | undefined,
): OpenValues {
  const out = noneOpen();
  for (const [escapes, already] of inside) {
    const turned = turn(escapes, already);
    if (turned !== undefined) out.inside.set(...turned);
  }
  const quote = awaited === undefined ? undefined : turn(awaited.escapes, 0);
  if (awaited !== undefined && quote !== undefined) out.awaited = { ...awaited, escapes: quote[0] };
  return out;
}

/** What `open` holds now, instead of what it held. */
function reopen(open: OpenValues, now: OpenValues): void {
  open.inside.clear();
  for (const [escapes, already] of now.inside) open.inside.set(escapes, already);
  open.awaited = now.awaited;
}

/** A quoted name or flag at the end of a text; see {@link QUOTED_NAME_RE}. */
const LAST_NAME_RE = new RegExp(`"((?:[A-Za-z0-9_.-]|${ESCAPED}){1,128})(\\\\{0,7})"$`);
/** So many characters hold such a name, a few of them written as escapes. */
const LAST_NAME_MAX = 512;

/** The value a text leaves to the string after it, when it ends right behind a secret's name or flag. */
function awaitedAfter(s: string, { isSecretName }: BeforeMaskOptions): AwaitedValue | undefined {
  const end = spaceStart(s, s.length);
  const after = s[end - 1];
  if (after !== ":" && after !== ",") return undefined;
  const nameEnd = spaceStart(s, end - 1);
  if (s[nameEnd - 1] !== '"') return undefined;
  const name = LAST_NAME_RE.exec(s.slice(Math.max(0, nameEnd - LAST_NAME_MAX), nameEnd));
  if (name === null) return undefined;
  const written = name[2] as string;
  const begins = nameEnd - name[0].length - written.length;
  // The quote in front of a name is written like the one after it.
  if (!s.startsWith(written, begins)) return undefined;
  const reads = quotedName(name[1] as string);
  const secret = after === "," ? isSecretFlag(reads, isSecretName) : isSecretName(reads);
  if (!secret) return undefined;
  return { escapes: written.length, after, isValue: after === "," && followsKey(s, begins) };
}

const SPACE_RE = new RegExp(SPACE, "y");
/** A value without quotes: a word, up to the next space or separator. */
const PLAIN_VALUE_RE = /[^\s"[\]{},]+/y;

/**
 * Where the value that is awaited stands in `s`, with `cut` when the text ends inside of it;
 * `"later"` when `s` is nothing but space, and `undefined` when it holds no such value: another
 * kind of quote, a list or an object, or an object's next key.
 */
function awaitedIn(
  s: string,
  { escapes, after, isValue }: AwaitedValue,
): { readonly start: number; readonly end: number; readonly cut: boolean } | "later" | undefined {
  SPACE_RE.lastIndex = 0;
  SPACE_RE.test(s);
  const at = SPACE_RE.lastIndex;
  if (at === s.length) return "later";
  if (s.startsWith(`${"\\".repeat(escapes)}"`, at)) {
    const start = at + escapes + 1;
    const close = quotedValueEnd(s, start, escapes);
    if (close === -1) return { start, end: s.length, cut: true };
    COLON_NEXT_RE.lastIndex = close + escapes + 1;
    if (isValue && COLON_NEXT_RE.test(s)) return undefined;
    return { start, end: close, cut: false };
  }
  PLAIN_VALUE_RE.lastIndex = at;
  if (after === "," || !PLAIN_VALUE_RE.test(s)) return undefined;
  return { start: at, end: PLAIN_VALUE_RE.lastIndex, cut: false };
}

/**
 * What the quoted names and flags of a text hide in it: the names first, then the flags in what
 * is left, and what the text still holds of the `open` values, which are brought up to date.
 */
function namedIn(s: string, options: BeforeMaskOptions, open: OpenValues): readonly Edit[] {
  const cut = new Set<number>();
  const names = quotedIn(s, options, ":", cut);
  const named = edited(s, names);
  const flags = quotedIn(named, options, ",", cut);
  const edits = inTurn(names, flags);
  let last = 0;
  while (s[s.length - 1 - last] === "\\") last += 1;
  let end = 0;
  let begun: Edit | undefined;
  const { inside, awaited } = open;
  if (inside.size > 0 || awaited !== undefined) {
    const read = edited(named, flags);
    for (const [escapes, already] of inside) {
      const close = quotedValueEnd(read, 0, escapes, already);
      if (close === -1) inside.set(escapes, last === s.length ? already + last : last);
      else inside.delete(escapes);
      end = Math.max(end, close === -1 ? read.length : close);
    }
    const value = awaited === undefined ? undefined : awaitedIn(read, awaited);
    if (value !== "later") open.awaited = undefined;
    if (value !== undefined && value !== "later" && end === 0) {
      if (value.cut) cut.add((awaited as AwaitedValue).escapes);
      begun = { start: value.start, end: value.end, text: options.redacted };
    }
  }
  for (const escapes of cut) inside.set(escapes, last);
  if (inside.size === 0) open.awaited = awaitedAfter(s, options) ?? open.awaited;
  if (begun !== undefined) return inTurn(edits, [begun]);
  return end === 0 ? edits : inTurn(edits, [{ start: 0, end, text: options.redacted }]);
}

// ---------------------------------------------------------------------------
// The JSON a text holds
// ---------------------------------------------------------------------------

function looksLikeJsonText(s: string): boolean {
  const t = s.trimStart();
  return t.startsWith("{") || t.startsWith("[");
}

/** An escape JSON has. */
const ESCAPE = '\\\\(?:u([0-9A-Fa-f]{4})|(["\\\\/bfnrt]))';
const ESCAPE_RE = new RegExp(ESCAPE, "g");
const ESCAPE_HERE_RE = new RegExp(ESCAPE, "y");
const ESCAPE_READS: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** The character an escape stands for, from its hex digits or its letter. */
function escapeReads(code: string | undefined, letter: string): string {
  return code === undefined
    ? (ESCAPE_READS[letter] ?? letter)
    : String.fromCharCode(Number.parseInt(code, 16));
}

/** An escape as it reads, unless a JSON string cannot do without it. */
function neededEscape(code: string | undefined, letter: string): string {
  const c = escapeReads(code, letter);
  return /["\\\n\t]/.test(c) ? JSON.stringify(c).slice(1, -1) : c;
}

/**
 * What a JSON string reads as, from what stands between its quotes. With `reads`, what `reads`
 * makes of each of its escapes. A backslash that begins none stays.
 */
function unquoted(body: string, reads = escapeReads): string {
  if (!body.includes("\\")) return body;
  return body.replace(ESCAPE_RE, (_, code: string | undefined, letter: string) =>
    reads(code, letter),
  );
}

/**
 * The edits of `seen` as edits of `body`: each stretch where it is written there, and each mark as
 * a string holds it. `seen` is what {@link unquoted} makes of `body` with the same `reads`, without
 * its invisible characters and, when `body` is a whole text, without the space between its parts.
 */
function inBody(
  body: string,
  seen: string,
  edits: readonly Edit[],
  reads = escapeReads,
): readonly Edit[] {
  if (edits.length === 0) return NONE;
  const out: Edit[] = [];
  // Where the character of `body` that is read last begins and ends, and how many of `seen` are
  // read by then. One that is no part of `seen` is passed over.
  let start = 0;
  let end = 0;
  let read = 0;
  const readTo = (count: number): void => {
    while (read < count && end < body.length) {
      start = end;
      end += 1;
      let c = body[start] as string;
      ESCAPE_HERE_RE.lastIndex = start;
      const written = c === "\\" ? ESCAPE_HERE_RE.exec(body) : null;
      if (written !== null) {
        end = start + written[0].length;
        c = reads(written[1], written[2] as string);
      }
      if (seen.startsWith(c, read)) read += c.length;
    }
  };
  for (const edit of edits) {
    readTo(edit.start);
    const empty = edit.start === edit.end;
    if (!empty) readTo(edit.start + 1);
    const from = empty ? end : start;
    readTo(edit.end);
    out.push({ start: from, end, text: JSON.stringify(edit.text).slice(1, -1) });
  }
  return out;
}

/** What a JSON text is made of besides space: a quote, a bracket, a separator or a plain value. */
const TOKEN_RE = /["[\]{}:,]|[^\s"[\]{}:,]+/g;

/** A plain value, or the first letter of one, after no more than space. */
const PLAIN_NEXT_RE = /\s*[^\s"[\]{}:,]/y;

/**
 * Where the string of a JSON text that begins in front of `at` ends, or -1. A quote with a
 * plain value right after it ends none: it is one too many inside the string.
 */
function stringEnd(s: string, at: number): number {
  for (let close = quotedValueEnd(s, at, 0); ; close = quotedValueEnd(s, close + 1, 0)) {
    PLAIN_NEXT_RE.lastIndex = close + 1;
    if (close === -1 || !PLAIN_NEXT_RE.test(s)) return close;
  }
}

/** Where the string of a JSON text that begins in front of `at` ends when it has no quote too many. */
function firstQuote(s: string, at: number): number {
  return quotedValueEnd(s, at, 0);
}

/**
 * Whether a text is JSON objects and arrays, one or several in a row, and nothing else. What
 * its strings hold is not judged: one with a raw line break, which JSON does not allow, leaves
 * the text around it to be read, and so does one with a quote too many unless `endOf` is
 * {@link firstQuote}. Asked before any of its strings is read, so each text is read once
 * however deep one lies in another.
 */
function holdsRecords(s: string, endOf = stringEnd): boolean {
  // The brackets that end the lists and objects around the place that is read, innermost last.
  const ends: string[] = [];
  let next: "value" | "key" | "colon" | "comma" = "value";
  for (let at = 0; ; ) {
    TOKEN_RE.lastIndex = at;
    const match = TOKEN_RE.exec(s);
    if (match === null) return ends.length === 0;
    const token = match[0];
    at = match.index + token.length;
    const end = ends.at(-1);
    const closes = token === end;
    const opens = token === "[" || token === "{";
    // What JSON lets stand here, a comma right before a bracket that closes, and for a key
    // whatever may be a value.
    const fits =
      next === "colon"
        ? token === ":"
        : next === "comma"
          ? token === "," || closes
          : opens || (end !== undefined && (closes || !":,]}".includes(token)));
    if (!fits) return false;
    if (token === '"') {
      const close = endOf(s, at);
      if (close === -1) return false;
      at = close + 1;
    }
    if (closes) ends.pop();
    if (opens) ends.push(token === "[" ? "]" : "}");
    if (token === ":" || token === "[" || (closes && ends.length === 0)) next = "value";
    else if (token === "{") next = "key";
    else if (token === ",") next = end === "]" ? "value" : "key";
    else next = next === "key" && !closes ? "colon" : "comma";
  }
}

/**
 * What the masker takes out of a text that {@link holdsRecords} when it reads it without the
 * space between its parts, the escapes its strings can do without and invisible characters. The
 * masker knows some values only by a word a few characters in front of them.
 */
function maskedTightIn(s: string, options: BeforeMaskOptions): readonly Edit[] {
  if (!holdsRecords(s)) return NONE;
  let tight = "";
  for (let at = 0; ; ) {
    TOKEN_RE.lastIndex = at;
    const match = TOKEN_RE.exec(s);
    if (match === null) break;
    at = match.index + match[0].length;
    if (match[0] === '"') at = stringEnd(s, at) + 1;
    tight += s.slice(match.index, at);
  }
  const says = unquoted(tight, neededEscape);
  const seen = withoutUnseen(says);
  return seen === s ? NONE : inBody(s, seen, maskedAs(says, seen, options), neededEscape);
}

// What is known of a list or an object that is being read, as bits. This one tells the two apart.
const LIST = 1;
/** It is, or is inside, the element after a secret's flag: each string in it is hidden. */
const UNDER_FLAG = 2;
/** The element read last is a secret's flag. */
const AFTER_FLAG = 4;

/** What follows the last quote of a string: the name in a key such as `form-data; name="password`. */
function afterQuote(text: string): string {
  return text.slice(text.lastIndexOf('"') + 1);
}

/**
 * What is hidden in a text that {@link holdsRecords}, read in its own order: each value under a
 * secret's name, quoted or not, each string after a secret's flag, and in each other string, a key too, what
 * {@link stringIn} finds and what it holds of the `open` values. `depth` and `again` are
 * {@link hiddenIn}'s. With `asWritten`, each string is read first the way it is written, as any
 * text: there a value's end still differs from a quote too many in it. `asWritten` holds the
 * values such a reading ends inside of.
 */
function recordsIn(
  s: string,
  options: BeforeMaskOptions,
  open: OpenValues,
  depth: number,
  again: boolean,
  asWritten?: OpenValues,
): readonly Edit[] {
  const edits: Edit[] = [];
  const mark = JSON.stringify(options.redacted);
  // The lists and objects around the place that is read, the innermost one last.
  const around: number[] = [];
  // Whether the string that comes next is a key.
  let isKey = false;
  // Whether the last key of the object around the place that is read is a secret's name.
  let secret = false;
  // A list or an object that does, while it is read: where it starts, and how many are around it.
  let hidden: { readonly start: number; readonly around: number } | undefined;
  for (let at = 0; ; ) {
    TOKEN_RE.lastIndex = at;
    const match = TOKEN_RE.exec(s);
    if (match === null) return edits;
    const token = match[0];
    const start = match.index;
    at = start + token.length;
    const known = around.at(-1) ?? 0;
    const inList = (known & LIST) !== 0;
    if (token === ":" || token === ",") {
      isKey = token === "," && !inList;
      continue;
    }
    if (token === "]" || token === "}") {
      around.pop();
      // A value a string in it left to the next one is not to come.
      open.awaited = undefined;
      if (asWritten !== undefined) asWritten.awaited = undefined;
      // A value it leaves out after a name is not to come.
      secret = false;
      if (hidden?.around === around.length) {
        edits.push({ start: hidden.start, end: at, text: mark });
        hidden = undefined;
      }
      continue;
    }
    const isString = token === '"';
    const opens = token === "[" || token === "{";
    const body = isString ? s.slice(at, stringEnd(s, at)) : "";
    const text = isString ? unquoted(body) : token;
    let first = NONE;
    if (isString) at += body.length + 1;
    if (isString && asWritten !== undefined) {
      // No value goes on in a key. One that begins there goes on after it: with a quote too many
      // in a value, its first part may read as a key.
      const goesOn: OpenValues = isKey ? noneOpen() : asWritten;
      first = namedIn(body, options, goesOn);
      for (const [escapes, already] of goesOn.inside) asWritten.inside.set(escapes, already);
    }
    const readString = (goesOn: OpenValues): void => {
      for (const edit of stringIn(body, first, options, goesOn, depth + 1, again)) {
        const from = start + 1;
        edits.push({ start: from + edit.start, end: from + edit.end, text: edit.text });
      }
    };
    // A list or an object where a key belongs is none: what it holds is read all the same.
    if (isKey) secret = !opens && options.isSecretName(afterQuote(withoutUnseen(text)));
    if (isKey && !opens) {
      // A key stands between two parts of a value and is none of them.
      if (hidden === undefined) readString(noneOpen());
      continue;
    }
    const named = secret && token !== "null";
    const underFlag = (known & (UNDER_FLAG | AFTER_FLAG)) !== 0;
    if (inList) {
      const isFlag = isString && isSecretFlag(afterQuote(text), options.isSecretName);
      around[around.length - 1] = (known & ~AFTER_FLAG) | (isFlag ? AFTER_FLAG : 0);
    }
    if (opens) {
      if (named) hidden ??= { start, around: around.length };
      around.push((token === "[" ? LIST : 0) | (underFlag ? UNDER_FLAG : 0));
      isKey = token === "{";
      continue;
    }
    const whole = named || (underFlag && isString);
    // It is read all the same: a value it ends inside of goes on in the strings after it.
    if (isString && (whole || hidden !== undefined)) namedIn(withoutUnseen(text), options, open);
    if (hidden !== undefined) continue;
    if (whole) edits.push({ start, end: at, text: mark });
    else if (isString) readString(open);
  }
}

/**
 * How much longer than itself the marks in a string may be, and by how many characters more. A
 * quote in a mark is escaped once more for each text around it, so many small values deep in
 * texts would make a text many times as long.
 */
const MARKS_MAX = { times: 4, more: 100 };

/**
 * What is hidden in one string of a text, as edits of its `body`. The string is read as what it
 * says, by the masker too: what stands around a value in the text may lead it astray. `first`:
 * what the string hides as it is written. A value cut short takes the rest of it along there, so
 * a string that holds records is read as those alone. One with more marks than {@link MARKS_MAX}
 * allows is hidden whole.
 */
function stringIn(
  body: string,
  first: readonly Edit[],
  options: BeforeMaskOptions,
  open: OpenValues,
  depth: number,
  again: boolean,
): readonly Edit[] {
  const seen = withoutUnseen(unquoted(body));
  const before = first.length > 0 && holdsJson(seen) ? NONE : first;
  const rest = edited(body, before);
  const left = before.length === 0 ? seen : withoutUnseen(unquoted(rest));
  const inside = inBody(rest, left, hiddenIn(left, options, open, depth, again));
  const hidden = withMasked(body, inTurn(before, inside), (text) => {
    const says = unquoted(text);
    const read = withoutUnseen(says);
    return inBody(text, read, maskedAs(says, read, options));
  });
  const marks = hidden.reduce((sum, { text }) => sum + text.length, 0);
  if (marks <= MARKS_MAX.times * body.length + MARKS_MAX.more) return hidden;
  return [{ start: 0, end: body.length, text: options.redacted }];
}

/**
 * How many JSON texts may lie in one another. A quote in the last of them is written with 127
 * backslashes, so no record goes that deep, and past it a text is hidden whole: each level is one
 * more reading of what is in it.
 */
const TEXT_DEPTH = 8;

/** Whether a text is worth reading as JSON, and can be. */
function holdsJson(s: string): boolean {
  return looksLikeJsonText(s) && s.includes('"') && holdsRecords(s);
}

/**
 * What is hidden in a text without invisible characters: what its quoted names and flags hide
 * and, when it holds JSON objects or arrays, each value under a secret's name or after a secret's
 * flag, and what the masker takes out of it without its layout or of one of its strings. A JSON
 * text that lies too deep in others is hidden whole. `open`: the values the strings before it
 * ended inside of; `depth`: how many texts it lies in; `again`: whether one with a quote too many
 * is read in both of the ways it may be meant.
 */
function hiddenIn(
  s: string,
  options: BeforeMaskOptions,
  open: OpenValues,
  depth: number,
  again: boolean,
): readonly Edit[] {
  if (!looksLikeJsonText(s) || !s.includes('"')) return namedIn(s, options, open);
  if (depth > TEXT_DEPTH) {
    // It may end inside of a value too.
    namedIn(s, options, open);
    return [{ start: 0, end: s.length, text: options.redacted }];
  }
  // The values a string ends inside of, as each reads and, with a quote too many, as written.
  let within: OpenValues = noneOpen();
  let asWritten: OpenValues | undefined;
  // What is hidden before the records are read, and the text that leaves.
  const readings: Array<readonly [readonly Edit[], string]> = [];
  if (holdsRecords(s, firstQuote)) {
    // Inside the text a quote has one level of escapes less; one with none is the text's own.
    within = openAt(open, (escapes, already) =>
      escapes > 0 ? [(escapes - 1) / 2, already >> 1] : undefined,
    );
    reopen(open, noneOpen());
    readings.push([NONE, s]);
  } else {
    asWritten = openAt(open, (escapes, already) => (escapes > 0 ? [escapes, already] : undefined));
    // Read as any text first: there a value's end still differs from a quote too many in it.
    // What is hidden so may have cut the text's records apart, or may hold the name or the
    // bracket another value needs, so they are read with it and without it.
    const named = namedIn(s, options, open);
    const left = edited(s, named);
    if (left !== s && holdsRecords(left)) readings.push([named, left]);
    if ((again || readings.length === 0) && holdsRecords(s)) readings.push([NONE, s]);
    if (readings.length === 0) return named;
  }
  let hidden = NONE;
  for (const [first, text] of readings) {
    const reads = openAt(within, (escapes, already) => [escapes, already]);
    // Of two readings only one reads the texts in it both ways, or each level doubles the work.
    const both = again && (first === NONE || readings.length === 1);
    const written =
      asWritten && openAt(asWritten, (escapes, already) => [escapes, already] as const);
    const records = recordsIn(text, options, reads, depth, both, written);
    for (const [escapes, already] of reads.inside) open.inside.set(2 * escapes + 1, 2 * already);
    hidden = either(hidden, inTurn(first, records));
  }
  return withMasked(s, hidden, (text) => maskedTightIn(text, options));
}

// ---------------------------------------------------------------------------
// A view
// ---------------------------------------------------------------------------

/**
 * How many times as long as a string the texts may be, together, that the masker is asked about
 * for it. Each text in a text is read more than once, and one with a quote too many in both of its
 * meanings, so a long text deep in others is many readings of the same characters. A long record in
 * two other texts, all laid out, can come close to it. Quotes too many, Windows line ends, other
 * characters that print nothing or a third text may take it past.
 */
const ASKED_MAX = 20;

/** Thrown when the masker would be asked about more than {@link ASKED_MAX} allows. */
class AskedTooMuch extends Error {}

/**
 * One string of a view made ready, or `redacted` when that takes more questions to the masker
 * than {@link ASKED_MAX} allows. `open`: what the strings before it left open.
 */
function stringReady(s: string, given: BeforeMaskOptions, open = noneOpen()): string {
  // Texts in texts are read in more than one way, and the masker is asked once for each.
  const answers = new Map<string, string>();
  let asked = 0;
  const mask = (text: string): string => {
    // One it has answered counts too: the readings that lead to it are made again all the same.
    asked += text.length;
    if (asked > ASKED_MAX * s.length) throw new AskedTooMuch();
    const answer = answers.get(text) ?? given.mask(text);
    answers.set(text, answer);
    return answer;
  };
  try {
    return readString(s, { ...given, mask }, open);
  } catch (error) {
    if (!(error instanceof AskedTooMuch)) throw error;
    reopen(open, noneOpen());
    return given.redacted;
  }
}

/**
 * One string of a view made ready: without its controls and format characters, and with what is
 * hidden in it taken out, what the masker finds in it as it stands included, since a mark may
 * stand where the masker would look for a name. What it finds only while those characters are
 * there is taken out too. With `keepsUnseen`, the string as it came when nothing is hidden and the
 * masker would not change the text without them.
 */
function readString(s: string, options: BeforeMaskOptions, open: OpenValues): string {
  const seen = withoutUnseen(s);
  const edits = hiddenIn(seen, options, open, 1, true);
  const asItCame = seen === s ? NONE : maskedIn(s, options, seen);
  if (asItCame.length > 0 || edited(seen, edits) !== seen) {
    const all = withMasked(seen, edits, (text) => maskedIn(text, options));
    return edited(seen, either(all, asItCame));
  }
  const keeps = options.keepsUnseen === true && (seen === s || options.mask(seen) === seen);
  return keeps ? s : seen;
}

/**
 * The key a view's `raw` key is written under: `seen`, the key without its invisible
 * characters, when `asSeen` and no other key of `from` (or one written already) has that
 * name; else as it came, so two keys never become one.
 */
function keyOut(
  raw: string,
  seen: string,
  from: object,
  out: Record<string, unknown>,
  asSeen: boolean,
): string {
  if (seen === raw || !asSeen) return raw;
  return Object.hasOwn(from, seen) || Object.hasOwn(out, seen) ? raw : seen;
}

/**
 * Get a view ready for a masker that redacts by key name and by token shape. Every string is
 * read without the invisible characters harness-supervisor's `withoutUnseen` takes out
 * (controls other than newline and tab, format characters, and a variation selector that is
 * part of no emoji or keycap), so a value split by one is whole again when it is matched. In
 * it, the quoted value after a quoted secret's name, or after a quoted secret's flag in a list,
 * is replaced with `redacted` whatever its length (a response body after its headers, a text cut
 * short).
 *
 * In a string that holds JSON objects or arrays and nothing else, so is each value under a
 * secret's name, at any depth, and its keys are read like its other strings. The masker reads
 * such a text in three ways: as it stands, without its layout and the escapes it does not need,
 * and string by string, as each one reads; each time with what is hidden in it and without. What
 * it finds in any of them is replaced where it stands. The rest of the text stays as it came, its
 * layout, its numbers and the order of its keys included. One with a quote too many in a string is
 * read the same way. A value that one string of such a text ends inside of is replaced in the
 * strings after it too, in the text's own order, up to the quote that ends it. A JSON text that
 * lies in eight others becomes `redacted`, and so does a string that would have the masker read
 * more than {@link ASKED_MAX} times its length.
 *
 * In an array, of the view or of a JSON text, every string in the element after a secret's flag
 * (`--api-key`, also when it is split) is replaced too, at any depth inside it. Every string is
 * served without the invisible characters; with `keepsUnseen`, one keeps them unless something
 * in it is hidden here or by the masker. A view's key keeps them when taking them out would make
 * it another key's name, and a key that is a secret's name once they are out has its value
 * replaced. In a key a secret is looked for as in a string, and no two keys become one
 * (`maskedKeys`). A subtree of the view past the walk's depth cap becomes {@link TOO_DEEP_MARKER}.
 * Every key is the output's own property. The head's own masker runs after it, and only then is
 * anything cut short.
 */
export function beforeMask(view: unknown, options: BeforeMaskOptions): unknown {
  // A key is masked here to the end, so that of two that read the same the later one gets the
  // number. One that only loses invisible characters is `keyOut`'s.
  const names = maskedKeys((raw) => {
    const masked = options.mask(stringReady(raw, options));
    return masked === withoutUnseen(raw) ? raw : masked;
  });
  const walk = (value: unknown, depth: number, underFlag: boolean): unknown => {
    if (typeof value === "string") {
      return underFlag ? options.redacted : stringReady(value, options);
    }
    // Past the cap a subtree is never returned as it is: it becomes a fixed marker.
    if (depth > VIEW_DEPTH) {
      return typeof value === "object" && value !== null ? TOO_DEEP_MARKER : value;
    }
    if (Array.isArray(value)) {
      // The strings of a list may be the lines of one text, as in a JSON text's list.
      const open = noneOpen();
      return value.map((item, i) => {
        const hidden = underFlag || isSecretFlag(value[i - 1], options.isSecretName);
        if (typeof item !== "string") return walk(item, depth + 1, hidden);
        if (!hidden) return stringReady(item, options, open);
        // It is read all the same: a value it ends inside of goes on in the strings after it.
        namedIn(withoutUnseen(item), options, open);
        return options.redacted;
      });
    }
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      const nameOf = names(value, out);
      for (const [raw, item] of Object.entries(value)) {
        const seen = withoutUnseen(raw);
        const masked = nameOf(raw);
        const key =
          masked === raw ? keyOut(raw, seen, value, out, options.keepsUnseen !== true) : masked;
        // A secret's name split by an unseen character is a secret's name, and so is one that
        // was masked itself: the masker reads the key it is given, so its value is replaced here.
        const split =
          key !== seen && options.isSecretName(seen) && item !== null && item !== undefined;
        defineOwn(out, key, split ? options.redacted : walk(item, depth + 1, underFlag));
      }
      return out;
    }
    return value;
  };
  return walk(view, 0, false);
}
