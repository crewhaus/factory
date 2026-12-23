/**
 * Made-up texts for the maskers' tests, and the ways JSON writers write one.
 */
export const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
export const ALNUM = `${UPPER}abcdefghijklmnopqrstuvwxyz`;
export const URL_SAFE = `${ALNUM}_-`;
export const BASE64 = `${ALNUM}+/`;

/** What may stand right in front of a value: JSON writes some of these with a letter or digits. */
export const IN_FRONT = ["", " ", "\n", "\t", "\r\n", "\b", "\f", "é", '"', "/", "=", "\u2028"];

/** Each character of `which` in a JSON text as its `\uXXXX` escape. */
const escaping = (json: string, which: RegExp): string =>
  json.replace(which, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** One value written as JSON by writers that escape more than they have to. */
export const WRITERS: ReadonlyArray<readonly [string, (value: unknown) => string]> = [
  ["plain", (value) => JSON.stringify(value)],
  ["slashes escaped", (value) => JSON.stringify(value).replaceAll("/", "\\/")],
  ["ASCII only, + & < > ' escaped", (value) => escaping(JSON.stringify(value), /[^ -~]|[+&<>']/g)],
  [
    "capital hex digits",
    (value) =>
      escaping(JSON.stringify(value), /[^ -~]|[+&<>'=]/g).replace(
        /\\u[0-9a-f]{4}/g,
        (written) => `\\u${written.slice(2).toUpperCase()}`,
      ),
  ],
  // A quote inside a string is `\"` in JSON.stringify and `\u0022` here.
  [
    "quotes as numbers",
    (value) => escaping(JSON.stringify(value).replaceAll('\\"', "\\u0022"), /[^ -~]|[+&<>']/g),
  ],
];

/** The text `depth` JSON texts deep in `written`, each `{"log": <the next>}`, or why it has none. */
export function readBack(written: string, depth: number): string {
  let text = written;
  try {
    for (let left = depth; left > 0; left -= 1) text = (JSON.parse(text) as { log: string }).log;
  } catch (err) {
    return `does not parse: ${String(err)}: ${text}`;
  }
  return text;
}

/** Seeded choices, so that a failure names the same input in every run. */
export function seeded(seed: number): {
  readonly below: (bound: number) => number;
  readonly chars: (length: number, alphabet: string) => string;
} {
  let state = seed;
  const below = (bound: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * bound);
  };
  const chars = (length: number, alphabet: string): string =>
    Array.from({ length }, () => alphabet.charAt(below(alphabet.length))).join("");
  return { below, chars };
}

/** `text` as the JSON a writer makes of it, `depth` texts deep. */
export function writtenBy(write: (value: unknown) => string, text: string, depth: number): string {
  let written = text;
  for (let left = depth; left > 0; left -= 1) written = write({ log: written });
  return written;
}

/** The first eight characters of `value` in a row that `text` still shows, or nothing. */
export function leftOf(value: string, text: string): string | undefined {
  for (let at = 0; at + 8 <= value.length; at += 1) {
    if (text.includes(value.slice(at, at + 8))) return value.slice(at, at + 8);
  }
  return undefined;
}
