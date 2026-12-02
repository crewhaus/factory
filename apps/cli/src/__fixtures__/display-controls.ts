/**
 * Terminal controls a record can hold, for tests that plant them in what a command
 * prints: a clipboard write (OSC 52), a window title (OSC 0), a C1 CSI, a right-to-left
 * override, a zero-width space, a combining grapheme joiner and a tag character.
 */
export const PLANTED: readonly string[] = [
  "\u001b]52;c;Y2xpcA==\u0007",
  "\u001b]0;pwned\u0007",
  "\u009b31m",
  "\u202e",
  "\u200b",
  "\u034f",
  "\u{E0041}",
];

/** Every planted character, one by one. */
export const PLANTED_CHARS: readonly string[] = [
  "\u001b",
  "\u0007",
  "\u009b",
  "\u202e",
  "\u200b",
  "\u034f",
  "\u{E0041}",
];

/** One string holding every planted control, between words a test can find. */
export const PLANTED_TEXT = `start${PLANTED.join("mid")}end`;

/**
 * Each planted character as `<code>:<whether text holds it>`, so a failing assertion
 * names the character that reached the output. Compare with {@link noneRaw}.
 */
export function rawMarks(text: string): string[] {
  return PLANTED_CHARS.map(
    (char) => `${(char.codePointAt(0) ?? 0).toString(16)}:${text.includes(char)}`,
  );
}

/** What {@link rawMarks} answers when no planted character is in the text. */
export const noneRaw: readonly string[] = PLANTED_CHARS.map(
  (char) => `${(char.codePointAt(0) ?? 0).toString(16)}:false`,
);
