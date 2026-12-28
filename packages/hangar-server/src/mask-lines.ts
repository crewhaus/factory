/**
 * What is hidden of a text that YAML can't read, or may read otherwise than it was meant: a draft
 * being typed, a file cut short or damaged ({@link hiddenUnread}), and a text that was never meant
 * to be YAML, which has no entries: a note, a log, a command ({@link hiddenInProse}).
 *
 * The structure of a damaged file can't be relied on, so none is looked for. The text is shown up to
 * the first line that names a credential, a credential's flag or an environment map, wherever on the
 * line that stands, or that has an anchor (`&name`), since its value may be used under any name. Behind
 * that, everything is hidden up to the next top-level entry: a line that begins at the margin with a
 * plain name and a colon, and names none of them. Such a line ends nothing when it has a value of its
 * own and the next line is no top-level entry, since it may then be a part of what is hidden. And
 * nothing ends it once a hidden line leaves a quote, a bracket or a comment open, has a tab in its
 * indentation or is the mark of a merge.
 */
import type { Stretch } from "@crewhaus/spec-patch";
import { REDACTED_YAML_SCALAR, isReference, lineAt, namedAt, quoteEnd } from "./mask-words";

/** Said once, where the first value is hidden. */
const UNREAD_NOTE = " # This file can't be read as YAML or JSON, so more than usual is hidden.";

const TOP_ENTRY_RE = /^[A-Za-z_][A-Za-z0-9_-]*:(?:[ \t]+|$)/;
/** The sign of an anchor, and what stands in front of one that is none: a word, a query or `2>&1`. */
const ANCHOR_RE = /&(?=[^\s&])/g;
const NO_ANCHOR_RE = /[\p{L}\p{N}=>&]/u;
const MERGE_MARK_RE = /^(?:<{7}|\|{7}|={7}|>{7})(?:[ \t]|$)/;

/** Whether a line may leave a quote, a bracket or a comment open. In doubt it does. */
function leavesOpen(body: string): boolean {
  let brackets = 0;
  const lastEnd = body.lastIndexOf("*/");
  for (let at = 0; at < body.length; at += 1) {
    const c = body.charAt(at);
    if (c === '"' || c === "'" || c === "`") {
      // A quote right behind a word opens nothing, so another one is missing or too many.
      if (/[\p{L}\p{N}]/u.test(body.charAt(at - 1))) return true;
      const end = quoteEnd(body, at);
      if (end === -1) return true;
      at = end - 1;
    } else if (c === "{" || c === "[" || c === "(") brackets += 1;
    else if (c === "}" || c === "]" || c === ")") brackets = Math.max(0, brackets - 1);
    else if (c === "\r") return true;
    // A bracket that a comment closes is open.
    else if (c === "#" || c === "/") {
      if (brackets > 0) return true;
      if (body.charAt(at + 1) === "*" && lastEnd < at + 2) return true;
    }
  }
  return brackets > 0;
}

/**
 * Where on a line what is hidden begins, or `undefined` when the line names nothing and has no anchor.
 * `asEntry` is {@link namedAt}'s.
 */
export function hidesFrom(body: string, asEntry = false): number | undefined {
  const value = namedAt(body, asEntry);
  for (const { index } of body.matchAll(ANCHOR_RE)) {
    if (!NO_ANCHOR_RE.test(body.charAt(index - 1))) return Math.min(value ?? index, index);
  }
  return value;
}

/** What is hidden of `text`, whose lines begin at `starts`. */
export function hiddenUnread(text: string, starts: readonly number[]): Stretch[] {
  const hidden: Stretch[] = [];
  const isLast = (i: number): boolean => i + 1 >= starts.length;
  /** Whether the next line that is neither blank nor a comment is a top-level entry, or none is left. */
  const goesOnAtTop = (i: number): boolean => {
    for (let next = i + 1; !isLast(next); next += 1) {
      const { body } = lineAt(text, starts, next);
      if (!/^[ \t]*(?:#|$)/.test(body)) return TOP_ENTRY_RE.test(body);
    }
    return true;
  };
  let isHiding = false;
  let endsNowhere = false;
  for (let i = 0; !isLast(i); i += 1) {
    const { body, from } = lineAt(text, starts, i);
    const indent = body.search(/[^ \t]/);
    if (indent === -1) continue;
    const named = hidesFrom(body);
    if (!isHiding && named === undefined) continue;
    endsNowhere ||=
      body.slice(0, indent).includes("\t") || MERGE_MARK_RE.test(body) || leavesOpen(body);
    if (isHiding && !endsNowhere && named === undefined) {
      const entry = TOP_ENTRY_RE.exec(body)?.[0];
      isHiding = entry === undefined || (entry.length < body.length && !goesOnAtTop(i));
      if (!isHiding) continue;
    }
    const start = isHiding ? indent : (named as number);
    isHiding = true;
    if (start === body.length) continue;
    const end = from + body.length;
    const isFirst = hidden.length === 0;
    hidden.push([from + start, end, REDACTED_YAML_SCALAR]);
    // At the end of the line, so that it stays when more of the line is hidden.
    if (isFirst) hidden.push([end, end, UNREAD_NOTE]);
  }
  return hidden;
}

/**
 * What is hidden of a text that was never meant to be YAML: on each line what stands behind the first
 * name of a credential that has a colon or a `=`, or behind its flag, up to the end of that line. The
 * name of a variable stays when nothing else stands there.
 */
export function hiddenInProse(text: string, starts: readonly number[]): Stretch[] {
  const hidden: Stretch[] = [];
  for (let i = 0; i + 1 < starts.length; i += 1) {
    const { body, from } = lineAt(text, starts, i);
    const at = namedAt(body, true);
    if (at === undefined || at === body.length) continue;
    if (isReference(body.slice(at).replace(/^(["'])(.*)\1$/, "$2"), true)) continue;
    hidden.push([from + at, from + body.length, REDACTED_YAML_SCALAR]);
  }
  return hidden;
}
