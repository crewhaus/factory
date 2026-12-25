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

/** Code points HFS+ leaves out when it compares two names. */
const IGNORED_BY_HFS = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;
const NOT_ASCII = /[\u0080-\uFFFF]/;

/**
 * One name as a filesystem that does not tell names apart compares it, so a
 * root is found under the spellings that open it, including a name that does
 * not exist yet (there is no stored spelling to read): Unicode normal form C,
 * the full case fold APFS uses (`ſ` is `s`, `ß` is `ss`, `ﬁ` is `fi`), without
 * the code points HFS+ ignores, the stream Windows reads after a `:` or the
 * dots and spaces it trims from a name's end. A name that is only dots and
 * spaces is kept as written, and so is one that would fold to nothing, `.` or
 * `..`: it is a name, and a path must not climb out of a root through it. This
 * only ever widens what the floor catches. One pass over the string: a name
 * can be model-written and long.
 */
export function foldedName(name: string): string {
  const stream = name.indexOf(":");
  const bare = stream > 0 ? name.slice(0, stream) : name;
  let end = bare.length;
  while (end > 0 && (bare[end - 1] === "." || bare[end - 1] === " ")) end--;
  const trimmed = end === 0 ? name : bare.slice(0, end);
  if (!NOT_ASCII.test(trimmed)) return trimmed.toLowerCase();
  const folded = trimmed
    .replace(IGNORED_BY_HFS, "")
    .normalize("NFC")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .replaceAll("\u03C2", "\u03C3")
    .normalize("NFC");
  return folded === "" || folded === "." || folded === ".." ? name : folded;
}

/** Do two absolute paths hold the same names, each compared by {@link foldedName}? */
export function sameNames(a: string, b: string): boolean {
  if (a === b) return true;
  const [mine, theirs] = [a.split(path.sep), b.split(path.sep)];
  return (
    mine.length === theirs.length &&
    mine.every((name, i) => foldedName(name) === foldedName(theirs[i] as string))
  );
}
