/**
 * The marks Home leaves where it hides a part of something: `[redacted]` for a value under a
 * credential's name, `***` for one with a credential's shape, and `«NAME»` for one a harness's
 * environment or spec holds. What holds one is a view of what is stored: it is read only, and
 * is never saved back.
 *
 * A name is any run without a space or guillemets, because an inherited variable can be
 * `ProgramFiles(x86)`. A real `«word»` also matches, and that costs only an edit here.
 */

/** The same marks as the server's own list. A test holds the two together. */
const MARK_RE = /\[redacted\]|\*\*\*|«[^«»\s]+»/;

/** The first mark a text holds, or null. */
export const markIn = (text) =>
  typeof text === "string" ? (MARK_RE.exec(text)?.[0] ?? null) : null;
