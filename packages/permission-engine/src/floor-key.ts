/**
 * How the permission engine's floors spell a path before they compare it: one key per place,
 * with nothing asked of the disk.
 */
import { foldedName } from "@crewhaus/tool-safety/fs";

/** A Windows drive path (`C:\srv\ws`, `C:/srv/ws`, the bare `C:`): absolute, as the runtime's canonicaliser spells a path on Windows. */
export const DRIVE_PATH = /^[A-Za-z]:(?:[\\/]|$)/;

/**
 * A path as the floor compares it: `\\` as `/`, `.` and `..` collapsed, no
 * trailing `/`, in Unicode normal form C (a name spelled with a combining
 * accent is the precomposed one, as on macOS), and with each name folded
 * ({@link foldedName}) where the filesystem does not tell names apart by case.
 * One pass over the string, and no `node:path`: the path is model-written and
 * can be long.
 *
 * A drive path is absolute, as a UNC one (`\\host\share`) is: its key is
 * `/c:/srv/ws`, the drive lower-cased (a letter names one drive in either case)
 * and held as the first name, which no `..` pops. The workspace root's own
 * Windows spelling is therefore the workspace root, which is left to the rules.
 * `drives: false` reads one as written, relative: a directory named `C:` on
 * POSIX, where `C:/../x` is `x`. `between` is what stands between two names:
 * `/` alone where a `\` is part of one ({@link placeKey}).
 */
export function floorKey(
  path: string,
  fold: boolean,
  drives = true,
  between: RegExp | string = /[\\/]/,
): string {
  const drive = drives && DRIVE_PATH.test(path);
  const absolute = drive || path.startsWith("/") || path.startsWith("\\");
  const names: string[] = drive ? [path.slice(0, 2).toLowerCase()] : [];
  const pinned = names.length;
  for (const written of (drive ? path.slice(2) : path).split(between)) {
    const name = fold ? foldedName(written) : written;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      if (names.length > pinned && names[names.length - 1] !== "..") names.pop();
      else if (!absolute) names.push("..");
      continue;
    }
    names.push(name);
  }
  const joined = `${absolute ? "/" : ""}${names.join("/")}`;
  return (joined === "" ? "." : joined).normalize("NFC");
}

/**
 * The key of a place whose names stand between the `/` in it, as a place `textLanding` gives is
 * spelled: a name on POSIX may hold a `\`, and one that does is still one name. A root is
 * compared with such keys by this key too. A Windows drive or share has no such names, and its
 * key is its {@link floorKey}.
 */
export function placeKey(place: string, fold: boolean): string {
  const windows = DRIVE_PATH.test(place) || place.startsWith("\\");
  return windows ? floorKey(place, fold) : floorKey(place, fold, true, "/");
}

/**
 * The keys a root, or a path a tool declares, is compared by: nothing in a spelling says which
 * system reads it. Its {@link floorKey}, where a `\` stands between two names, and its
 * {@link placeKey}, where it is part of one. Without a `\` the two are the same.
 */
export function pathKeys(path: string, fold: boolean): ReadonlyArray<string> {
  const key = floorKey(path, fold);
  if (!path.includes("\\")) return [key];
  const place = placeKey(path, fold);
  return place === key ? [key] : [key, place];
}

/** Whether `path` is `root` or lies under it (both {@link floorKey}s, or both {@link placeKey}s). */
export function liesUnder(path: string, root: string): boolean {
  if (path === root) return true;
  return root === "/" ? path.startsWith("/") : path.startsWith(`${root}/`);
}
