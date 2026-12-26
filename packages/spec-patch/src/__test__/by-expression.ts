/**
 * The maskers' readings, each as one expression over the whole text and one after the other: a
 * reference for the readers that search and then look. It answers the text with every character
 * it hides replaced by {@link HIDDEN}, so that where it hides can be compared.
 */
import { OPAQUE_TOKEN_RE, isCredentialKey } from "../redact";

/** Stands for one hidden character. No expression takes it, as none takes a `*`. */
export const HIDDEN = "\ue000";
const hide = (text: string): string => HIDDEN.repeat(text.length);
/** All of a match but its first group hidden. */
const afterGroup = (whole: string, kept: string): string => kept + hide(whole.slice(kept.length));

const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[A-Za-z0-9+/=\\\s]*(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----)?/g;
const SHAPES: ReadonlyArray<RegExp> = [
  PRIVATE_KEY,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bgh[oprsu]_[A-Za-z0-9]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[A-Z0-9]{12,}/g,
  /\bch[apsi]_[A-Za-z0-9_-]{43,}/g,
  /\bchx_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43,}/g,
];
/** A webhook signing secret and a Telegram bot token. */
const SECRETS_AND_BOTS: ReadonlyArray<RegExp> = [
  /\bwhsec_[A-Za-z0-9+/_-]{16,}={0,2}/g,
  /(?<![0-9])[0-9]{6,}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
];
const BEARER =
  /\b(bearer\s+)([A-Za-z0-9._~+/-]{8,})=*(?=((?:\\{0,7}["']|\\{1,7}u002[27])?[ \t]{0,3}(?::|(?:=|\\{1,7}u003d)(?!=|\\{1,7}u003d)))?)/gi;
const CONTEXT =
  /\b((?:api[-_ ]?)?(?:key|token|secret|password|credential)s?\b["'\s:=-]{0,5})[A-Za-z0-9+/_-]{32,}/gi;

/** A name of a credential behind `bearer`: a flag, or a name with a value behind it. */
function isName(word: string, valueFollows: boolean): boolean {
  const named = /^(-{0,2})([A-Za-z_][\w-]{0,31})$/.exec(word);
  return named !== null && isCredentialKey(named[2] as string) && (named[1] !== "" || valueFollows);
}

type Reading = (text: string) => string;
const hiding =
  (shape: RegExp): Reading =>
  (text) =>
    text.replace(shape, hide);

const readBearer: Reading = (text) =>
  text.replace(BEARER, (whole: string, kept: string, word: string, value?: string) => {
    // `=` behind the word is padding, unless it is one and a value follows.
    const padding = whole.length - kept.length - word.length;
    return isName(word, value !== undefined || padding === 1) ? whole : afterGroup(whole, kept);
  });
const readContext: Reading = (text) => text.replace(CONTEXT, afterGroup);

/** What `maskCredentialTokens` reads, in order. */
export const TOKEN_READINGS: ReadonlyArray<Reading> = [
  ...[...SHAPES, ...SECRETS_AND_BOTS].map(hiding),
  readBearer,
  readContext,
];

// The digits of a character JSON writes as `\uXXXX` begin neither a scheme nor a name.
const URL_IN_TEXT =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character ends a URL.
  /(?<!\\u?[0-9a-f]{0,3})[a-z][a-z0-9+.-]{0,31}:\/\/[^\s\u0000-\u001f"'`<>()[\]{},\\]+/gi;
const CAMEL =
  /(?<=[a-z0-9])(?<!\\u[0-9A-Fa-f]{4})((?:Key|Token|Secret|Password|Credential)s?["'\s:=-]{0,5})[A-Za-z0-9+/_-]{32,}/g;
const SNAKE =
  /(?<=[_-])((?:key|token|secret|password|credential)s?["'\s:=-]{0,5})[A-Za-z0-9+/_-]{32,}/gi;
const FLAG =
  /(?<=-\w{0,32})(?:key|token|secret|password|credential|auth)["']?[,:=\s]{1,4}["']?(?=([A-Za-z0-9+/_.-]{8,}))/gi;

function readUrl(url: string): string {
  const cut = url.indexOf("#");
  const shown = (cut === -1 ? url : url.slice(0, cut)).replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^/?#@]*)(?=@)/i,
    (_whole: string, scheme: string, userinfo: string) => {
      const colon = userinfo.indexOf(":");
      if (colon !== -1) return scheme + afterGroup(userinfo, userinfo.slice(0, colon + 1));
      return scheme + (userinfo.length >= 16 ? hide(userinfo) : userinfo);
    },
  );
  const query = shown.indexOf("?");
  const base = query === -1 ? shown : shown.slice(0, query);
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(base)?.[0] ?? "";
  const path = base
    .slice(origin.length)
    .split("/")
    .map((segment) => (OPAQUE_TOKEN_RE.test(segment) ? hide(segment) : segment))
    .join("/");
  const pairs = shown
    .slice(base.length)
    .replace(
      /([?&;]([^=&;]*)=)([^&;]*)/g,
      (whole: string, kept: string, name: string, v: string) =>
        isCredentialKey(name) || OPAQUE_TOKEN_RE.test(v) ? afterGroup(whole, kept) : whole,
    );
  return origin + path + pairs + (cut === -1 ? "" : url.slice(cut));
}

function readFlags(text: string): string {
  let out = "";
  let from = 0;
  for (const match of text.matchAll(FLAG)) {
    const at = match.index + match[0].length;
    const value = match[1] as string;
    out += text.slice(from, at) + hide(value);
    from = at + value.length;
  }
  return out + text.slice(from);
}

/** What `maskText` reads, in order. */
export const TEXT_READINGS: ReadonlyArray<Reading> = [
  ...SHAPES.map(hiding),
  readBearer,
  readContext,
  (text) => text.replace(URL_IN_TEXT, readUrl),
  (text) => text.replace(CAMEL, afterGroup),
  (text) => text.replace(SNAKE, afterGroup),
  readFlags,
];

/**
 * What `maskText` hides in a URL beyond that: a password that holds a bracket, unless all of it is
 * a variable's name, and the rest of a path segment or a query value that begins as an opaque token.
 */
const BRACKETS_IN_A_PASSWORD =
  /([a-z]:\/\/(?:\$\{[A-Za-z_][\w.]*\}|[^\s"'`<>()[\]{},\\/?#:]*):)(?!\$\{[A-Za-z_][\w.]*\}@)[^\s"'`<>\\/?#]*(?=@)/gi;
const OPAQUE = String.raw`[A-Za-z0-9_-]{32,}(?![^\s"'\`<>()[\]{},\\+/=&;?#\u0080-\uffff])`;
const OPAQUE_SEGMENT = new RegExp(String.raw`(/)${OPAQUE}[^\s"'\`<>()[\]{},\\/?#]*`, "g");
const OPAQUE_VALUE = new RegExp(String.raw`(=)${OPAQUE}[^\s"'\`<>()[\]{},\\#&;]*`, "g");
export const URL_READINGS: ReadonlyArray<Reading> = [
  (text) => text.replace(BRACKETS_IN_A_PASSWORD, afterGroup),
  (text) => text.replace(OPAQUE_SEGMENT, afterGroup),
  (text) => text.replace(OPAQUE_VALUE, afterGroup),
];

/** `text` after each reading in turn. */
export const inTurn = (text: string, readings: ReadonlyArray<Reading>): string =>
  readings.reduce((read, reading) => reading(read), text);
