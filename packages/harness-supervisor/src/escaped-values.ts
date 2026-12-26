/**
 * Values looked for in a text the way JSON writes them.
 *
 * A log line may be JSON, and hold a text that is JSON itself. A line break in a value is `\n`
 * there, a quote is `\"`, and any character may be written as an escape (`\u002D`). So the text is
 * read as it says once its escapes are read, one level at a time, and a value is looked for in each
 * of these readings. What is found is a stretch of the text as it is written, so whatever stands in
 * its place lands between the same quotes. Line ends are read alike everywhere: a value of several
 * lines is the same value after a program wrote it with its own. And a value that an env file writes
 * on one line, its breaks as `\n`, is also the one with the breaks: which of the two a harness gets
 * depends on what started it.
 *
 * A text is read once for each level, and each value is searched for once in each reading, however
 * long the text is.
 */

/** How many JSON texts may lie in one another. */
const TEXT_DEPTH = 3;

/** An escape JSON has. */
const ESCAPE_RE = /\\(?:u([0-9A-Fa-f]{4})|(["\\/bfnrt]))/g;
const ESCAPE_READS: Readonly<Record<string, string>> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** A line end other than `\n`. A program that writes `\r\n` for `\n` makes `\r\r\n` of `\r\n`. */
const LINE_END_RE = /\r+\n|\r/g;

/** The ways a value may be shown, its line ends aside: as it is, and with the breaks it writes as `\n`. */
function readingsOf(value: string): string[] {
  const broken = value.replace(/\\([nr])/g, (_, letter: string) => ESCAPE_READS[letter] as string);
  return [...new Set([value, broken].map((read) => read.replace(LINE_END_RE, "\n")))];
}

/** A text as it reads, and where the character at a place of it begins in the text it is read from. */
type Reading = { readonly text: string; readonly at: (index: number) => number };

/** `from` with each match of `pattern` read as the one character `says` answers for it. */
function readWith(
  from: Reading,
  pattern: RegExp,
  says: (match: RegExpExecArray) => string,
): Reading {
  const { text } = from;
  let out = "";
  let read = 0;
  // Where each run of characters that are as they were begins, in the reading and in the text.
  const inReading = [0];
  const inText = [0];
  const begins = (at: number): void => {
    inReading.push(out.length);
    inText.push(at);
  };
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    out += text.slice(read, match.index);
    begins(match.index);
    out += says(match);
    read = match.index + match[0].length;
    begins(read);
  }
  if (read === 0) return from;
  out += text.slice(read);
  return {
    text: out,
    at: (index) => {
      let low = 0;
      let high = inReading.length;
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if ((inReading[middle] as number) <= index) low = middle;
        else high = middle;
      }
      return from.at((inText[low] as number) + index - (inReading[low] as number));
    },
  };
}

const readEscapes = (from: Reading): Reading =>
  readWith(from, ESCAPE_RE, ([, code, letter = ""]) =>
    code === undefined
      ? (ESCAPE_READS[letter] ?? letter)
      : String.fromCharCode(Number.parseInt(code, 16)),
  );
const readLineEnds = (from: Reading): Reading => readWith(from, LINE_END_RE, () => "\n");

/** A value to look for, and what stands in its place. */
export type EscapedValue = { readonly value: string; readonly token: string };

/**
 * A function that replaces each of `values` in a text where JSON wrote it with escapes, or where it
 * has other line ends, by its token. Of two that overlap the longer one is replaced, or both as one
 * when neither holds the other. A text with none of them comes back as it came.
 */
export function escapedValues(values: ReadonlyArray<EscapedValue>): (text: string) => string {
  const written = values.flatMap(({ value, token }) =>
    readingsOf(value).map((read) => ({ value: read, token })),
  );
  const ofLines = written.filter(({ value }) => value.includes("\n"));
  if (written.length === 0) return (text) => text;

  return (text) => {
    const escaped = text.includes("\\");
    // A value stored with a `\r` in it is found in a text that has none.
    if (!escaped && (ofLines.length === 0 || !/[\r\n]/.test(text))) return text;
    const found: Array<{ start: number; end: number; token: string }> = [];
    const look = (reading: Reading, pairs: typeof written): void => {
      for (const { value, token } of pairs) {
        let at = reading.text.indexOf(value);
        while (at !== -1) {
          found.push({ start: reading.at(at), end: reading.at(at + value.length), token });
          at = reading.text.indexOf(value, at + value.length);
        }
      }
    };
    let reading: Reading = { text, at: (index) => index };
    if (ofLines.length > 0) look(readLineEnds(reading), ofLines);
    for (let depth = 1; escaped && depth <= TEXT_DEPTH; depth += 1) {
      const next = readEscapes(reading);
      if (next === reading) break;
      reading = next;
      look(readLineEnds(reading), written);
    }
    if (found.length === 0) return text;
    // The longer of two that begin together comes first.
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = "";
    let from = 0;
    let end = 0;
    for (const { start, end: stop, token } of found) {
      if (start >= end) out += text.slice(from, start) + token;
      end = Math.max(end, stop);
      from = end;
    }
    return out + text.slice(from);
  };
}
