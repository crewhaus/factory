/**
 * What a person may see of a free text (a transcript, a log line, a tool's input, a spec): the
 * text with the credentials found in it replaced by `***`. Home, `crewhaus runs inspect` and
 * `crewhaus inbox` mask a text with this one function, and so does `crewhaus approvals` where it
 * previews what a rule would cover and shows a request for settings.
 *
 * It reads what `maskCredentialTokens` reads (tokens by their shape, and long opaque tokens behind
 * a word such as `key:`) and three things that need more than a shape: the credentials in a URL,
 * a long opaque value behind a name in camel or snake case (`botToken`, `SIGNING_SECRET`), and the
 * value behind a command-line flag that names a credential. Each is read in the text as it came
 * and all are masked at once, so what one of them hides is still a name, a scheme or a word to
 * the others.
 *
 * The text may be JSON, or hold JSON up to three texts deep: a character is read as it is and as
 * JSON writers escape it, and only what is masked changes.
 */
import { withoutUnseen } from "@crewhaus/infra-utils/unseen";
import {
  CREDENTIAL_WORDS,
  type Stretch,
  isCredentialKey,
  maskStretches,
  opaqueAfter,
  tokenStretches,
} from "./redact";

/** Mask the credentials in one free text. Text that holds none comes back as it came. */
export function maskText(text: string): string {
  return maskStretches(text, credentialStretches(text));
}

/**
 * Mask only the tokens known by their shape: `maskCredentialTokens`, which also finds one with a
 * character inside that a reader never sees. The package exports it under that name.
 */
export function maskTokens(text: string): string {
  return maskStretches(text, foundUnseen(text, tokenStretches));
}

/**
 * What `find` finds in `text`, as it came and as a reader reads it: with its escapes read
 * ({@link WRITTEN_RE}) and without the characters a reader never sees (`withoutUnseen`). Each is
 * given where it stands in `text`, so a credential with such a character inside, as it is or as an
 * escape, is found whole.
 */
function foundUnseen(text: string, find: (text: string) => ReadonlyArray<Stretch>): Stretch[] {
  const own = [...find(text)];
  const { plain, at } = readEscapes(text, WRITTEN_RE, readWritten);
  const seen = withoutUnseen(plain);
  if (seen === text) return own;
  const found = find(seen);
  if (found.length === 0) return own;
  // `seen` is `plain` with characters left out, so each of its characters is the next such one.
  const places = new Uint32Array(seen.length);
  for (let i = 0, from = 0; i < seen.length; i += 1, from += 1) {
    while (plain.charCodeAt(from) !== seen.charCodeAt(i)) from += 1;
    places[i] = from;
  }
  for (const [start, end, ...put] of found) {
    if (end <= start) continue;
    own.push([at(places[start] as number), at((places[end - 1] as number) + 1), ...put]);
  }
  return own;
}

/**
 * Where `maskText` finds a credential, in no order; some may overlap. One with a character inside
 * that a reader never sees is found whole.
 */
export function credentialStretches(text: string): Stretch[] {
  return foundUnseen(text, stretchesIn);
}

function stretchesIn(text: string): Stretch[] {
  const { plain, at } = readEscapes(text);
  const tokens = tokenStretches(text);
  const inToken = insideOne(tokens);
  const found = [
    ...namedStretches(plain),
    ...urlStretches(plain),
    ...flagStretches(plain, (index) => inToken(at(index))),
  ];
  return [...tokens, ...found.map(([start, end]): Stretch => [at(start), at(end)])];
}

/** Whether a place stands in one of the stretches. Asked in order, it goes through them once. */
function insideOne(stretches: ReadonlyArray<Stretch>): (at: number) => boolean {
  const inOrder = [...stretches].sort((a, b) => a[0] - b[0]);
  let next = 0;
  let end = 0;
  return (at) => {
    for (; next < inOrder.length && (inOrder[next] as Stretch)[0] <= at; next += 1) {
      end = Math.max(end, (inOrder[next] as Stretch)[1]);
    }
    return at < end;
  };
}

// ---------------------------------------------------------------------------
// A text without its escapes
// ---------------------------------------------------------------------------

/** What ends a URL or a value: a space, a control character, a quote, a backslash or a bracket. */
const ENDS = String.raw`\s\u0000-\u001f\u007f"'\`<>\\`;
const BRACKETS = String.raw`()[\]{},`;
const ENDS_A_WORD_RE = new RegExp(`[${ENDS}${BRACKETS}]`);

/**
 * A run of backslashes and the escape it ends in, if any: as JSON writes a character that it need
 * not escape. A run is matched whatever stands behind it, so that a long one is read once.
 */
const ESCAPE_RE = /\\+(\/|u[0-9A-Fa-f]{4})?/g;
const readJson = (escaped: string): string | undefined => {
  const char = escaped === "/" ? "/" : String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
  return ENDS_A_WORD_RE.test(char) ? undefined : char;
};

/** The same, with every escape by which JSON and YAML write a character that nobody sees. */
const WRITTEN_RE = /\\+(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[0abefrvNLP])?/g;
/** The character of each escape of one letter. Those of a line break and a tab lay a text out. */
const BY_LETTER: Readonly<Record<string, string>> = {
  "0": "\u0000",
  a: "\u0007",
  b: "\b",
  e: "\u001b",
  f: "\f",
  r: "\r",
  v: "\v",
  N: "\u0085",
  L: "\u2028",
  P: "\u2029",
};
const readWritten = (escaped: string): string | undefined => {
  const code = Number.parseInt(escaped.slice(1), 16);
  if (code > 0x10ffff) return undefined;
  const char = BY_LETTER[escaped] ?? String.fromCodePoint(code);
  return withoutUnseen(char) === "" || !ENDS_A_WORD_RE.test(char) ? char : undefined;
};

/**
 * `text` as it reads once the escapes that `escapes` finds are read, and where each of its
 * characters is written. `read` gives the character of one. The escape of a character that ends a
 * word stays, and its backslash ends the word too.
 */
function readEscapes(
  text: string,
  escapes: RegExp = ESCAPE_RE,
  read: (escaped: string) => string | undefined = readJson,
): { plain: string; at: (index: number) => number } {
  let plain = "";
  let from = 0;
  let places: Uint32Array | undefined;
  const keep = (to: number): void => {
    if (places !== undefined) {
      for (let i = from; i < to; i += 1) places[plain.length + i - from] = i;
    }
    plain += text.slice(from, to);
  };
  for (const { 0: written, 1: escaped, index } of text.matchAll(escapes)) {
    const char = escaped === undefined ? undefined : read(escaped);
    if (char === undefined) continue;
    places ??= new Uint32Array(text.length + 1);
    keep(index);
    places.fill(index, plain.length, plain.length + char.length);
    plain += char;
    from = index + written.length;
  }
  if (places === undefined) return { plain: text, at: (index) => index };
  keep(text.length);
  places[plain.length] = text.length;
  const where = places;
  return { plain, at: (index) => where[index] as number };
}

// ---------------------------------------------------------------------------
// A long opaque value behind a name in camel or snake case
// ---------------------------------------------------------------------------

/**
 * A name whose last word begins inside another word: `signingSecret`, `SLACK_SIGNING_SECRET`,
 * `bot-token`. What stands in front of that word decides. The capital of `botToken` is
 * load-bearing: `monkey` must NOT match, so a word right after a letter or a digit has to begin
 * with one. After `_` or `-` its case is free.
 */
const NAME_WORD_RE = new RegExp(CREDENTIAL_WORDS, "gi");
const SNAKE_PLURAL_RE = /[sS]?/y;
const CAMEL_PLURAL_RE = /s?/y;

function namedStretches(text: string): Stretch[] {
  const found: Stretch[] = [];
  let masked = 0;
  NAME_WORD_RE.lastIndex = 0;
  for (let m = NAME_WORD_RE.exec(text); m !== null; m = NAME_WORD_RE.exec(text)) {
    // `secret` and `token` may share a letter, so the search goes on one character further.
    NAME_WORD_RE.lastIndex = m.index + 1;
    const before = text.charAt(m.index - 1);
    const snake = /[_-]/.test(before);
    if (!snake && !(/[a-z0-9]/.test(before) && /^[A-Z][a-z]+$/.test(m[0]))) continue;
    const plural = snake ? SNAKE_PLURAL_RE : CAMEL_PLURAL_RE;
    const value = opaqueAfter(text, m.index + m[0].length, masked, plural);
    if (value === undefined) continue;
    found.push(value);
    masked = value[1];
  }
  return found;
}

// ---------------------------------------------------------------------------
// The value behind a credential flag
// ---------------------------------------------------------------------------

/**
 * `--api-key", "<value>"`: an argv pair rendered as TEXT.
 *
 * A reader that walks a list carries a credential flag forward onto the next element, which
 * covers the parsed shape. But the same `args` list is also served as spec text (the raw
 * browser, a spec view, a diff), and there the pair is just characters.
 *
 * The flag NAMES the value a credential, so its shape is irrelevant: an 8-character key is still
 * a key. The match ends where the value begins, behind its quote (`'…'`, `$'…'`). The search is for
 * the word that ends the flag's name, and {@link FLAG_START_RE} then looks in front of it, so a long
 * run of dashes is read once.
 */
const QUOTE = String.raw`(?:\\{0,7}["']|\\{1,7}u002[27])?`;
const FLAG_WORD_RE = new RegExp(
  String.raw`(?:${CREDENTIAL_WORDS}|auth)${QUOTE}(?:[,:=\s]|\\{1,7}[nrt]){1,4}(?:\$(?='))?${QUOTE}`,
  "gi",
);
const FLAG_VALUE_RE = /[A-Za-z0-9+/_.-]{8,}/y;

/** A flag's last dash in front of that word and what may stand between the two, at most so long. */
const FLAG_START_RE = /-\w*$/;
const FLAG_START_MAX = 33;

/**
 * A word that begins with a letter or a digit, up to its last dash and beyond: how a token goes on
 * (`sk-proj-…`), where a flag begins with a dash. The letter of an escape (`\n`) and the end of a
 * colour code are no part of it.
 */
const TOKEN_BEFORE_RE = /(?:^|[^\w\\[;-]|\\(?:[bfnrt]|u[0-9A-Fa-f]{4}))\w[\w-]*$/;

/**
 * The value after each credential flag. What stands after one may be the next flag or name of the
 * line (`--no-auth --api-key=<value>`), with a value of its own, so the text is read on from where
 * the value begins. The end of a token (`sk-…-key`) names a value only with a `:` or `=` behind it:
 * the word on the next line is no value of it.
 */
function flagStretches(text: string, inToken: (at: number) => boolean): Stretch[] {
  const found: Stretch[] = [];
  for (const match of text.matchAll(FLAG_WORD_RE)) {
    const before = text.slice(Math.max(0, match.index - FLAG_START_MAX), match.index);
    if (!FLAG_START_RE.test(before)) continue;
    if (inToken(match.index) && TOKEN_BEFORE_RE.test(before) && !/[:=]/.test(match[0])) continue;
    const at = match.index + match[0].length;
    FLAG_VALUE_RE.lastIndex = at;
    if (FLAG_VALUE_RE.test(text)) found.push([at, FLAG_VALUE_RE.lastIndex]);
  }
  return found;
}

// ---------------------------------------------------------------------------
// The credentials in a URL
// ---------------------------------------------------------------------------

/** The scheme in front of a `://` is at most 32 characters; no real one is. */
const URL_SCHEME_RE = /[a-z][a-z0-9+.-]{0,31}$/i;
const URL_SCHEME_MAX = 32;
const URL_CHARS_RE = new RegExp(`[^${ENDS}${BRACKETS}]+`, "y");

/**
 * `user:password@`, up to the last `@` in front of a URL's path, query and fragment. A bracket or a
 * comma ends a URL in a text, but a password may hold one: not right behind what may be a port. A
 * user name holds none, unless it is the name of a variable.
 */
const VARIABLE = String.raw`\$\{[A-Za-z_][A-Za-z0-9_.]*\}`;
const USERINFO_RE = new RegExp(
  String.raw`(?:${VARIABLE}|[^${ENDS}${BRACKETS}/?#:]*):(?!\d{0,5}[${BRACKETS}])[^${ENDS}/?#]*@`,
  "y",
);
/** A user name with no password. */
const USER_ONLY_RE = new RegExp(`(?:${VARIABLE}|[^${ENDS}${BRACKETS}/?#@]*)@`, "y");
/** The name of a variable (`${GH_TOKEN}`), which is no credential and is shown. */
const IS_VARIABLE_RE = new RegExp(`^${VARIABLE}$`);

/**
 * The credentials of each URL: userinfo, path segments shaped like opaque credentials
 * (`/v2/<key>` → `/v2/***`), and query values that are either credential-NAMED or opaque-shaped.
 * A URL inside another one (`?next=https://…`) is read as a URL of its own.
 *
 * This is where hosted MCP servers put their keys (Alchemy `/v2/<key>`, Zapier
 * `/api/mcp/s/<token>/mcp`), and it is invisible to the other readings: the key sits under the
 * innocent field name `url`, and a path segment has no neighbouring context word.
 *
 * It reads characters rather than calling `new URL()`: a not-quite-parseable URL must still get
 * masked rather than fall through raw.
 */
function urlStretches(text: string): Stretch[] {
  const found: Stretch[] = [];
  let end = 0;
  let readRest: (at: number) => void = () => {};
  for (const { index } of text.matchAll(/:\/\//g)) {
    if (!URL_SCHEME_RE.test(text.slice(Math.max(0, index - URL_SCHEME_MAX), index))) continue;
    const start = index + 3;
    const host = readUserinfo(text, start, found);
    if (host >= end) {
      URL_CHARS_RE.lastIndex = host;
      end = URL_CHARS_RE.test(text) ? URL_CHARS_RE.lastIndex : host;
      readRest = urlReader(text.slice(host, end), host, found);
    }
    readRest(host);
  }
  return found;
}

/** Put the credential of the userinfo at `start` in `found`; answer where the host begins. */
function readUserinfo(text: string, start: number, found: Stretch[]): number {
  USERINFO_RE.lastIndex = USER_ONLY_RE.lastIndex = start;
  const info = (USERINFO_RE.exec(text) ?? USER_ONLY_RE.exec(text))?.[0].slice(0, -1);
  if (info === undefined) return start;
  const end = start + info.length;
  // `user:password@`: the user identifies, the password never does. A user name that no password
  // follows is a name (`ssh://git@…`) until it is long enough to be a token instead.
  const colon = info.indexOf(":");
  if (colon !== -1 && !IS_VARIABLE_RE.test(info.slice(colon + 1))) {
    found.push([start + colon + 1, end]);
  }
  const user = info.split("@", 1)[0] as string;
  if (!user.includes(":") && user.length >= 16 && !IS_VARIABLE_RE.test(user)) {
    found.push([start, start + user.length]);
  }
  return end + 1;
}

/**
 * An opaque value from its start, also when a character that base64 or a query writes, or one
 * outside ASCII, follows it.
 */
const OPAQUE_START_RE = /[A-Za-z0-9_-]{32,}(?![^+/=&;#\u0080-\uffff])/y;

function isOpaqueAt(text: string, at: number): boolean {
  OPAQUE_START_RE.lastIndex = at;
  return OPAQUE_START_RE.test(text);
}

/**
 * Where the first of some characters stands in `text` from a place on, or its length. Asked for
 * places in order, it reads the text once.
 */
function nextOf(text: string, one: RegExp): (from: number) => number {
  let at = -1;
  return (from) => {
    if (at < from) {
      one.lastIndex = from;
      at = one.exec(text)?.index ?? text.length;
    }
    return at;
  };
}

/** So many of a name's last characters tell whether it names a credential. */
const NAME_MAX = 64;

/**
 * Reads the paths and queries of the URLs in `run`, which stands at `offset` in its text and holds
 * no space. Asked for the host of each in order, it finds in every one what it would find in that
 * one alone, and reads the run a bounded number of times.
 */
function urlReader(run: string, offset: number, found: Stretch[]): (host: number) => void {
  const pathEnd = nextOf(run, /[?#]/g);
  const queryEnd = nextOf(run, /#/g);
  const nameEnd = nextOf(run, /[=&;]/g);
  const pairEnd = nextOf(run, /[&;]/g);
  const mask = (start: number, end: number): void => {
    found.push([offset + start, offset + end]);
  };
  // How far a path and a query are read. A URL that begins in front of either shares its end.
  let pathRead = 0;
  let queryRead = 0;
  return (host) => {
    const from = host - offset;
    const question = pathEnd(from);
    if (from >= pathRead) {
      let at = from;
      for (const segment of run.slice(from, question).split("/")) {
        if (at > from && isOpaqueAt(segment, 0)) mask(at, at + segment.length);
        at += segment.length + 1;
      }
      pathRead = question;
    }
    if (run.charAt(question) !== "?") return;
    const end = queryEnd(question);
    if (question >= queryRead) {
      const query = run.slice(question, end);
      for (const { name, value } of queryPairs(query)) {
        if (isCredentialKey(query.slice(...name)) || isOpaqueAt(query, value[0])) {
          mask(question + value[0], question + value[1]);
        }
      }
      queryRead = end;
      return;
    }
    // This URL is a value of a query that is read already, and so are the pairs behind it: only
    // the name between its `?` and the next `=` is new.
    const equals = nameEnd(question + 1);
    if (equals >= end || run.charAt(equals) !== "=") return;
    const name = run.slice(Math.max(question + 1, equals - NAME_MAX), equals);
    if (isCredentialKey(name) || isOpaqueAt(run, equals + 1)) {
      mask(equals + 1, Math.min(pairEnd(equals), end));
    }
  };
}
const isQuerySeparator = (code: number): boolean =>
  code === 0x3f /* ? */ || code === 0x26 /* & */ || code === 0x3b; /* ; */

const isPairBreak = (code: number): boolean => code === 0x26 /* & */ || code === 0x3b; /* ; */

/**
 * Where the name and the value of each pair of a query stand: `/[?&;]([^=&;]*)=([^&;]*)/g`, from
 * `from` on, looking at each character a bounded number of times.
 *
 * A pair starts at a `?`, `&` or `;` and its name runs to the first `=`, `&` or `;` after it. When
 * that is not `=`, every `?` before it meets the same end and fails the same way, so the search
 * resumes there: a run of `?` with no `=` is read once.
 */
export function* queryPairs(
  text: string,
  from = 0,
): Generator<{ readonly name: [number, number]; readonly value: [number, number] }> {
  const end = text.length;
  let at = from;
  for (;;) {
    while (at < end && !isQuerySeparator(text.charCodeAt(at))) at += 1;
    if (at >= end) return;
    const name = at + 1;
    let stop = name;
    while (stop < end && text.charCodeAt(stop) !== 0x3d && !isPairBreak(text.charCodeAt(stop))) {
      stop += 1;
    }
    at = stop;
    if (stop >= end || text.charCodeAt(stop) !== 0x3d /* = */) continue;
    at = stop + 1;
    while (at < end && !isPairBreak(text.charCodeAt(at))) at += 1;
    yield { name: [name, stop], value: [stop + 1, at] };
  }
}
