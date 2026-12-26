/**
 * What the two readers of a document served as text share (`mask-document` and `mask-lines`): the
 * names and flags a value is hidden by, the values that are shown under one, what stands in a hidden
 * value's place, and the lines of a text.
 */
import { isSecretField, isSecretFlag } from "@crewhaus/run-inspect";
import { REDACTED_VALUE, isCredentialKey } from "@crewhaus/spec-patch";

/** A `$UPPER_SNAKE` env REFERENCE — a name, not a value; safe to show. */
const ENV_REF_VALUE_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;

/**
 * The same reference as a compiled bundle renders it, with nothing or an empty text behind it for a
 * variable that is not set, and the end of what it stands in — still a name, not a value. Built from parts so this file carries no
 * literal member access.
 */
const RUNTIME_ENV_VALUE_RE = new RegExp(
  `^${["process", "env"].join("\\.")}(?:\\.[A-Za-z_]\\w*|\\[(?:"[A-Za-z_]\\w*"|'[A-Za-z_]\\w*')\\])(?: ?(?:\\?\\?|\\|\\|) ?(?:""|''))?[\\s,;}\\])]*$`,
);

/**
 * Spec keys that LOOK credential-shaped to `isCredentialKey` (which matches a
 * trailing `Key`/`Token`/`Secret`/`Password`) but carry no secret.
 *
 * `sessionKey` selects a channel's session-routing MODE — `thread` | `channel`
 * | `user` — a routing decision that a person reads in the spec view.
 *
 * Keep this list tiny and evidence-driven: what stands under a name on it is
 * shown, so only a name that never holds a credential belongs here.
 */
const NON_CREDENTIAL_SPEC_KEYS: ReadonlySet<string> = new Set(["sessionKey"]);

/**
 * Redaction placeholder, YAML-QUOTED.
 *
 * `[redacted]` unquoted is a flow SEQUENCE — a bare `botToken: [redacted]`
 * re-parses as a one-item list, so the masked document no longer has the
 * shape the original did. Quoting keeps a redacted scalar a scalar.
 */
export const REDACTED_YAML_SCALAR = `"${REDACTED_VALUE}"`;
/** What stands in the place of a comment beside a hidden value: it may name the value too. */
export const REDACTED_COMMENT = `# ${REDACTED_VALUE}`;

/** `name` without the quotes at its ends, and without a bracket, a comma or a `:` too many there. */
function bare(name: string): string {
  let start = 0;
  let end = name.length;
  while (start < end && /["'\s{}[\],:]/.test(name.charAt(start))) start += 1;
  while (end > start && /["'\s{}[\],:]/.test(name.charAt(end - 1))) end -= 1;
  return name.slice(start, end);
}

/** Whether the value under `name` is hidden. The question `maskDeep` asks, but for this list. */
export const hidesUnder = (name: string): boolean => {
  const read = bare(name);
  // The last part of a dotted name (`routing.sessionKey`) is the field.
  const field = bare(read.slice(read.lastIndexOf(".") + 1));
  return !NON_CREDENTIAL_SPEC_KEYS.has(field) && isSecretField(read, isCredentialKey);
};
/** Whether the element after `element` in a list is hidden. The question `maskDeep` asks. */
export const hidesAfter = (element: string): boolean =>
  isSecretFlag(bare(element), isCredentialKey);

/**
 * Whether a value that would be hidden is the name of a variable, which is shown. `isPlain`: it is
 * written without quotes, so it may also be the name as a program reads it. The whole value has to
 * be the name: whatever else stands there is no name.
 */
export const isReference = (value: string, isPlain: boolean): boolean => {
  const read = value.trim();
  return ENV_REF_VALUE_RE.test(read) || (isPlain && RUNTIME_ENV_VALUE_RE.test(read));
};

/** Where each line of a text begins, and the end of the text. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  starts.push(text.length + 1);
  return starts;
}

/** The last place in `starts`, which is in order, that is not behind `at`. */
export function lastUpTo(starts: readonly number[], at: number): number {
  let low = 0;
  let high = starts.length;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if ((starts[middle] as number) <= at) low = middle;
    else high = middle;
  }
  return low;
}

/** A line without its end, and the first one without a byte order mark, and where it begins in the text. */
export type Line = { readonly body: string; readonly from: number };

export function lineAt(text: string, starts: readonly number[], i: number): Line {
  const from = (starts[i] as number) + (i === 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0);
  let to = (starts[i + 1] as number) - 1;
  while (to > from && text.charCodeAt(to - 1) === 0x0d) to -= 1;
  return { body: text.slice(from, to), from };
}

const SPACES_RE = /[ \t]*/y;
/** Where the space that begins at `at` ends. */
export function afterSpace(body: string, at: number): number {
  SPACES_RE.lastIndex = at;
  SPACES_RE.test(body);
  return SPACES_RE.lastIndex;
}

/** Where what a line says begins: behind its indentation and the dashes of the lists it is an item of. */
export function afterDashes(body: string, from = 0): number {
  let at = afterSpace(body, from);
  while (body[at] === "-" && /^[ \t]?$/.test(body.charAt(at + 1))) at = afterSpace(body, at + 1);
  return at;
}

/** Where the string that begins with the quote at `at` ends, behind its other quote, or -1. */
export function quoteEnd(body: string, at: number): number {
  const quote = body[at] as string;
  if (quote === "'") return body.indexOf(quote, at + 1) + 1 || -1;
  for (let end = at + 1; end < body.length; end += 1) {
    if (body[end] === "\\") end += 1;
    else if (body[end] === quote) return end + 1;
  }
  return -1;
}

/** The characters of a word that may be a name or a flag, or an escape: of a character, or another. */
const PIECE_RE =
  /[^ \t\r\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000"'`{}[\](),;:=<>|&!?*#%@/.+~^$\\]+|\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2}))|\\./g;
/**
 * What stands between a name or a flag and its value: the signs that close it (a quote, also one that
 * JSON wrote in a text, or Markdown's `**`), and a colon, a `=` or a comma.
 */
const TO_VALUE_RE = /[\\"'`*_)\]]*[ \t]*[:=,]?[ \t]*/y;
const NAMES_VALUE_RE = /[\\"'`*_)\]]*[ \t]*[:=]/y;
/** The first sign of a line that is none of those in front of a name that is all a comment says, as in `# ? env`. */
const SAYS_RE = /[^#\s?"'-]|$/;
const ONLY_BEHIND_RE = /["']?[ \t]*(?:#|$)/y;

/**
 * Where the value of the first credential's name or flag of a line begins, or `undefined` when the
 * line names none. Every word of the line is read, whatever stands around it, but for the name of a
 * variable (`$API_KEY`). With `asEntry`, a name counts only with a colon or a `=` behind it, or when
 * the line says nothing else.
 */
export function namedAt(body: string, asEntry = false): number | undefined {
  let word = "";
  let start = 0;
  let end = 0;
  // Looked for once, however many names the line has.
  let says: number | undefined;
  const isName = (): boolean => {
    if (!hidesUnder(word.replace(/^-+/, ""))) return false;
    if (/\$\{?$/.test(body.slice(Math.max(0, start - 2), start))) return false;
    if (!asEntry || hidesAfter(word)) return true;
    NAMES_VALUE_RE.lastIndex = ONLY_BEHIND_RE.lastIndex = end;
    if (NAMES_VALUE_RE.test(body)) return true;
    if (!ONLY_BEHIND_RE.test(body)) return false;
    says ??= body.search(SAYS_RE);
    return start <= says;
  };
  const valueAt = (): number => {
    TO_VALUE_RE.lastIndex = end;
    TO_VALUE_RE.test(body);
    return TO_VALUE_RE.lastIndex;
  };
  for (const m of body.matchAll(PIECE_RE)) {
    const code = m[1] ?? m[2];
    const isEscape = m[0].startsWith("\\");
    const isPart = !isEscape || code !== undefined;
    if (m.index > end || !isPart) {
      if (isName()) return valueAt();
      word = "";
      start = m.index;
    }
    if (isPart) {
      word += code === undefined ? m[0] : String.fromCharCode(Number.parseInt(code, 16));
      end = m.index + m[0].length;
    }
  }
  return isName() ? valueAt() : undefined;
}
