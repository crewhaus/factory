import { statSync } from "node:fs";
import * as path from "node:path";

/**
 * Whether two paths name the same file or directory.
 *
 * A resolved path keeps the spelling it was asked with, and a filesystem that
 * folds case (or two forms of an accented letter) opens one entry under many
 * spellings. So places are told apart by the device and inode of what is
 * there, links followed, and by their text only where nothing is there or the
 * filesystem gives no inode.
 */

let asked: ((p: string) => void) | undefined;

/** Device and inode of what `p` leads to; undefined when nothing can be asked there. */
function identity(p: string): string | undefined {
  asked?.(p);
  try {
    const { dev, ino } = statSync(p, { bigint: true });
    return ino === 0n ? undefined : `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/**
 * One key for every spelling of a place, for a Map or a Set. An entry that is
 * not there has only its text, so a place is keyed after it was found to exist.
 */
export function placeKey(p: string): string {
  return identity(p) ?? p;
}

/** Do `a` and `b` lead to the same file or directory? A second name of a file (a hard link) does. */
export function samePlace(a: string, b: string): boolean {
  if (a === b) return true;
  const mine = identity(a);
  return mine !== undefined && mine === identity(b);
}

/**
 * Are `a` and `b` one entry of one directory: the same file or directory, in
 * directories that are the same? A second name elsewhere is not.
 */
export function sameEntry(a: string, b: string): boolean {
  return samePlace(a, b) && samePlace(path.dirname(a), path.dirname(b));
}

/**
 * The first of directories `dirs` that is `there` or holds it, and the path of
 * `there` below it. Each directory above `there` is compared as a place, so
 * none has to be spelled like another. `there` is the part of a path a walk
 * found on the disk, never the names below it: those were not looked up, so
 * nothing is known of where they lead. It is no longer than the system takes,
 * which bounds the questions asked here.
 */
export function holderOf(
  dirs: readonly string[],
  there: string,
): { readonly dir: string; readonly rel: string } | undefined {
  const wanted = new Map<string, string>();
  for (const dir of dirs) {
    const id = identity(dir);
    if (id !== undefined && !wanted.has(id)) wanted.set(id, dir);
  }
  if (wanted.size === 0) return undefined;
  for (let at = there; ; ) {
    const dir = wanted.get(identity(at) ?? "");
    if (dir !== undefined) return { dir, rel: path.relative(at, there) };
    const up = path.dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

/** Test seam: `seen` gets each path asked about, so a test can count them. `undefined` ends it. */
export function _onPlaceAskedForTest(seen: ((p: string) => void) | undefined): void {
  asked = seen;
}
