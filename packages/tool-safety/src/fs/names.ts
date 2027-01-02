import * as path from "node:path";

/**
 * Names and paths read as text, with nothing asked of the disk.
 */

/** True when `child` is `parent` or below it. Both absolute and normalised. */
export function isWithin(parent: string, child: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(prefix);
}

/** Code points nobody sees, those HFS+ leaves out when it compares two names among them. */
const IGNORED = /\p{Default_Ignorable_Code_Point}/gu;
const NOT_ASCII = /[\u0080-\uFFFF]/;

/**
 * One name as a filesystem that does not tell names apart compares it, so a
 * root is found under the spellings that open it, including a name that does
 * not exist yet (there is no stored spelling to read): the full case fold APFS
 * uses (`ſ` is `s`, `ß` is `ss`, `ﬁ` is `fi`), done letter by letter with the
 * marks taken off and put in order; then the code points nobody sees are left
 * out, and what is left is composed (Unicode normal form C). The stream Windows
 * reads after a `:` and the dots and spaces it trims from a name's end are left
 * out before any of this. A name that is only dots and
 * spaces is kept as written, and so is one that would fold to nothing, `.` or
 * `..`: it is a name, and a path must not climb out of a root through it. Names
 * spelled alike fold alike, so comparing this way holds all that comparing the
 * text does. One pass over the string: a name can be model-written and long.
 */
export function foldedName(name: string): string {
  const stream = name.indexOf(":");
  const bare = stream > 0 ? name.slice(0, stream) : name;
  let end = bare.length;
  while (end > 0 && (bare[end - 1] === "." || bare[end - 1] === " ")) end--;
  const trimmed = end === 0 ? name : bare.slice(0, end);
  const folded = foldLetters(trimmed);
  return folded === "" || folded === "." || folded === ".." ? name : folded;
}

/** The letters of a text folded as {@link foldedName} folds a name's, and nothing cut off it. */
export function foldLetters(text: string): string {
  if (!NOT_ASCII.test(text)) return text.toLowerCase();
  return text
    .normalize("NFD")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .replaceAll("\u03C2", "\u03C3")
    .replace(IGNORED, "")
    .normalize("NFC");
}

/**
 * Are two names one but for how they are spelled, as {@link foldedName} reads
 * them? A name with a `:` is not one without: what follows it may be a stream,
 * which is not the file.
 */
export function sameName(a: string, b: string): boolean {
  return a === b || (foldedName(a) === foldedName(b) && a.includes(":") === b.includes(":"));
}
