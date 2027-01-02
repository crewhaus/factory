/**
 * A harness's state directory (`.crewhaus`), told from a path's names alone, and what a tool
 * answers when a conversation that used a person's profile notes may not write there.
 *
 * The file tools of such a conversation write nothing below the directory, since a copy of it
 * keeps what lies there. The one exception is its worktrees, where its work on a repository goes:
 * no copy keeps those. permission-engine's `notesKeptOut` and {@link keptPlaces} go by the same
 * {@link inWorktreeOf}.
 */
import { foldLetters, foldedName } from "./names";

/** The name of a harness's state directory, as {@link foldedName} spells it. */
const STATE_DIRECTORY = ".crewhaus";

/** Is `name`, as a volume that folds names reads it, a state directory's? */
export function isStateDirectoryName(name: string): boolean {
  return foldedName(name) === STATE_DIRECTORY;
}

/** Do the names from `at` on lead strictly inside `workspaces/<name>/wt/`? */
function leadsIntoWorktree(names: readonly string[], at: number): boolean {
  return (
    names.length > at + 3 &&
    foldedName(names[at] as string) === "workspaces" &&
    foldedName(names[at + 2] as string) === "wt"
  );
}

/**
 * Does a path of these names lie in a state directory, or is it one, wherever that stands among
 * them? Each is asked by itself, so one that lies in a worktree of another counts.
 */
export function inStateDirectory(names: readonly string[]): boolean {
  return names.some((name, at) => isStateDirectoryName(name) && !leadsIntoWorktree(names, at + 1));
}

/**
 * Do `below`, the names that lead down from a state directory, lead into one of its worktrees
 * (strictly inside `workspaces/<name>/wt/`), and into no state directory there?
 */
export function inWorktreeOf(below: readonly string[]): boolean {
  return leadsIntoWorktree(below, 0) && !inStateDirectory(below);
}

/** What stands beside a name and makes it part of a longer one. */
const NAME_BEFORE = /[\p{L}\p{N}._-]$/u;
const NAME_AFTER = /^[\p{L}\p{N}._-]/u;
/** What makes a name a directory's, whatever stands before it. */
const SEPARATOR_AFTER = /^[\\/]/;

/**
 * Does `.crewhaus` stand in `text` as a name of its own, in any letter case: a path, a command
 * line, a sentence? It does too where a separator follows it, whatever stands before it
 * (`-C.crewhaus/skills`), and where percent escapes spell it. `my.crewhaus.dev` and
 * `.crewhaus-shared` name something else. One pass over the text, and one more over the text with
 * its escapes undone once.
 *
 * It goes by the name alone and errs on the side of a hit.
 */
export function namesStateDirectory(text: string): boolean {
  if (namesItAsWritten(text)) return true;
  return text.includes("%") && namesItAsWritten(text.replace(ESCAPED, unescaped));
}

/** A run of percent escapes, and the characters it stands for. */
const ESCAPED = /(?:%[0-9a-f]{2})+/gi;
const unescaped = (run: string): string =>
  Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8");

function namesItAsWritten(text: string): boolean {
  const folded = foldLetters(text);
  for (
    let at = folded.indexOf(STATE_DIRECTORY);
    at >= 0;
    at = folded.indexOf(STATE_DIRECTORY, at + STATE_DIRECTORY.length)
  ) {
    const end = at + STATE_DIRECTORY.length;
    // Two units on each side: a letter may take both.
    const after = folded.slice(end, end + 2);
    if (SEPARATOR_AFTER.test(after)) return true;
    if (!NAME_BEFORE.test(folded.slice(Math.max(0, at - 2), at)) && !NAME_AFTER.test(after)) {
      return true;
    }
  }
  return false;
}

/** Why such a call is not run, and what to do instead. It names no note, person or grant. */
export const NOTES_KEPT_OUT =
  "this conversation used private notes, and what it writes into the harness's own folder (.crewhaus) would end up in its backups. Save it somewhere else in the working folder. No rule can allow that.";

/** The refusal of a call to `tool` for {@link NOTES_KEPT_OUT}. */
export function notesKeptOutRefusal(tool: string): string {
  return `\`${tool}\` was not run: ${NOTES_KEPT_OUT}`;
}
