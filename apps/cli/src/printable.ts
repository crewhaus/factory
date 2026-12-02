/**
 * Text as a terminal shows it. What a harness, an agent, a task or a record wrote (a
 * tool's name, a title, a state, a message, a log line) prints with every control,
 * bidirectional-text and other invisible character written as a visible escape, so a
 * reader sees what the value holds and the terminal never acts on it. The set is the
 * permission engine's {@link DISPLAY_CONTROL_RE}: C0 and C1 controls, DEL, bidirectional
 * marks, overrides and isolates, the format characters, the line and paragraph separators,
 * tag characters and every other default-ignorable code point.
 *
 * - {@link escapeControls} for one value: an id, a name, a title, a state, a pattern.
 * - {@link displayPattern} for a value a reader compares character by character.
 * - {@link printable} for a whole line at a command's exit, {@link printableLines} for text
 *   that holds several lines on purpose.
 * - {@link jsonSafe} and {@link jsonOut} for `--json`.
 * - {@link exitLines} for every line a command returns, at its one exit.
 */

import { DISPLAY_CONTROL_RE, holdsDisplayControl } from "@crewhaus/permission-engine";

/** Every character {@link DISPLAY_CONTROL_RE} names, matched throughout a string. */
const DISPLAY_CONTROLS = new RegExp(DISPLAY_CONTROL_RE.source, "gu");

/** One code point as `\uXXXX`, or `\u{XXXXX}` above U+FFFF, in lowercase hex. */
function escapeCodePoint(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  const hex = code.toString(16);
  return code > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
}

/**
 * `text` with each control, bidirectional-text or other invisible character written as
 * `\uXXXX`, or as `\u{XXXXX}` above U+FFFF, in lowercase hex. Newline and tab are
 * written as escapes too: one value prints on one line.
 */
export function escapeControls(text: string): string {
  return text.replace(DISPLAY_CONTROLS, escapeCodePoint);
}

/**
 * A rule's pattern, or another value a rule's line prints (its end), as a line prints
 * it: as it is, or, when it holds a control, bidirectional-text or other invisible
 * character, as a JSON string with every such character escaped, so a terminal shows
 * what the value holds rather than acting on it.
 */
export function displayPattern(text: string): string {
  return holdsDisplayControl(text) ? escapeControls(JSON.stringify(text)) : text;
}

/**
 * One printed line: every display control except tab written as {@link escapeControls}
 * writes it. A newline is escaped too, so a value's own line break never starts a second
 * line. Output that holds several lines on purpose is split on `"\n"` before it gets here.
 */
export function printable(line: string): string {
  return line.replace(DISPLAY_CONTROLS, (char) => (char === "\t" ? char : escapeCodePoint(char)));
}

/**
 * Output that holds several lines on purpose, each line through {@link printable}: its
 * line breaks stay, and every other display control prints as an escape. A value that
 * may hold a line break of its own goes through {@link escapeControls} before it is
 * joined into the text.
 */
export function printableLines(text: string): string {
  return text.split("\n").map(printable).join("\n");
}

/**
 * JSON output with every display control except newline escaped as `\uXXXX` per UTF-16
 * code unit, so it stays valid JSON and parses back to the same value: an astral tag
 * character becomes its surrogate pair (`\udb40\udc41`). Newline is the layout of
 * `JSON.stringify(value, null, 2)` and stays. A plain text line printed under `--json`
 * (a usage or refusal line) passes through here too, and shows its controls as escapes.
 */
export function jsonSafe(text: string): string {
  return text.replace(DISPLAY_CONTROLS, (char) => {
    if (char === "\n") return char;
    let out = "";
    for (let i = 0; i < char.length; i++) {
      out += `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`;
    }
    return out;
  });
}

/** `value` as indented JSON, with its display controls escaped ({@link jsonSafe}). */
export function jsonOut(value: unknown): string {
  return jsonSafe(JSON.stringify(value, null, 2));
}

/**
 * A command's lines as they reach the terminal: each through {@link jsonSafe} under
 * `--json`, else through {@link printable}. The one pass at a command's exit.
 */
export function exitLines(lines: readonly string[], json: boolean): string[] {
  return lines.map(json ? jsonSafe : printable);
}
