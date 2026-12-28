/**
 * Every way a made-up file is damaged for a test: cut short, broken by a line around it, or with a
 * quote, a bracket, a comma or the mark of a merge at a place where none belongs, or missing at one
 * where it does. Never inside the name or flag of a credential, which would then be another name.
 */
import { type Choices, SECRET_FLAGS, SECRET_NAMES } from "./written-yaml";

/** The names and flags of credentials that a made-up tree has. */
const SECRET_WORDS_RE = new RegExp(
  `(?:${[...SECRET_NAMES, ...SECRET_FLAGS].join("|")})(?![\\w-])`,
  "g",
);
const SIGNS = ['"', "'", "{", "}", "[", "]"] as const;

export function damagedTexts(text: string, { below }: Choices): Array<readonly [string, string]> {
  const names = [...text.matchAll(SECRET_WORDS_RE)].map((m) => [m.index, m.index + m[0].length]);
  const lines = text.split("\n");
  /** The text with each of `added` as a line of its own, in this order. */
  const withLines = (...added: string[]): string => {
    const places = added.map(() => below(lines.length + 1)).sort((a, b) => a - b);
    const out: string[] = [];
    for (let i = 0; i <= lines.length; i += 1) {
      for (const [n, place] of places.entries()) if (place === i) out.push(added[n] as string);
      if (i < lines.length) out.push(lines[i] as string);
    }
    return out.join("\n");
  };
  const placeIn = (): number => {
    for (;;) {
      const at = below(text.length + 1);
      if (!names.some(([from = 0, to = 0]) => at > from && at < to)) return at;
    }
  };
  const without = (sign: string): string | undefined => {
    // A comma behind a word may be a part of it, so without it the file is another one.
    const places = [...text.matchAll(new RegExp(`\\${sign}`, "g"))]
      .map(({ index }) => index)
      .filter((at) => sign !== "," || !/\w/.test(text.charAt(at - 1)));
    const at = places[below(Math.max(1, places.length))];
    return at === undefined ? undefined : text.slice(0, at) + text.slice(at + 1);
  };
  /** A line that says something, changed; `undefined` when `change` finds nothing to do in it. */
  const changed = (change: (line: string, i: number) => string | undefined): string | undefined => {
    const possible = lines.flatMap((line, i) => {
      const now = line.trim() === "" ? undefined : change(line, i);
      return now === undefined || now === line ? [] : [[i, now] as const];
    });
    const [at, now] = possible[below(Math.max(1, possible.length))] ?? [];
    return at === undefined
      ? undefined
      : lines.map((line, i) => (i === at ? (now as string) : line)).join("\n");
  };
  const indentOf = (line: string): string => /^ */.exec(line)?.[0] as string;
  const COLON_RE = /:(?=\s|$)/;
  const byLine: ReadonlyArray<readonly [string, string | undefined]> = [
    // A line moved to the margin that reads as an entry of its own there is one, whoever reads it,
    // so that damage is not among these.
    [
      "a line moved left",
      changed((line) => {
        const { length } = indentOf(line);
        const left = line.slice(1 + below(Math.max(1, length)));
        return length === 0 || /^[A-Za-z_][\w-]*:(?:\s|$)/.test(left) ? undefined : left;
      }),
    ],
    [
      "a name typed into a block",
      changed((line) => `${" ".repeat(below(indentOf(line).length + 1))}typed: in\n${line}`),
    ],
    [
      "a name typed at the margin",
      changed((line) => (indentOf(line) === "" ? undefined : `typed: in\n${line}`)),
    ],
    ["a colon missing", changed((line) => line.replace(COLON_RE, ""))],
    ["a colon on the next line", changed((line) => line.replace(COLON_RE, `\n${indentOf(line)}:`))],
    [
      "a tab in front",
      changed((line) => (indentOf(line) === "" ? undefined : line.replace(/^ +/, "\t"))),
    ],
    [
      "a comment sign over the indentation",
      changed((line) => (indentOf(line) === "" ? undefined : `#${line.slice(1)}`)),
    ],
  ];
  const out: Array<readonly [string, string]> = [
    ["cut short", text.slice(0, below(text.length + 1))],
    ["an open quote behind it", `${text}\nsay: "\n`],
    ["an open quote in front", `say: "\n${text}`],
    ["an apostrophe in front", `it's: '\n${text}`],
    ["an open bracket in front", `say: [\n${text}`],
    ["a bracket too many behind it", `${text}\n]\n`],
    ["a line that is no YAML in front", `a: b: c\n${text}`],
    ["a conflict", withLines("<<<<<<< HEAD", "=======", ">>>>>>> other")],
    ["one mark of a conflict", withLines("<<<<<<< HEAD")],
    ["a line of a template", withLines("{% if x %}")],
  ];
  for (const sign of SIGNS) {
    out.push([`a line with ${sign}`, withLines(sign)]);
    const at = placeIn();
    out.push([`${sign} too many`, text.slice(0, at) + sign + text.slice(at)]);
  }
  for (const sign of [...SIGNS, ","]) {
    const less = without(sign);
    if (less !== undefined) out.push([`${sign} missing`, less]);
  }
  for (const [how, damaged] of byLine) if (damaged !== undefined) out.push([how, damaged]);
  return out;
}
