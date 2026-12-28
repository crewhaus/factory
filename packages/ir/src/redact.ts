/**
 * Credential redaction for HUMAN-READABLE renderings of spec/IR content —
 * changelog diff lines (`spec-patch`) and generated bundle READMEs (`ir`).
 * Two layers:
 *
 *   1. `isCredentialKey` — key-based: a value stored under a key that NAMES
 *      a credential (`api_key`, `botToken`, `headers`, `env`, …) is redacted
 *      wholesale, whatever the value looks like.
 *   2. `maskCredentialTokens` — value-based: strings that are NOT under a
 *      credential key (instructions prose, command args, URLs) are scanned
 *      for well-known credential token shapes (`sk-…`, `ghp_…`, `xoxb-…`,
 *      `AKIA…`, CrewHaus's `ch*_…`, a webhook signing secret `whsec_…`, a
 *      Telegram bot token, `Bearer <token>`) plus high-length opaque
 *      tokens preceded by key-ish context words. Each is found in plain text
 *      and in a text that JSON wrote, up to three texts deep. Deliberately
 *      conservative: a bare 32-char identifier with no
 *      "key/token/secret/password" context is left alone so normal prose
 *      never gets chewed up.
 *   3. `carriesCredential` — a yes/no screen built on both layers: whether a
 *      value (a permission rule's pattern, a command line) carries a
 *      credential, so the caller can refuse to store or show it at all.
 *      `credentialFormIn` answers which form it found, in a closed vocabulary
 *      (`CREDENTIAL_FORM_WORDS`) that a refusal can name without the value.
 *
 * KEEP IN SYNC: this module is intentionally duplicated as
 * `packages/ir/src/redact.ts` and `packages/spec-patch/src/redact.ts`.
 * `@crewhaus/ir` keeps ZERO package dependencies (its `readme.ts` already
 * mirrors `OUTWARD_TOOL_NAMES` from tool-builder for the same reason) and
 * `spec-patch` is spec-layer infrastructure that must not grow an edge onto
 * the IR layer — so neither package can host the single copy without a new
 * dependency edge. Change one file, change both.
 */

/** Placeholder rendered in place of a value under a credential-carrying key. */
export const REDACTED_VALUE = "[redacted]";

/** Placeholder substituted for a credential-shaped token inside a string. */
export const MASKED_TOKEN = "***";

/**
 * Keys that carry credentials, matched case-insensitively after lowercasing.
 * Aligned with the spec schema's credential carriers (`botToken`,
 * `signingSecret`, `appToken`, `secretToken`, `accessToken`, `appSecret`,
 * `retrieve.apiKey`, wallet `keyRef`) and the compiler's `lowerCredential` /
 * `lowerWalletKeyRef` call sites — see `packages/compiler/src/index.ts` §12.
 * `headers` and `env` are container keys: everything under them redacts.
 */
const CREDENTIAL_KEY_EXACT: ReadonlySet<string> = new Set([
  "key",
  "apikey",
  "api_key",
  "api-key",
  "token",
  "secret",
  "password",
  "passwd",
  "pwd",
  "authorization",
  "auth",
  "credential",
  "credentials",
  "headers",
  "env",
  "keyref",
  "key_ref",
  "key-ref",
  "privatekey",
  "private_key",
  "private-key",
]);

/**
 * Whether a property key names a credential. Suffix matches require a word
 * boundary (snake/kebab/camel) so `api_key` / `botToken` / `GITHUB_TOKEN` /
 * `signingSecret` redact while `monkey` / `max_tokens` don't.
 */
export function isCredentialKey(key: string): boolean {
  const k = key.toLowerCase();
  if (CREDENTIAL_KEY_EXACT.has(k)) return true;
  if (/[_-](?:key|token|secret|password)$/.test(k)) return true;
  return /[a-z0-9](?:Key|Token|Secret|Password)$/.test(key);
}

/** A path segment / standalone word shaped like an opaque credential
 *  (Alchemy/Infura-style `/v2/<key>`): 32+ chars of token alphabet. */
export const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{32,}$/;

/**
 * A PEM private-key block, from its BEGIN line through its END line, or through the end of its
 * base64 run when the END line is missing (a truncated paste). The body is one character class
 * that cannot hold a dash, so it stops at the END line; a JSON-escaped newline (a backslash and
 * an n) stays inside it.
 */
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[A-Za-z0-9+/=\\\s]*(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----)?/g;

// The masking patterns, from here to `maskCredentialTokens`, read whole logs and transcripts, often
// several times each. So none of them has a lookbehind, which the engine runs without its compiler:
// each search is for how a token or a name begins, and what stands in front of it is asked in code.
// And none repeats a group without a bound, which the engine gives up on in a long text and then
// answers "not found": a run that may hold escapes is read by `runFrom`.

/**
 * How the well-known credential tokens begin; {@link TOKEN_REST} has the rest of each by its
 * first two characters. The search goes on behind a token it found, so shapes that may stand
 * inside another's run and reach past it have a search of their own. CrewHaus's are looked for
 * twice, the second time for one right behind an AWS key id.
 */
const TOKEN_START_RES: ReadonlyArray<RegExp> = [
  /sk-|gh[oprsu]_|ch[apsix]_/g,
  /xox[abprs]-|AKIA|ch[apsix]_/g,
  /whsec_/g,
];
const TOKEN_REST: Readonly<Record<string, RegExp>> = {
  sk: /[A-Za-z0-9_-]{8,}/y, // OpenAI/Anthropic/Stripe-style secret keys
  gh: /[A-Za-z0-9]{16,}/y, // GitHub tokens (ghp_/gho_/ghu_/ghs_/ghr_)
  xo: /[A-Za-z0-9-]{10,}/y, // Slack tokens
  AK: /[A-Z0-9]{12,}/y, // AWS access key ids
  ch: /[A-Za-z0-9_-]{43,}/y, // CrewHaus session, personal, service and invite secrets
};

/**
 * A CrewHaus scoped token, `chx_<payload>.<mac>`, behind its prefix. Only one that carries its
 * mac is masked; one without tells where its run ends, so that a run like `chx_-chx_-…` is read
 * once and not again from every `chx_` in it.
 */
const SCOPED_REST_RE = /[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]{43,})?/y;

/** A webhook signing secret behind `whsec_`: base64 in either alphabet, at least so many. */
const SIGNING_SECRET_MIN = 16;
const BASE64_RE = /[A-Za-z0-9+/_-]+/y;
const BASE64_PADDING_RE = /(?:=|\\+u003[Dd]){0,2}/y;

/**
 * A Telegram bot token from its colon on: exactly 35 characters. At least six digits stand in
 * front of the colon; they are read back from it.
 */
const BOT_TOKEN_REST_RE = /:[A-Za-z0-9_-]{35}/g;
const BOT_ID_MIN = 6;

/**
 * A terminal's colour or erase code, its escape character as it is or as JSON writes it, or a
 * colour code whose escape character was taken out. It ends in a letter, and the text it colours
 * begins right behind it. The longest a program writes sets a style, a 24-bit foreground and a
 * 24-bit background at once.
 */
const COLOUR_CODE = String.raw`(?:(?:\u001b|\\{1,7}u001[Bb])\[[0-9;:?]{0,48}[A-Za-z]|\[[0-9;:]{1,48}m(?:\[K)?)`;
const COLOUR_CODE_BEFORE_RE = new RegExp(`${COLOUR_CODE}$`);
/** The longest such code. */
const COLOUR_CODE_MAX = 64;

/** `Bearer <token>`: the scheme word is kept, the token is masked. */
const BEARER_RE = /bearer/gi;
const BEARER_MIN = 8;
const BEARER_CHARS_RE = /[A-Za-z0-9._~+/-]+/y;
const EQUALS_RE = /=+/y;
const ESCAPED_EQUALS_RE = /\\+u003[Dd]/y;

/** The words that name a credential, for a search: the last word of its name is one of them. */
export const CREDENTIAL_WORDS = "key|token|secret|password|credential";

/**
 * A generic opaque token of 32 characters or more is masked only when a key-ish context word
 * stands before it (`key: XXXX…`, `token=XXXX…`), so hashes and ids in ordinary prose survive.
 */
const CONTEXT_RE = new RegExp(CREDENTIAL_WORDS, "gi");
const CONTEXT_WORD_END_RE = /[sS]?\b/y;
const OPAQUE_MIN = 32;
const OPAQUE_CHARS_RE = /[A-Za-z0-9+/_-]+/y;

/**
 * What stands between a name and its value, at most five of them: a quote, a space, `:`, `=` or
 * `-`, as it is or as JSON writes it up to three texts deep (`\"`, `\\\"`, `\n`, `\u0022`). Colour
 * codes may stand between them.
 */
const NAME_VALUE_GAP_RE = new RegExp(
  String.raw`(?:(?:${COLOUR_CODE}){0,3}(?:\\{0,7}["'\s:=-]|\\{1,7}(?:[nrt]|u00(?:22|27|3[Dd])))){0,5}(?:${COLOUR_CODE}){0,3}`,
  "y",
);

/** White space, and a line break, a tab or a colour code. */
const SPACE_RE = /\s+/y;
const ESCAPED_SPACE_RE = new RegExp(String.raw`\\{1,7}[nrt]|${COLOUR_CODE}`, "y");

/** What stands behind a name that a value follows: a quote or not, then `:` or a single `=`. */
const NAME_END_RE =
  /(?:\\{0,7}["']|\\{1,7}u002[27])?[ \t]{0,3}(?::|(?:=|\\{1,7}u003[Dd])(?!=|\\{1,7}u003[Dd]))/y;

/** `/` and `+` as some JSON writers write them (`\/`, `\u002B`), at any depth. */
const ESCAPED_SLASH_OR_PLUS_RE = /\\+(?:\/|u002[BbFf])/y;

/**
 * May a word begin at `at`: at a word boundary, or right after a character that JSON writes
 * with a letter or a number (`\n`, `\u001b`), however many backslashes stand in front, or right
 * after a colour code?
 */
function wordBegins(text: string, at: number): boolean {
  const before = text.charAt(at - 1);
  if (at === 0 || !/\w/.test(before)) return true;
  if (/[bfnrt]/.test(before) && text.charAt(at - 2) === "\\") return true;
  if (/^\\u[0-9A-Fa-f]{4}$/.test(text.slice(Math.max(0, at - 6), at))) return true;
  return (
    /[A-Za-z]/.test(before) &&
    COLOUR_CODE_BEFORE_RE.test(text.slice(Math.max(0, at - COLOUR_CODE_MAX), at))
  );
}

/** Where `rest`, a sticky pattern, ends when it stands at `at`, or -1. */
function endOf(text: string, rest: RegExp, at: number): number {
  rest.lastIndex = at;
  return rest.test(text) ? rest.lastIndex : -1;
}

/**
 * The run that begins at `at`: characters `chars` takes and escapes `escaped` takes one at a
 * time (both sticky), where it ends and how many characters it stands for.
 */
function runFrom(
  text: string,
  at: number,
  chars: RegExp,
  escaped: RegExp,
): { readonly end: number; readonly length: number } {
  let end = at;
  let length = 0;
  for (;;) {
    const plain = endOf(text, chars, end);
    if (plain !== -1) {
      length += plain - end;
      end = plain;
    }
    const written = endOf(text, escaped, end);
    if (written === -1) return { end, length };
    length += 1;
    end = written;
  }
}

/** A stretch of a text to mask: its start, its end, and what to put there if not the marker. */
export type Stretch = readonly [start: number, end: number, put?: string];

/** `text` with each stretch masked, and stretches that overlap masked as one. */
export function maskStretches(text: string, stretches: ReadonlyArray<Stretch>): string {
  let out = "";
  let from = 0;
  let last = -1;
  for (const [start, end, put = MASKED_TOKEN] of [...stretches].sort((a, b) => a[0] - b[0])) {
    if (start >= from && start !== last) {
      out += text.slice(from, start) + put;
      last = start;
    }
    from = Math.max(from, end);
  }
  return out + text.slice(from);
}

/**
 * The opaque value behind a name that ends at `from`, with at most five separators between, or
 * nothing, also when it stands inside the value found before it, which ends at `masked`.
 * `plural`, a sticky pattern, takes an `s` at the name's end. A dash is a separator and a value's
 * character too: it goes to a value that is too short without it, and so does the `s`.
 */
export function opaqueAfter(
  text: string,
  from: number,
  masked: number,
  plural?: RegExp,
): Stretch | undefined {
  const named = plural === undefined ? from : endOf(text, plural, from);
  let start = endOf(text, NAME_VALUE_GAP_RE, named);
  if (start < masked) return undefined;
  const run = runFrom(text, start, OPAQUE_CHARS_RE, ESCAPED_SLASH_OR_PLUS_RE);
  let { length } = run;
  while (length < OPAQUE_MIN && start > from && /[-sS]/.test(text.charAt(start - 1))) {
    start -= 1;
    length += 1;
  }
  return length < OPAQUE_MIN ? undefined : [start, run.end];
}

/** A text being read, and what was found in it. */
type Reading = {
  readonly text: string;
  /** Whether a word may begin there. */
  readonly begins: (at: number) => boolean;
  /** Whether a token that was found begins there. */
  readonly holds: (at: number) => boolean;
  readonly mask: (start: number, end: number, put?: string) => void;
};

/** Every token of a well-known shape that begins as `start` finds. */
function readPrefixedTokens({ text, begins, mask }: Reading, start: RegExp): void {
  let scopedEnd = 0;
  start.lastIndex = 0;
  for (let m = start.exec(text); m !== null; m = start.exec(text)) {
    const at = m.index;
    const end = start.lastIndex;
    if (!begins(at)) continue;
    let stop = -1;
    if (text.startsWith("chx_", at)) {
      if (at < scopedEnd) continue;
      SCOPED_REST_RE.lastIndex = end;
      const scoped = SCOPED_REST_RE.exec(text);
      if (scoped === null) continue;
      scopedEnd = end + scoped[0].length;
      if (scoped[1] !== undefined) stop = scopedEnd;
    } else if (text.startsWith("wh", at)) {
      const secret = runFrom(text, end, BASE64_RE, ESCAPED_SLASH_OR_PLUS_RE);
      if (secret.length >= SIGNING_SECRET_MIN) stop = endOf(text, BASE64_PADDING_RE, secret.end);
    } else {
      stop = endOf(text, TOKEN_REST[text.slice(at, at + 2)] as RegExp, end);
    }
    if (stop === -1) continue;
    mask(at, stop);
    start.lastIndex = stop;
  }
  start.lastIndex = 0;
}

/** Every Telegram bot token, alone or in an API URL. */
function readBotTokens({ text, holds, mask }: Reading): void {
  for (const match of text.matchAll(BOT_TOKEN_REST_RE)) {
    const at = match.index;
    const end = at + match[0].length;
    // A longer run is another shape's, unless what goes on is a token of its own.
    if (/[A-Za-z0-9_-]/.test(text.charAt(end)) && !holds(end)) continue;
    let start = at;
    while (start > 0 && /[0-9]/.test(text.charAt(start - 1))) start -= 1;
    // The digits of a character JSON writes as `\uXXXX` are no part of the token.
    const window = Math.max(0, start - 5);
    const written = /\\u[0-9A-Fa-f]{4}/.exec(text.slice(window, start + 4));
    if (written !== null) start = window + written.index + written[0].length;
    if (at - start >= BOT_ID_MIN) mask(start, end);
  }
}

/**
 * Is the word behind `bearer` a name and no token: the next flag, one that names a credential, or
 * a name that does and has a value behind it (`type: bearer`, then `access_token: …`)? A longer
 * word is a token, whatever it ends in.
 */
function namesCredential(text: string, start: number, end: number): boolean {
  const named = /^(-{0,2})([A-Za-z_][A-Za-z0-9_-]{0,31})$/.exec(text.slice(start, end));
  if (named === null || !isCredentialKey(named[2] as string)) return false;
  return named[1] !== "" || endOf(text, NAME_END_RE, end) !== -1;
}

/**
 * The token behind each `bearer`, with one space in front of it. A name of a credential is no
 * token: `--auth-type bearer --api-key …` keeps the flag.
 */
function readBearerTokens({ text, begins, mask }: Reading): void {
  for (const match of text.matchAll(BEARER_RE)) {
    const end = match.index + match[0].length;
    if (!begins(match.index)) continue;
    const gap = runFrom(text, end, SPACE_RE, ESCAPED_SPACE_RE);
    if (gap.length === 0) continue;
    const token = runFrom(text, gap.end, BEARER_CHARS_RE, ESCAPED_SLASH_OR_PLUS_RE);
    if (token.length < BEARER_MIN || namesCredential(text, gap.end, token.end)) continue;
    const padded = runFrom(text, token.end, EQUALS_RE, ESCAPED_EQUALS_RE);
    mask(end, padded.end, ` ${MASKED_TOKEN}`);
  }
}

/** Every opaque token behind a key-ish context word; the word is kept. */
function readOpaqueInContext({ text, begins, mask }: Reading): void {
  let masked = 0;
  for (const match of text.matchAll(CONTEXT_RE)) {
    const at = match.index;
    if (!begins(at)) {
      // `apikey` and `api_key` are one word with their `api`.
      const api = /api_?$/i.exec(text.slice(Math.max(0, at - 4), at));
      if (api === null || !begins(at - api[0].length)) continue;
    }
    const named = endOf(text, CONTEXT_WORD_END_RE, at + match[0].length);
    const value = named === -1 ? undefined : opaqueAfter(text, named, masked);
    if (value === undefined) continue;
    mask(...value);
    masked = value[1];
  }
}

/**
 * Where a text, plain or one that JSON wrote, holds a credential-shaped token. Each shape is read
 * in the text as it came, so what one of them takes is still a name to the next.
 */
export function tokenStretches(text: string): Stretch[] {
  const found: Stretch[] = [];
  const starts = new Set<number>();
  const ends = new Set<number>();
  const reading: Reading = {
    text,
    // A word also begins right behind a token.
    begins: (at) => ends.has(at) || wordBegins(text, at),
    holds: (at) => starts.has(at),
    mask: (start, end, put) => {
      found.push(put === undefined ? [start, end] : [start, end, put]);
      starts.add(start);
      ends.add(end);
    },
  };
  for (const block of text.matchAll(PRIVATE_KEY_RE)) {
    reading.mask(block.index, block.index + block[0].length);
  }
  for (const start of TOKEN_START_RES) readPrefixedTokens(reading, start);
  readBotTokens(reading);
  readBearerTokens(reading);
  readOpaqueInContext(reading);
  return found;
}

/**
 * Mask credential-shaped tokens inside a string, plain text or a text that JSON wrote.
 * Non-credential text is returned unchanged (hit/no-hit cases are unit-tested in both packages).
 */
export function maskCredentialTokens(text: string): string {
  return maskStretches(text, tokenStretches(text));
}

/**
 * A URL in a value: its scheme through the next space or quote (group 1). A
 * match starts only where a run of scheme characters starts, so each run is
 * scanned once, however long it is.
 */
const URL_IN_TEXT = /(?<![A-Za-z0-9+.-])[0-9+.-]*([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]+)/g;
/** `NAME=value`, a variable a command sets. */
const ASSIGNMENT_IN_TEXT = /(?:^|[\s"'])([A-Za-z_][A-Za-z0-9_]*)=[^\s"']/g;
/** `Name: value`, a header line a command sends: group 1 is the name. */
const HEADER_IN_TEXT = /(?:^|[\s"'])([A-Za-z][A-Za-z0-9-]*)\s*:\s*[^\s/"']/g;
/**
 * A header line attached to a short option that ends in `H` (`-HName:value`, `-sSHName:"value"`):
 * group 1 is the name. Only a header can stand there, so its value may begin with any character
 * but a `$`, a variable the shell expands, unless a single quote opens it (`'$…'`, `$'…'`).
 */
const ATTACHED_HEADER_IN_TEXT =
  /(?:^|[\s"'])-[A-GI-Za-z0-9#]*H["']?([A-Za-z][A-Za-z0-9-]*)["']?\s*:\s*(?:"?[^\s"'$]|\$?'[^\s"'])/g;
/**
 * A name behind `bearer` and the first character of its value: group 1 is a flag's dashes, group 2
 * the name, group 3 what stands between. A value that is one variable the shell expands, bare or in
 * double quotes, is none, and neither is a quote that only closes the text (`"bearer token: "`).
 */
const NAME_BEHIND_BEARER =
  /\bbearer\s+(-{0,2})([A-Za-z_][A-Za-z0-9_-]*)["']?(\s*[:=]\s*|\s+)(?![:=]|["']{1,2}\)?(?:\s|$)|"?\$\{?[A-Za-z_][A-Za-z0-9_]*\}?(?:["\s]|$))\S/gi;

/**
 * The form a credential takes in a value, as {@link credentialFormIn} names it:
 *
 * - `token` — a credential-shaped token (the masker's own shapes);
 * - `url-password` — a URL with a password;
 * - `url-query` — a URL query key that names a credential (`isCredentialKey`);
 * - `url-fragment` — a URL fragment key that names one, or a signature key;
 * - `url-token-user` — a URL whose user name is an opaque token and holds no password;
 * - `signed-url` — a URL query key that carries a signature (`X-Amz-Signature`, `sig`);
 * - `webhook-url` — a webhook URL whose path is its secret (Slack, Discord, Telegram);
 * - `assignment` — a variable a command sets, whose name names a credential;
 * - `header` — a header line whose name names one, or a cookie or authentication header;
 * - `flag` — a command-line flag that names a credential, with a value;
 * - `user-password` — a `user:password` pair given to curl's user options;
 * - `attached-password` — a password attached to a MySQL or MariaDB client's `-p`.
 */
export type CredentialForm =
  | "token"
  | "url-password"
  | "url-query"
  | "url-fragment"
  | "url-token-user"
  | "signed-url"
  | "webhook-url"
  | "assignment"
  | "header"
  | "flag"
  | "user-password"
  | "attached-password";

/** Each {@link CredentialForm} in words. A closed vocabulary: no entry ever holds a value. */
export const CREDENTIAL_FORM_WORDS: Readonly<Record<CredentialForm, string>> = Object.freeze({
  token: "a credential-shaped token",
  "url-password": "a password in a URL",
  "url-query": "a URL query parameter that names a credential",
  "url-fragment": "a credential in a URL fragment",
  "url-token-user": "a token as a URL's user name",
  "signed-url": "a signed URL",
  "webhook-url": "a webhook URL, whose path is its secret",
  assignment: "a variable that names a credential",
  header: "a header that carries a credential",
  flag: "a command-line flag that names a credential",
  "user-password": "a user:password pair",
  "attached-password": "a password attached to -p",
});

/** Header names that carry a credential beside those `isCredentialKey` holds for (lower case). */
const CREDENTIAL_HEADER_NAMES: ReadonlySet<string> = new Set([
  "cookie",
  "set-cookie",
  "proxy-authorization",
]);

/**
 * `--name value` or `--name=value` (one dash too): group 2 is the name, which may stand in
 * quotes of its own. The value is what follows the `=` or the spaces, after one optional quote.
 * It does not start with `-` (the next flag), nor with `$` (a variable the shell expands)
 * unless a single quote opens it. The match ends at the value's first character.
 */
const FLAG_IN_TEXT =
  /(?:^|\s|(["']))--?([A-Za-z][A-Za-z0-9_-]*)\1?(?:=|[ \t]+)(?:"?[^\s"'$-]|'[^\s"'-])/g;

/**
 * Flag names that hold a credential's container or file, not the credential: `--env`
 * and `--headers` take a variable or header whose own name the other forms read, and a
 * key or credentials flag given a path names the file that holds it.
 */
const FLAG_CONTAINER_NAMES: ReadonlySet<string> = new Set(["env", "headers"]);
const FLAG_FILE_NAMES: ReadonlySet<string> = new Set([
  "key",
  "private-key",
  "private_key",
  "privatekey",
  "credential",
  "credentials",
]);

/** A file name a key or certificate is kept in. */
const KEY_FILE_RE = /\.(?:pem|key|json|crt|cer|der|p12|pfx|ppk|pub|jks|keystore)$/i;

/** Whether a flag's value reads as a path: it starts with `.`, `/` or `~`, or names a key file. */
function looksLikePath(value: string): boolean {
  return /^[./~]/.test(value) || KEY_FILE_RE.test(value);
}

/** A flag's value from its first character: up to the next space or quote. */
const FLAG_VALUE_AT = /[^\s"']*/y;

/**
 * Whether the flag `--name` holds something else than a credential when its value begins at `at`:
 * it turns one off (`--no-…`), takes a variable or a header, or names the file a key is kept in.
 */
function holdsNoCredential(name: string, value: string, at: number): boolean {
  const folded = name.toLowerCase();
  if (folded.startsWith("no-") || FLAG_CONTAINER_NAMES.has(folded)) return true;
  if (!FLAG_FILE_NAMES.has(folded)) return false;
  FLAG_VALUE_AT.lastIndex = at;
  return looksLikePath(FLAG_VALUE_AT.exec(value)?.[0] ?? "");
}

/** `--header=Name: value` (one dash too, `headers` too): group 1 is the header's name. */
const HEADER_FLAG_ASSIGNED =
  /(?:^|[\s"'])--?headers?=["']?([A-Za-z][A-Za-z0-9-]*)\s*:\s*[^\s/"']/gi;

/** Whether a header name carries a credential. */
function isCredentialHeader(name: string): boolean {
  const folded = name.toLowerCase();
  return (
    isCredentialKey(name) || CREDENTIAL_HEADER_NAMES.has(folded) || folded.startsWith("x-auth")
  );
}

/** Characters that end a shell segment outside quotes. */
const SEGMENT_SEPARATORS: ReadonlySet<string> = new Set([";", "&", "|", "(", ")", "`", "\n"]);

/** Characters a backslash outside quotes takes literally. */
const ESCAPED_OUTSIDE_QUOTES = /["'\\\s;&|()`$]/;

/** Characters a backslash inside double quotes takes literally. */
const ESCAPED_IN_DOUBLE_QUOTES: ReadonlySet<string> = new Set(['"', "\\", "$", "`"]);

/**
 * A command line's shell segments, each the list of its words with their quotes taken
 * off. One pass that tracks single and double quotes: a segment ends only at a
 * separator outside quotes, and a word only at whitespace outside quotes.
 */
function shellSegments(line: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: string | undefined;
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word += c;
    } else if (quote === '"') {
      const next = line[i + 1];
      if (c === '"') quote = undefined;
      else if (c === "\\" && next !== undefined && ESCAPED_IN_DOUBLE_QUOTES.has(next)) {
        word += next;
        i += 1;
      } else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (
      c === "\\" &&
      i + 1 < line.length &&
      ESCAPED_OUTSIDE_QUOTES.test(line[i + 1] as string)
    ) {
      word += line[i + 1];
      inWord = true;
      i += 1;
    } else if (SEGMENT_SEPARATORS.has(c)) {
      endWord();
      if (words.length > 0) segments.push(words);
      words = [];
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  endWord();
  if (words.length > 0) segments.push(words);
  return segments;
}

/** A word as the program it names: its basename, lower-cased, without `.exe`. */
function programName(word: string): string {
  const base = word
    .slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/** curl's long options that take `user[:password]`. */
const CURL_USER_LONG_FLAGS: ReadonlySet<string> = new Set(["--user", "--proxy-user"]);

/** curl's short options that take `user[:password]`. */
const CURL_USER_SHORT_FLAGS: ReadonlySet<string> = new Set(["u", "U"]);

/** curl's other short options that take an argument: the rest of a group is that argument. */
const CURL_SHORT_FLAGS_WITH_ARG: ReadonlySet<string> = new Set("AbcCdDeEFHKmoPQrtTwxXyYz");

/** Clients whose `-p<password>` takes the password attached. */
const ATTACHED_PASSWORD_COMMANDS: ReadonlySet<string> = new Set([
  "mysql",
  "mysqldump",
  "mysqladmin",
  "mysqlimport",
  "mysqlcheck",
  "mysqlshow",
  "mariadb",
  "mariadb-dump",
]);

/** The hosts whose webhook URL holds its secret in the path, and the paths that do. */
const SLACK_HOOK_PATH = /^\/(?:services|workflows|triggers)\/[^/]/;
const DISCORD_HOOK_PATH = /^\/api\/(?:v\d{1,3}\/)?webhooks\/[^/]/;
const WEBHOOK_PATHS: ReadonlyMap<string, RegExp> = new Map([
  ["hooks.slack.com", SLACK_HOOK_PATH],
  ["discord.com", DISCORD_HOOK_PATH],
  ["discordapp.com", DISCORD_HOOK_PATH],
  ["ptb.discord.com", DISCORD_HOOK_PATH],
  ["canary.discord.com", DISCORD_HOOK_PATH],
  ["api.telegram.org", /^\/(?:file\/)?bot[^/]/],
]);

/** Whether a URL query or fragment key carries a signature. */
function isSignatureKey(key: string): boolean {
  const k = key.toLowerCase();
  return k === "signature" || k === "sig" || k.endsWith("-signature") || k.endsWith("_signature");
}

/** The URLs in a value that the parser reads, in order. */
function* urlsIn(value: string): Generator<URL> {
  for (const match of value.matchAll(URL_IN_TEXT)) {
    try {
      yield new URL(match[1] as string);
    } catch {
      // Not a URL the parser reads: the other checks still apply.
    }
  }
}

/** The keys a URL fragment carries, read as parameters whole and after its first `?`. */
function fragmentKeys(fragment: string): string[] {
  const keys = [...new URLSearchParams(fragment).keys()];
  const query = fragment.indexOf("?");
  if (query !== -1) keys.push(...new URLSearchParams(fragment.slice(query + 1)).keys());
  return keys;
}

/** The credential a URL's fragment, user name, signature or webhook path holds. */
function urlFormOf(url: URL): CredentialForm | undefined {
  const fragment = url.hash.slice(1);
  if (fragment !== "") {
    for (const key of fragmentKeys(fragment)) {
      if (isCredentialKey(key) || isSignatureKey(key)) return "url-fragment";
    }
  }
  if (url.username !== "" && url.password === "" && OPAQUE_TOKEN_RE.test(url.username)) {
    return "url-token-user";
  }
  for (const key of url.searchParams.keys()) if (isSignatureKey(key)) return "signed-url";
  const host = url.hostname.toLowerCase();
  const hookPath = WEBHOOK_PATHS.get(host.endsWith(".") ? host.slice(0, -1) : host);
  if (hookPath?.test(url.pathname.toLowerCase())) return "webhook-url";
  return undefined;
}

/** A word with one quote taken off each end. */
function unquoted(word: string): string {
  const start = word.startsWith('"') || word.startsWith("'") ? 1 : 0;
  const end = word.length > start && (word.endsWith('"') || word.endsWith("'")) ? 1 : 0;
  return word.slice(start, word.length - end);
}

/** Whether `given` is `user:secret` with a secret. */
function holdsUserPassword(given: string): boolean {
  const pair = unquoted(given);
  const colon = pair.indexOf(":");
  return colon >= 0 && colon < pair.length - 1;
}

/** What curl's user option at `words[at]` is given, when that word is one. */
function curlUserValue(words: ReadonlyArray<string>, at: number): string | undefined {
  const word = words[at] as string;
  if (CURL_USER_LONG_FLAGS.has(word)) return words[at + 1];
  for (const flag of CURL_USER_LONG_FLAGS) {
    if (word.startsWith(`${flag}=`)) return word.slice(flag.length + 1);
  }
  if (word.length < 2 || word[0] !== "-" || word[1] === "-") return undefined;
  // A short option group: options without an argument, then at most one with it.
  for (let i = 1; i < word.length; i++) {
    const c = word[i] as string;
    if (CURL_USER_SHORT_FLAGS.has(c)) {
      const rest = word.slice(i + 1);
      if (rest === "") return words[at + 1];
      return rest.startsWith("=") ? rest.slice(1) : rest;
    }
    if (CURL_SHORT_FLAGS_WITH_ARG.has(c) || !/[A-Za-z0-9#:]/.test(c)) return undefined;
  }
  return undefined;
}

/** How deep a quoted command inside a command (`sh -c "…"`) is read. */
const MAX_NESTED_COMMANDS = 2;

/**
 * The credential a command line passes in a client's own grammar: curl's user options
 * given `user:password`, or a MySQL or MariaDB client's attached `-p<password>`. Every
 * word of each shell segment that names one of these clients is read, with the words
 * after it in that segment, and a quoted command inside a word is read the same way.
 */
function commandFormOf(line: string, depth: number): CredentialForm | undefined {
  for (const words of shellSegments(line)) {
    let curl = false;
    let attached = false;
    for (let i = 0; i < words.length; i++) {
      const word = words[i] as string;
      if (curl) {
        const given = curlUserValue(words, i);
        if (given !== undefined && holdsUserPassword(given)) return "user-password";
      }
      if (attached && word.startsWith("-p") && unquoted(word.slice(2)) !== "") {
        return "attached-password";
      }
      const program = programName(word);
      if (program === "curl") curl = true;
      else if (ATTACHED_PASSWORD_COMMANDS.has(program)) attached = true;
      if (depth < MAX_NESTED_COMMANDS && /[\s;&|()`]/.test(word)) {
        const nested = commandFormOf(word, depth + 1);
        if (nested !== undefined) return nested;
      }
    }
  }
  return undefined;
}

/**
 * The first form of credential a value carries (a permission rule's pattern, a command
 * line), or `undefined` when it carries none. Read in this order: a credential-shaped
 * token anywhere in it (the masker's own shapes); a URL with a password or a query key
 * that names one (`isCredentialKey`); a variable or a header line whose name names one;
 * a URL whose fragment, user name, signature or webhook path holds one; a cookie or
 * authentication header; a flag that names one, with a value; and a client's own
 * `user:password` or attached `-p<password>`.
 */
export function credentialFormIn(value: string): CredentialForm | undefined {
  if (tokenStretches(value).length > 0) return "token";
  for (const url of urlsIn(value)) {
    if (url.password !== "") return "url-password";
    for (const key of url.searchParams.keys()) if (isCredentialKey(key)) return "url-query";
  }
  for (const match of value.matchAll(ASSIGNMENT_IN_TEXT)) {
    if (isCredentialKey(match[1] as string)) return "assignment";
  }
  for (const match of value.matchAll(HEADER_IN_TEXT)) {
    if (isCredentialKey(match[1] as string)) return "header";
  }
  for (const match of value.matchAll(ATTACHED_HEADER_IN_TEXT)) {
    if (isCredentialHeader(match[1] as string)) return "header";
  }
  for (const match of value.matchAll(NAME_BEHIND_BEARER)) {
    const [, dashes, name = "", between = ""] = match;
    if (!isCredentialKey(name)) continue;
    if (dashes !== "") {
      const last = match.index + match[0].length - 1;
      if (holdsNoCredential(name, value, /["']/.test(value.charAt(last)) ? last + 1 : last))
        continue;
      return "flag";
    }
    if (between.includes("=")) return "assignment";
    if (between.includes(":")) return "header";
  }
  for (const url of urlsIn(value)) {
    const form = urlFormOf(url);
    if (form !== undefined) return form;
  }
  for (const match of value.matchAll(HEADER_IN_TEXT)) {
    const name = (match[1] as string).toLowerCase();
    if (CREDENTIAL_HEADER_NAMES.has(name) || name.startsWith("x-auth")) return "header";
  }
  for (const match of value.matchAll(HEADER_FLAG_ASSIGNED)) {
    if (isCredentialHeader(match[1] as string)) return "header";
  }
  for (const match of value.matchAll(FLAG_IN_TEXT)) {
    const name = match[2] as string;
    if (name.toLowerCase() !== "cookie" && !isCredentialKey(name)) continue;
    if (holdsNoCredential(name, value, match.index + match[0].length - 1)) continue;
    return "flag";
  }
  return commandFormOf(value, 0);
}

/** Whether a rule value carries a credential: {@link credentialFormIn} finds a form in it. */
export function carriesCredential(value: string): boolean {
  return credentialFormIn(value) !== undefined;
}
