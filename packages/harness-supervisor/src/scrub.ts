/**
 * The captured-output secret scrubber.
 *
 * A daemon's log is written by the CHILD straight into a file descriptor, so
 * nothing can be masked at write time. And harness logs quote credentials
 * routinely: MCP servers echo their argv at boot, provider SDKs put the
 * offending key in the error body, and shell wrappers print their env. The
 * scrubber therefore runs on the READ path — every byte this package hands
 * to a subscriber or persists as an extracted event passes through it.
 *
 * The rule is deliberately narrow and explainable: a value that the
 * harness's own `.env` chain (or the merged spawn env) defines is replaced
 * by `«NAME»`, so the operator still learns WHICH variable the log was
 * talking about. A value with invisible characters inside it (the set
 * `./unseen` names) is the same value, and is replaced the same way. So is
 * one that JSON wrote with escapes, and one with other line ends
 * (`./escaped-values`).
 *
 * Shape-based masking (`sk-…`-looking strings that are in no env file) is a
 * separate concern owned by the serving layer; {@link composeScrubbers}
 * chains the two without either knowing about the other.
 */
import { REDACTED_VALUE, isCredentialKey } from "@crewhaus/ir/redact";
import { escapedValues } from "./escaped-values";
import { defineOwn, maskedKeys } from "./masked-keys";
import { holdsUnseen, withoutUnseen } from "./unseen";

/** Rewrites one chunk of captured output. */
export type Scrubber = (text: string) => string;

/** Values shorter than this are never scrubbed: replacing every occurrence
 *  of a 4-character value would shred the log for no security gain. */
export const MIN_SCRUBBED_VALUE_LENGTH = 8;

/**
 * Variables whose values are operational, not secret, and whose presence in
 * a log is the whole point (a relocated session dir, the port a daemon bound,
 * the trace mode). Scrubbing these would hide exactly the diagnostics the
 * manager exists to show.
 */
export const NON_SECRET_ENV_KEYS: ReadonlySet<string> = new Set([
  "CREWHAUS_TRACE",
  "CREWHAUS_COST_TRACKING",
  "CREWHAUS_SESSION_DIR",
  "CREWHAUS_DATASETS_DIR",
  "CREWHAUS_WATCHME_ROOT",
  "CREWHAUS_SHARED_DIR",
  "CREWHAUS_CONTROL_PORT",
  "CREWHAUS_CONTROL_BIND",
  "CREWHAUS_DEDUP_STORE",
  "CREWHAUS_REGISTRY_ROOT",
  "CREWHAUS_HANGAR_ROOT",
  "PORT",
  "HOST",
  "HOME",
  "PATH",
  "PWD",
  "SHELL",
  "TERM",
  "TMPDIR",
  "LANG",
  "USER",
  "LOGNAME",
  "NODE_ENV",
  "LOG_LEVEL",
]);

/** Values that carry no secret regardless of the key they sit under. */
const NON_SECRET_VALUE_RE = /^(?:\d+|true|false|null|none|debug|info|warn|error|trace|json)$/i;

export type EnvScrubberOptions = {
  readonly minLength?: number;
  /** Extra variable names to leave alone. */
  readonly allowKeys?: Iterable<string>;
  /** Placeholder builder; defaults to `«NAME»`. */
  readonly placeholder?: (name: string) => string;
};

type ScrubPair = { readonly value: string; readonly token: string };

const longestFirst = (a: ScrubPair, b: ScrubPair): number => b.value.length - a.value.length;

/** `text` with each pair's value replaced by its token, in the order given. */
function replaceValues(text: string, pairs: readonly ScrubPair[]): string {
  let out = text;
  for (const { value, token } of pairs) {
    if (out.includes(value)) out = out.split(value).join(token);
  }
  return out;
}

/**
 * Build a scrubber over a set of environment variables — pass the MERGED
 * spawn env so a key exported by the manager is caught as surely as one from
 * the harness `.env` file.
 *
 * Values are replaced longest-first: when two variables share a prefix (an
 * account id embedded in a token, say), the longer match must win or the
 * remainder of the longer value would survive in the output.
 *
 * A value is also found with invisible characters inside it. That is decided
 * per line: a line that holds a value only once those characters are out is
 * returned without them, the value as its placeholder, and every other line
 * keeps every character it came with. A value that spans lines is matched as
 * it is written, over the whole text. The values are looked for in the whole
 * text, never once per line, so a text of many short lines costs no more
 * searches than one long line.
 *
 * A value that JSON writes with an escape (a line break, a quote, a `/`) is
 * found so too, up to three JSON texts deep, and a value of several lines
 * whatever its line ends are ({@link escapedValues}). That comes first, and in
 * a text with a backslash it looks for every value in every way it may stand
 * there: a line or another piece of a value may be a value of its own, and the
 * longer one wins.
 */
export function createEnvScrubber(
  vars: Readonly<Record<string, string | undefined>>,
  options: EnvScrubberOptions = {},
): Scrubber {
  const minLength = options.minLength ?? MIN_SCRUBBED_VALUE_LENGTH;
  const placeholder = options.placeholder ?? ((name: string) => `«${name}»`);
  const allow = new Set<string>(NON_SECRET_ENV_KEYS);
  for (const k of options.allowKeys ?? []) allow.add(k);

  const pairs: ScrubPair[] = [];
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(vars)) {
    if (typeof value !== "string") continue;
    if (allow.has(name)) continue;
    const trimmed = value.trim();
    if (trimmed.length < minLength) continue;
    if (NON_SECRET_VALUE_RE.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    pairs.push({ value: trimmed, token: placeholder(name) });
  }
  pairs.sort(longestFirst);
  if (pairs.length === 0) return (text) => text;

  // Each value as it reads without invisible characters, held to the rules the value met:
  // what is left of one that is mostly invisible is too short to look for.
  const bare: ScrubPair[] = [];
  const unread: string[] = [];
  for (const { value, token } of pairs) {
    const read = withoutUnseen(value);
    if (read.length < minLength || NON_SECRET_VALUE_RE.test(read)) unread.push(value);
    else bare.push({ value: read, token });
  }
  bare.sort(longestFirst);
  const allAsWritten = !pairs.some(({ value }) => holdsUnseen(value));
  // What a line read without invisible characters cannot show: a value that spans lines, and
  // one with no reading of its own. Each is replaced first, in the whole text, after any
  // longer value that holds it.
  const acrossLines = pairs.filter(
    ({ value }) => value.includes("\n") || unread.some((u) => value.includes(u)),
  );
  const inLine = pairs.filter(({ value }) => !value.includes("\n"));
  const bareInLine = bare.filter(({ value }) => !value.includes("\n"));
  const hideEscaped = escapedValues(pairs, bare);

  return (given: string): string => {
    const text = hideEscaped(given);
    const bareText = withoutUnseen(text);
    if (allAsWritten && bareText === text) return replaceValues(text, pairs);
    const first = replaceValues(text, acrossLines);
    const read = first === text ? bareText : withoutUnseen(first);
    const whole = replaceValues(read, bareInLine);
    // A value found as written is also found in that reading, so there is none here.
    if (whole === read) return first;
    const plain = replaceValues(first, inLine);
    // The set holds no newline and neither does a value looked for here, so line `i` is the
    // same line in all four.
    const readLines = read.split("\n");
    const wholeLines = whole.split("\n");
    const plainLines = plain.split("\n");
    const plainRead = withoutUnseen(plain).split("\n");
    // Only a placeholder that holds a newline breaks that: every value is out of `whole`.
    if (wholeLines.length !== readLines.length || plainLines.length !== readLines.length) {
      return whole;
    }
    return plainLines
      .map((line, i) => {
        const masked = wholeLines[i] as string;
        // The line stays as written when it holds no value, or when every value in it was
        // found as written. Comparing the two results, rather than asking whether `plain`
        // changed, also catches a shorter value found inside a longer one that was not.
        return masked === readLines[i] || plainRead[i] === masked ? line : masked;
      })
      .join("\n");
  };
}

/**
 * The env-variable NAMES `createEnvScrubber` would actually scrub for a given
 * env — i.e. those whose value is long enough, not allow-listed, and not
 * obviously non-secret.
 *
 * Persisted (names only) in the runfile so a manager that ADOPTS a running
 * daemon can rebuild an equivalent scrubber instead of falling back to the
 * harness `.env` chain alone and leaking `process.env`-sourced secrets into
 * the durable events file.
 */
export function scrubbableEnvKeys(
  vars: Readonly<Record<string, string | undefined>>,
  options: EnvScrubberOptions = {},
): string[] {
  const minLength = options.minLength ?? MIN_SCRUBBED_VALUE_LENGTH;
  const allow = new Set<string>(NON_SECRET_ENV_KEYS);
  for (const k of options.allowKeys ?? []) allow.add(k);
  const keys: string[] = [];
  for (const [name, value] of Object.entries(vars)) {
    if (typeof value !== "string") continue;
    if (allow.has(name)) continue;
    const trimmed = value.trim();
    if (trimmed.length < minLength) continue;
    if (NON_SECRET_VALUE_RE.test(trimmed)) continue;
    keys.push(name);
  }
  return keys.sort();
}

/** Chain scrubbers left to right; the identity scrubber when empty. */
export function composeScrubbers(...scrubbers: readonly Scrubber[]): Scrubber {
  const active = scrubbers.filter((s) => typeof s === "function");
  if (active.length === 0) return (text) => text;
  if (active.length === 1) return active[0] as Scrubber;
  return (text: string) => active.reduce((acc, s) => s(acc), text);
}

/** A scrubber that changes nothing — the explicit default. */
export const noopScrubber: Scrubber = (text) => text;

/**
 * Apply a scrubber to every string inside a parsed TraceEvent, at any depth,
 * its keys included. A provider error carrying a key lands in an event payload
 * just as easily as in prose, and a tool may count by value, so the durable
 * event file gets the same treatment as the console. A field's name stays unless
 * a secret is in it, and no two keys become one: see {@link maskedKeys}. When a
 * credential's name is itself some variable's value (`AUTH_HEADER=x-api-key`), what
 * stands under it is replaced here: its new name no longer says what it holds.
 */
export function scrubDeep(value: unknown, scrub: Scrubber): unknown {
  const names = maskedKeys(scrub);
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return scrub(item);
    if (Array.isArray(item)) return item.map(walk);
    if (typeof item === "object" && item !== null) {
      const out: Record<string, unknown> = {};
      const nameOf = names(item, out);
      for (const [key, under] of Object.entries(item)) {
        const name = nameOf(key);
        const isHidden = name !== key && under !== null && isCredentialKey(withoutUnseen(key));
        defineOwn(out, name, isHidden ? REDACTED_VALUE : walk(under));
      }
      return out;
    }
    return item;
  };
  return walk(value);
}
