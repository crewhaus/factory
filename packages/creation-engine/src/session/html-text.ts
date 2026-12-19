/**
 * The text a reader sees in an HTML page, so the boundary check reads the same words a
 * person would. One pass over the characters, whatever they are: an unclosed tag or comment
 * never makes it look at a character twice. Character references are decoded, the numeric
 * ones and the named ones a page is written with, before anything classifies the text.
 */

/** Elements whose content is never shown. */
const HIDDEN = new Set(["script", "style", "noscript", "template"]);

/** Elements that start a new line. */
const BLOCKS = new Set([
  "br",
  "p",
  "div",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tr",
  "section",
  "article",
]);

/** Named references: markup, spaces, punctuation, and the marks a hidden word is split with. */
const NAMED: Readonly<Record<string, string>> = Object.freeze({
  amp: "&",
  AMP: "&",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  hairsp: " ",
  numsp: " ",
  puncsp: " ",
  Tab: " ",
  NewLine: "\n",
  shy: "",
  zwj: "",
  zwnj: "",
  lrm: "",
  rlm: "",
  ZeroWidthSpace: "",
  NoBreak: "",
  excl: "!",
  num: "#",
  dollar: "$",
  percnt: "%",
  lpar: "(",
  rpar: ")",
  ast: "*",
  midast: "*",
  plus: "+",
  comma: ",",
  period: ".",
  sol: "/",
  colon: ":",
  semi: ";",
  equals: "=",
  quest: "?",
  commat: "@",
  lsqb: "[",
  lbrack: "[",
  bsol: "\\",
  rsqb: "]",
  rbrack: "]",
  Hat: "^",
  lowbar: "_",
  UnderBar: "_",
  grave: "`",
  lcub: "{",
  lbrace: "{",
  verbar: "|",
  vert: "|",
  rcub: "}",
  rbrace: "}",
  fjlig: "fj",
  dash: "-",
  hyphen: "-",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  hellip: "\u2026",
  bull: "\u2022",
  middot: "\u00b7",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  deg: "\u00b0",
  times: "\u00d7",
  laquo: "\u00ab",
  raquo: "\u00bb",
  ii: "i",
  ImaginaryI: "i",
  ee: "e",
  ExponentialE: "e",
  exponentiale: "e",
  dd: "d",
  DifferentialD: "d",
});

/** A styled letter: `&ifr;`, `&iscr;` and `&iopf;` all read as "i". */
const STYLED_LETTER = /^([A-Za-z])(?:fr|scr|opf)$/;

const MAX_REFERENCE = 32;

/** A character reference's text, or `undefined` when it is not one. */
function decodeReference(body: string): string | undefined {
  if (body.startsWith("#")) {
    const hex = body[1] === "x" || body[1] === "X";
    const digits = body.slice(hex ? 2 : 1);
    if (!(hex ? /^[0-9a-fA-F]{1,6}$/ : /^[0-9]{1,7}$/).test(digits)) return undefined;
    const code = Number.parseInt(digits, hex ? 16 : 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
    return String.fromCodePoint(code);
  }
  if (Object.hasOwn(NAMED, body)) return NAMED[body];
  return STYLED_LETTER.exec(body)?.[1];
}

/** The names a browser decodes even with no semicolon after them. */
const BARE = ["amp", "lt", "gt", "quot", "nbsp", "shy"] as const;

/** The character reference at `i` (an `&`), with how many characters were looked at. */
function referenceAt(
  html: string,
  i: number,
): { readonly text?: string; readonly end: number; readonly looked: number } {
  const numeric = html[i + 1] === "#";
  const hex = numeric && (html[i + 2] === "x" || html[i + 2] === "X");
  const start = i + (numeric ? (hex ? 3 : 2) : 1);
  let at = start;
  while (at < html.length && at - i <= MAX_REFERENCE) {
    const code = html.charCodeAt(at);
    const digit = code >= 48 && code <= 57;
    const hexLetter = (code >= 97 && code <= 102) || (code >= 65 && code <= 70);
    if (!(numeric ? digit || (hex && hexLetter) : isNameChar(code))) break;
    at += 1;
  }
  const looked = at - i;
  if (at === start) return { end: i, looked };
  const ended = html[at] === ";";
  const body = html.slice(i + 1, at);
  const decoded = numeric || ended ? decodeReference(body) : undefined;
  if (decoded !== undefined) return { text: decoded, end: ended ? at + 1 : at, looked };
  const bare = ended ? undefined : BARE.find((name) => body.startsWith(name));
  if (bare === undefined) return { end: i, looked };
  return { text: NAMED[bare] as string, end: i + 1 + bare.length, looked };
}

const isSpace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
const isNameChar = (code: number): boolean =>
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);

/** {@link htmlText}, with how many characters the scan looked at. */
export function scanHtml(html: string): { readonly text: string; readonly steps: number } {
  let steps = 0;
  let i = 0;
  const n = html.length;
  let out = "";
  /** Index of `needle` at or after `from`, counting what was passed; `-1` once, then never again. */
  const exhausted = new Set<string>();
  const find = (needle: string, from: number): number => {
    if (exhausted.has(needle)) return -1;
    const at = html.indexOf(needle, from);
    steps += (at < 0 ? n : at) - from + 1;
    if (at < 0) exhausted.add(needle);
    return at;
  };
  while (i < n) {
    steps += 1;
    const ch = html[i] as string;
    if (ch === "<") {
      if (html.startsWith("<!--", i)) {
        const end = find("-->", i + 4);
        out += " ";
        // A comment that never ends hides the rest of the page.
        i = end < 0 ? n : end + 3;
        continue;
      }
      let at = i + 1;
      const closing = html[at] === "/";
      if (closing) at += 1;
      const start = at;
      while (at < n && isNameChar(html.charCodeAt(at))) at += 1;
      steps += at - start;
      const name = html.slice(start, Math.min(at, start + MAX_REFERENCE)).toLowerCase();
      if (name === "" && html[start] !== "!" && html[start] !== "?") {
        // "a < b": a less-than sign, not a tag.
        out += "<";
        i += 1;
        continue;
      }
      const end = find(">", at);
      if (end < 0) {
        // A tag that never ends: what follows is shown as it is written.
        out += `<${closing ? "/" : ""}`;
        i = start;
        continue;
      }
      i = end + 1;
      if (!closing && HIDDEN.has(name) && html[end - 1] !== "/") {
        // Skip to the element's own end tag. Each "</" is looked at once.
        let close = i;
        for (;;) {
          close = find("</", close);
          if (close < 0) break;
          const after = html.charCodeAt(close + 2 + name.length);
          if (
            html.slice(close + 2, close + 2 + name.length).toLowerCase() === name &&
            (Number.isNaN(after) || after === 62 || isSpace(after))
          ) {
            break;
          }
          close += 2;
        }
        if (close < 0) {
          i = n;
        } else {
          const tail = find(">", close);
          i = tail < 0 ? n : tail + 1;
        }
        out += " ";
        continue;
      }
      out += !closing && BLOCKS.has(name) ? "\n" : " ";
      continue;
    }
    if (ch === "&") {
      const ref = referenceAt(html, i);
      steps += ref.looked;
      if (ref.text !== undefined) {
        out += ref.text;
        i = ref.end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return { text: tidy(out), steps };
}

/** Runs of spaces become one, spaces around a line break go, and at most one blank line stays. */
function tidy(text: string): string {
  const lines = text.split(/[\n\r]/).map((line) =>
    line
      .split(/[ \t\f\v]+/)
      .filter((w) => w !== "")
      .join(" "),
  );
  const kept: string[] = [];
  for (const line of lines) {
    if (line === "" && (kept.length === 0 || kept[kept.length - 1] === "")) continue;
    kept.push(line);
  }
  if (kept[kept.length - 1] === "") kept.pop();
  return kept.join("\n");
}

/** The text of an HTML page: what a reader sees, with every character reference decoded. */
export function htmlText(html: string): string {
  return scanHtml(html).text;
}
