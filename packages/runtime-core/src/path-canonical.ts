/**
 * Where a path-kind operative value really lands, for the permission gate.
 *
 * The matcher (`@crewhaus/tool-permission-matcher`) and the subject builder
 * (`preparePermissionSubject` in `@crewhaus/tool-executor`) are pure — the
 * worker runtime runs them on a Cloudflare Worker, where there is no
 * filesystem to ask. Following symlinks needs one, so it lives here, in the
 * Node runtime that owns the workspace, and is handed to the subject builder
 * as its `canonicalizePath`.
 *
 * A path is resolved against the workspace root, `..` collapsed, and its
 * directories followed through symlinks (the deepest one that exists is
 * realpath'd) — so it names the place the tool will actually touch — then
 * written relative to the workspace. The OS follows each link before it applies
 * the `..` after it, so a path with a `..` after a name is walked that way too,
 * and where it lands apart from the collapsed reading, that place is one more
 * value: an allow has to cover both, and a deny fires on either. When the last
 * component exists, it is written the way the directory stores it: on a
 * filesystem that ignores case or Unicode normal form (macOS, Windows), `.ENV`
 * opens `.env`, and a rule about `.env` must see that. When the last component
 * is itself a symlink, its target is one more value. A path that ends up
 * outside the workspace is flagged; the matcher never lets it satisfy an allow
 * rule and always lets it satisfy a deny or ask. So is one whose destination
 * cannot be told, for whatever reason, and it may lie anywhere: the permission
 * engine's floors read it as a walk of every root ({@link readWorkspacePath}).
 * A path on a filesystem that ignores case (or where that cannot be told) is
 * marked `caseInsensitive`, so a deny or ask compares it ignoring case — the
 * name a tool is about to CREATE has no stored spelling to read. A path that
 * names an existing file (or a link to one) is marked `notDirectory`: a tool
 * that walks what a directory holds finds nothing beneath it.
 *
 * The workspace root can itself be reached another way — the shell's `$PWD`
 * through a symlinked directory, or a top-level symlink such as macOS's
 * `/tmp` → `/private/tmp` — and a rule may name it that way:
 * `alwaysDeny Write(/tmp/ws/.crewhaus/**)` while the runtime's cwd reads
 * `/private/tmp/ws`. The same location under each of those spellings of the
 * root is a further spelling, so such a deny is not dodged by a relative
 * path. (A spelling, not a canonical value: it widens what a deny or ask
 * catches, never what an allow grants.)
 */
import { type Stats, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import * as path from "node:path";
import type { TextReadingOptions } from "@crewhaus/permission-engine";
import type { ApprovalPlace } from "@crewhaus/session-store";
import type {
  PathCanonicalizer,
  ProgramPathReader,
  ProgramPathReading,
} from "@crewhaus/tool-executor";
import { PATH_MAX, foldedName, lstatEntry, physicalPath } from "@crewhaus/tool-safety/fs";

type OperativeValue = ReturnType<PathCanonicalizer>[number];

function toPosix(p: string): string {
  return path.sep === "\\" ? p.split(path.sep).join("/") : p;
}

/**
 * The longest path this reads, in UTF-16 code units. A tool that folds or walks a longer
 * text itself could still open it, so the path may lie anywhere ({@link ANYWHERE_PLACE}). It
 * is twice {@link PATH_MAX}: a relative path is read here with the workspace's own path in
 * front, which is no part of the text the OS is handed. Written out as every tool package
 * writes it, so that one comparison holds all of them together.
 */
export const MAX_PATH_CHARS =
  2 * (process.platform === "darwin" ? 1_024 : process.platform === "win32" ? 32_767 : 4_096);

/** Top-level symlinks and the directory each resolves to, read once per process. */
let topLevelLinksRead: ReadonlyArray<readonly [string, string]> | undefined;

function topLevelLinks(): ReadonlyArray<readonly [string, string]> {
  if (topLevelLinksRead !== undefined) return topLevelLinksRead;
  const out: Array<readonly [string, string]> = [];
  const top = path.parse(path.resolve("/")).root;
  try {
    for (const entry of readdirSync(top, { withFileTypes: true })) {
      if (!entry.isSymbolicLink()) continue;
      const link = path.join(top, entry.name);
      try {
        out.push([link, realpathSync(link)]);
      } catch {
        // A dangling top-level link names no directory a workspace is in.
      }
    }
  } catch {
    // An unreadable root has no aliases to offer.
  }
  topLevelLinksRead = out;
  return out;
}

/** Where the workspace root's other spellings come from; tests pass their own. */
export type RootSpellingSources = {
  /** The shell's logical working directory. Default `process.env.PWD`. */
  readonly pwd?: string | undefined;
  /** Top-level symlinks and their resolved targets. Default: read from `/`. */
  readonly topLevelLinks?: ReadonlyArray<readonly [string, string]>;
};

/**
 * The other absolute spellings of the workspace root `rootReal` (already
 * realpath'd): the root as given, `$PWD` when it resolves to the root, and
 * the root under each top-level symlink whose target contains it.
 */
function rootAliases(rootAbs: string, rootReal: string, sources: RootSpellingSources): string[] {
  const out = new Set<string>();
  if (rootAbs !== rootReal) out.add(rootAbs);
  const pwd = "pwd" in sources ? sources.pwd : process.env["PWD"];
  if (pwd !== undefined && path.isAbsolute(pwd)) {
    try {
      if (realpathSync(pwd) === rootReal) out.add(path.resolve(pwd));
    } catch {
      // A $PWD that no longer resolves names nothing.
    }
  }
  for (const [link, target] of sources.topLevelLinks ?? topLevelLinks()) {
    if (rootReal === target) out.add(link);
    else if (rootReal.startsWith(target.endsWith(path.sep) ? target : `${target}${path.sep}`)) {
      out.add(`${link}${rootReal.slice(target.length)}`);
    }
  }
  out.delete(rootReal);
  return [...out];
}

/** The workspace root with its links followed; as named where it cannot be walked. */
function realRootOf(rootAbs: string): string {
  try {
    return realpathSync(rootAbs);
  } catch {
    return rootAbs;
  }
}

/** A relative path that leaves its base: `..`, `../x`, or another drive. */
function climbsOut(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/** True when the NAME exists, whether or not a symlink there leads anywhere. */
function nameExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `p` names an existing entry that is not a directory, following a
 * symlink: nothing lies beneath it. A dangling link, or a name that is not
 * there, is not known to be a file, so a tool that walks directories may
 * still find something beneath it by the time it runs.
 */
function isNonDirectory(p: string): boolean {
  try {
    return !statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Where `target` would land with every symlink on the way followed — the
 * deepest ancestor that exists is resolved, a dangling link is followed a hop
 * by hand (a missing target is still a door), and the parts that do not exist
 * yet are appended. Mirrors `resolveLocation` in the tool packages' `paths.ts`,
 * which gives the path those tools open. Throws when the chain cannot be
 * resolved; the caller treats that as "cannot tell where it lands".
 */
function resolveLocation(target: string, depth = 0): string {
  if (depth > 40) throw new Error(`symlink chain at "${target}" is too long to resolve`);
  const { probe, tail } = deepestName(target);
  let real: string;
  try {
    real = realpathSync(probe);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const link = readlinkSync(probe);
    real = resolveLocation(path.resolve(realpathSync(path.dirname(probe)), link), depth + 1);
  }
  // One string, not one argument per name: Bun's `path.join` keeps only
  // (argument count mod 65,536) of its arguments, so 65,536 missing names
  // would give back `real` alone — a path the tool, whose own walk has one
  // name more, does not act on.
  return tail.length > 0 ? path.join(real, tail) : real;
}

/**
 * `target`, an absolute path, split where its deepest prefix that exists as
 * a NAME ends: that prefix, and the names below it, which do not exist, as
 * one string ("" when `target` itself exists). This is `path.dirname` and
 * `path.basename` worked by index on `target` itself: handing them each
 * shorter prefix in turn copied the rest of the path once per missing name,
 * the square of a count the caller picks.
 */
function deepestName(target: string): { readonly probe: string; readonly tail: string } {
  const top = path.parse(target).root.length;
  const isSep = (i: number): boolean => target[i] === "/" || target[i] === path.sep;
  let probe = target;
  let start = target.length;
  let stop = -1;
  while (!nameExists(probe)) {
    // `path.basename(probe)` is `target.slice(start, end)`, and
    // `path.dirname(probe)` is `target.slice(0, up)`.
    let end = probe.length;
    while (end > top && isSep(end - 1)) end--;
    if (stop < 0) stop = end;
    start = end;
    while (start > top && !isSep(start - 1)) start--;
    const up = start > top ? start - 1 : top;
    if (up === probe.length) break; // reached the filesystem root
    probe = target.slice(0, up);
  }
  return { probe, tail: stop < 0 ? "" : target.slice(start, stop) };
}

/** Two paths that are the same directory entry: same device, same inode. */
function sameEntry(a: string, b: string): boolean {
  try {
    const x = lstatSync(a);
    const y = lstatSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/** Case and Unicode normal form folded away — how a folding filesystem compares names. */
function foldName(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/**
 * How the directory `dir` stores the existing entry the caller named `name`:
 * `[name]` when that is an entry as spelled, otherwise the entry (or, for a
 * name with several hard links there, the entries) the filesystem resolved it
 * to — `.env` for `.ENV` on a case-insensitive volume. `undefined` when the
 * directory cannot be listed or no entry is that file: the caller cannot tell
 * which name a rule should see.
 */
function storedNames(dir: string, name: string): string[] | undefined {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return undefined;
  }
  if (entries.includes(name)) return [name];
  const at = path.join(dir, name);
  // A folding filesystem resolves `name` to an entry that folds the same way;
  // look at those first, and at every entry only if its folding is not ours.
  const folded = foldName(name);
  const likely = entries.filter((e) => foldName(e) === folded && sameEntry(path.join(dir, e), at));
  if (likely.length > 0) return likely;
  const any = entries.filter((e) => sameEntry(path.join(dir, e), at));
  return any.length > 0 ? any : undefined;
}

/**
 * Does the filesystem at `dir` treat names that differ only in letter case as
 * the same? Asked of the nearest existing directory whose own name has a
 * letter: its name with the case swapped either finds the same directory
 * (yes) or nothing (no). `undefined` when no such directory answers.
 */
function ignoresCase(dir: string): boolean | undefined {
  // `path.basename` and `path.dirname` worked by index on `dir`, as in
  // `deepestName`: `dir` can end in as many missing names as a caller wrote.
  const top = path.parse(dir).root.length;
  const isSep = (i: number): boolean => dir[i] === "/" || dir[i] === path.sep;
  let end = dir.length;
  for (;;) {
    let stop = end;
    while (stop > top && isSep(stop - 1)) stop--;
    let start = stop;
    while (start > top && !isSep(start - 1)) start--;
    const probe = dir.slice(0, end);
    const parent = dir.slice(0, start > top ? start - 1 : top);
    const base = dir.slice(start, stop);
    const swapped = [...base]
      .map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
      .join("");
    if (swapped !== base && nameExists(probe)) {
      const other = path.join(parent, swapped);
      if (!nameExists(other)) return false;
      return sameEntry(probe, other);
    }
    if (parent.length === end) return undefined;
    end = parent.length;
  }
}

/**
 * The value(s) `raw` names inside the workspace at `root`. Parent
 * directories are followed through symlinks — `build/link/app.ts` with
 * `build/link → ../src` IS `src/app.ts` for every tool. The last component is
 * not followed, because a tool that replaces or deletes it acts on the link
 * itself; but it is written the way its directory stores it when it exists
 * (`.ENV` is `.env` on macOS), and when it is a symlink, a tool that opens it
 * acts on the target instead, so the target is a second value. A path with a `..`
 * after a name is also read where the OS lands it, each link followed before the
 * `..` after it: `lnk/../x.ts` with `lnk → /srv/inner` names `x.ts` and
 * `/srv/x.ts`, and the place, where it differs, is a value of its own. An allow has
 * to cover every value, and a deny fires on any. The name as written stays a
 * spelling a deny also fires on.
 */
export function canonicalWorkspacePath(
  raw: string,
  root: string,
  rootSpellings: RootSpellingSources = {},
): OperativeValue[] {
  return readWorkspacePath(raw, root, rootSpellings).values;
}

/** The longest name a volume holds, in characters. */
const MAX_NAME_CHARS = 255;

/**
 * Is `name` longer than any a volume holds: an ASCII one past {@link MAX_NAME_CHARS}, or one as
 * long as a whole path? Any other that long may be a shorter one with its accents written apart.
 */
function longerThanAnyName(name: string): boolean {
  const bytes = Buffer.byteLength(name);
  return bytes >= PATH_MAX || (bytes > MAX_NAME_CHARS && bytes === name.length);
}

/**
 * Each place `raw` lands at ({@link landing}), as it is written and with its `..` collapsed, that
 * something may open. One this cannot tell is {@link ANYWHERE_PLACE}, and so is one whose own path
 * is as long as the system's limit: the OS says nothing of it.
 */
function landings(raw: string, rootAbs: string, follow: boolean): string[] {
  if (raw.length > MAX_PATH_CHARS) return [ANYWHERE_PLACE];
  const rootReal = realRootOf(rootAbs);
  const known = { lexical: rootReal, physical: rootReal };
  const texts = new Set([raw, path.resolve(rootAbs, raw), path.resolve(rootReal, raw)]);
  const places = [...texts].map((text) => landing(text, rootReal, follow, known));
  return [...new Set(places)]
    .filter((at) => at !== UNRESOLVED_PLACE)
    .map((at) => (Buffer.byteLength(at) >= PATH_MAX ? ANYWHERE_PLACE : at));
}

/**
 * May an entry have the very name `raw` ends in (`isThere` of a `PathCanonicalizer`), at one of
 * its {@link landings}? One {@link longerThanAnyName} is not there.
 */
function mayBeThere(raw: string, rootAbs: string): boolean {
  if (longerThanAnyName(path.basename(raw))) return false;
  return landings(raw, rootAbs, false).some((at) => at === ANYWHERE_PLACE || nameExists(at));
}

/**
 * The names in the directory `raw` leads to (`namesIn` of a `PathCanonicalizer`), at each of its
 * {@link landings}: none where no directory is there, and `undefined` where one cannot be listed.
 */
function namesIn(raw: string, rootAbs: string): string[] | undefined {
  const names = new Set<string>();
  for (const at of landings(raw, rootAbs, true)) {
    if (at === ANYWHERE_PLACE) return undefined;
    try {
      for (const name of readdirSync(at)) names.add(name);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
  }
  return [...names];
}

/** `read` with what a `PathCanonicalizer` says of a pattern's names, in the workspace at `root`. */
function withNames(read: (raw: string) => OperativeValue[], root: string): PathCanonicalizer {
  const rootAbs = path.resolve(root);
  return Object.assign(read, {
    isThere: (raw: string) => mayBeThere(raw, rootAbs),
    namesIn: (raw: string) => namesIn(raw, rootAbs),
    roots: () => {
      const rootReal = realRootOf(rootAbs);
      return [rootReal, ...rootAliases(rootAbs, rootReal, {})].map(toPosix);
    },
  });
}

/** The values a rule reads, and the absolute places they stand for (see {@link ApprovalPlace}). */
type WorkspacePathReading = {
  readonly values: OperativeValue[];
  /** Absolute places, and {@link UNRESOLVED_PLACE} or {@link ANYWHERE_PLACE} for one that cannot be told. */
  readonly places: string[];
  /** The place `raw` names on its face: the root joined to it, `..` collapsed, no link followed. */
  readonly asWritten: string;
};

/**
 * How a place reads where nothing opens the path: it runs into a loop of links, a directory
 * this process may not search, or a name longer than its volume holds. The path as written
 * follows, so an approval is bound to it, and no longer covers the call once the path opens
 * something.
 */
export const UNRESOLVED_PLACE = "unresolved:";

/**
 * How a place reads where the path may open, and where it lands cannot be told. The path as
 * written follows. An approval never covers it.
 */
export const ANYWHERE_PLACE = "anywhere:";

/** Is `at` a place, and not one of the two marks that there is none? */
function isPlace(at: string): boolean {
  return !at.startsWith(UNRESOLVED_PLACE) && !at.startsWith(ANYWHERE_PLACE);
}

/**
 * A name right below `/` that starts with a dot. macOS reads what follows some of them from
 * somewhere else (`/.vol/<device>/<inode>`, `/.nofollow/…`, `/.resolve/<flags>/…`), and keeps
 * nothing behind any of them that a tool works on: where such a path leads is not worked out.
 */
const ROOT_DOT_NAME = /^\/\.[^/]+/;

/**
 * Where macOS keeps a second name for a directory that is no link: the data volume
 * (`/System/Volumes/Data/Users` is `/Users`). Compared as the volume compares names.
 */
const SECOND_NAME = /^\/system\/volumes\//iu;

/**
 * The directories that hold the whole disk: a walk of one reaches what a walk of `/`
 * does, and the system gives it no other name.
 */
const WHOLE_DISK = /^\/system(?:\/volumes(?:\/data)?)?$/iu;

function holdsWholeDisk(place: string): boolean {
  return process.platform === "darwin" && WHOLE_DISK.test(place);
}

/** The most links one path is followed through. */
const MAX_LINKS = 40;

/** A directory as it is named, and with every link in its name followed. */
type Located = { readonly lexical: string; readonly physical: string };

/**
 * Where the OS lands a path, a relative one read from the directory `from`: each link along it
 * is followed before the `..` after it, the last name only with `follow`, and names that are
 * not there stay as they are written. `known` saves walking down to a directory whose place is
 * known. The walk goes name by name, as the file tools' own does, so it follows a text longer
 * than the OS would take. For a path with no place it gives the mark that says why:
 *
 * - {@link UNRESOLVED_PLACE}: nothing opens the path ({@link opensNothing});
 * - {@link ANYWHERE_PLACE}: something may, and this walk cannot say where. The path comes to a
 *   {@link ROOT_DOT_NAME}, to a {@link SECOND_NAME} the system gives no other name for, to a
 *   directory whose own path is longer than {@link PATH_MAX}, which a link still leads to, or
 *   to an error that says no more.
 */
function landing(raw: string, from: string, follow: boolean, known?: Located): string {
  try {
    return process.platform === "darwin"
      ? systemWalk(raw, from, follow)
      : walkByName(raw, from, follow, known);
  } catch (error) {
    return opensNothing(error as NodeJS.ErrnoException) ? UNRESOLVED_PLACE : ANYWHERE_PLACE;
  }
}

/**
 * Does the error a walk ended in mean that nothing opens the path: a loop of links, a
 * directory this process may not search, or a name longer than its volume holds?
 */
function opensNothing({ code, path: at }: NodeJS.ErrnoException): boolean {
  if (code === "ELOOP" || mayNotSearch({ code })) return true;
  // Of a path short enough to be one, the last name is what is too long.
  return code === "ENAMETOOLONG" && typeof at === "string" && Buffer.byteLength(at) < PATH_MAX;
}

/** Is the error that of a directory this process may not search? */
function mayNotSearch({ code }: { readonly code?: string | undefined }): boolean {
  return code === "EACCES" || code === "EPERM";
}

/** What `ask` says of an entry; `undefined` where this process may not search for it. */
function whereSearched<T>(ask: () => T): T | undefined {
  try {
    return ask();
  } catch (error) {
    if (mayNotSearch(error as NodeJS.ErrnoException)) return undefined;
    throw error;
  }
}

/** What a {@link systemWalk} asks of the disk, and what the system reads in a way of its own. */
type WalkedDisk = {
  /** The entry at `at`, whose last name is `name`, not followed; `undefined` where there is none. */
  readonly entryAt: (at: string, name: string) => Pick<Stats, "isSymbolicLink"> | undefined;
  readonly linkText: (at: string) => string;
  /** May what follows `at` be read from somewhere else? With `last`, nothing follows it. */
  readonly readElsewhere: (at: string, last: boolean) => boolean;
  /** Has the directory `at` a name of its own to walk on from? */
  readonly hasSecondName: (at: string) => boolean;
  readonly realpath: (at: string) => string;
  /** Told of each link the walk comes to at the end of the path and goes on to follow. */
  readonly onLastLink?: (at: string) => void;
};

const MACOS_DISK: WalkedDisk = {
  entryAt: (at) => entryAt(at),
  linkText: (at) => readlinkSync(at),
  readElsewhere: (at) => ROOT_DOT_NAME.test(at),
  hasSecondName: (at) => SECOND_NAME.test(at),
  realpath: (at) => realpathSync(at),
};

/**
 * {@link landing} on macOS. What lies under a {@link SECOND_NAME} takes the name the system
 * gives it before the next name is read: the directory above `/System/Volumes/Data/Users` is
 * `/`. Every other name stays as it is written, since the system answers with any name of a
 * file that has several. A {@link textLandingReader} walks by it too, on other systems as well,
 * with a `disk` of its own.
 */
function systemWalk(raw: string, from: string, follow: boolean, disk = MACOS_DISK): string {
  const namesOf = (text: string): string[] =>
    text.split(path.sep === "\\" ? /[\\/]/ : "/").filter((name) => name !== "" && name !== ".");
  const rootOf = (text: string): string => path.parse(text).root;
  let names = namesOf(raw.slice(rootOf(raw).length));
  let at = path.isAbsolute(raw) ? rootOf(raw) : from;
  let links = 0;
  // The names from the first one that is not there: nothing lies below it, so none of them is
  // looked up, and they are joined once.
  const missing: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i] as string;
    if (name === "..") {
      if (missing.pop() === undefined) at = path.dirname(at);
      continue;
    }
    const next = missing.length === 0 ? path.join(at, name) : "";
    const last = i === names.length - 1;
    if (next !== "" && disk.readElsewhere(next, last)) return ANYWHERE_PLACE;
    const entry = next === "" ? undefined : disk.entryAt(next, name);
    if (entry === undefined) {
      missing.push(name);
      continue;
    }
    if (entry.isSymbolicLink()) {
      if (!follow && last) return next;
      if (last) disk.onLastLink?.(next);
      if (++links > MAX_LINKS) return UNRESOLVED_PLACE;
      const text = disk.linkText(next);
      if (path.isAbsolute(text)) at = rootOf(text);
      names = [...namesOf(text.slice(rootOf(text).length)), ...names.slice(i + 1)];
      i = -1;
      continue;
    }
    at = next;
    if (disk.hasSecondName(at)) {
      try {
        at = disk.realpath(at);
      } catch {
        return ANYWHERE_PLACE;
      }
    }
  }
  return missing.length > 0 ? path.join(at, missing.join("/")) : at;
}

/** The entry at `at`, not followed; `undefined` where there is none. */
function entryAt(at: string): Stats | undefined {
  try {
    return lstatEntry(at);
  } catch (error) {
    // Below a file there is nothing.
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** {@link landing} on any other system: the walk the file tools make (`physicalPath`). */
function walkByName(raw: string, from: string, follow: boolean, known?: Located): string {
  const absolute = path.isAbsolute(raw);
  const walk = (text: string): string =>
    absolute ? physicalPath(text, known !== undefined ? { known } : {}) : walkFrom(from, text);
  if (follow) return walk(raw);
  // The last name, and the directory part before it, by index.
  let end = raw.length;
  while (end > 0 && isSeparator(raw.charCodeAt(end - 1))) end--;
  let cut = end;
  while (cut > 0 && !isSeparator(raw.charCodeAt(cut - 1))) cut--;
  const last = raw.slice(cut, end);
  if (last === "") return walk(raw);
  return path.join(walk(raw.slice(0, cut)), last);
}

/** Does a `..` in `raw` follow a name? Only there can following links and collapsing it land apart. */
export function climbsAfterName(raw: string): boolean {
  let named = false;
  for (const name of raw.split(path.sep === "\\" ? /[\\/]/ : "/")) {
    if (name === "" || name === ".") continue;
    if (name !== "..") named = true;
    else if (named) return true;
  }
  return false;
}

/**
 * Are two places one entry: the same path, or one entry of one directory under two names
 * its volume resolves to it (`N.ts` and `n.ts` where case is ignored), with the same names
 * below it that are not there yet? A hard link in another directory is another place: a
 * file's identity alone does not say where it lies.
 */
function samePlace(a: string, b: string): boolean {
  if (a === b) return true;
  const x = deepestName(a);
  const y = deepestName(b);
  return (
    x.tail === y.tail &&
    sameEntry(x.probe, y.probe) &&
    sameEntry(path.dirname(x.probe), path.dirname(y.probe))
  );
}

/** May `raw` lie anywhere: can one of its places not be told ({@link readWorkspacePath})? */
export function mayLieAnywhere(raw: string, root: string = process.cwd()): boolean {
  return readWorkspacePath(raw, root, {}).values.some((value) => value.anywhere === true);
}

/**
 * What `raw` reads as ({@link readLanding}), and the one way every reader here takes. Where one
 * of its places cannot be told, for whatever reason, the path may lie anywhere, and one more
 * value says so: no allow names it, every deny and ask fires on it, and the permission engine's
 * floors read it as a walk of every root.
 */
function readWorkspacePath(
  raw: string,
  root: string,
  rootSpellings: RootSpellingSources,
): WorkspacePathReading {
  const read = readLanding(raw, root, rootSpellings);
  if (read.places.every(isPlace)) return read;
  const asWritten = toPosix(path.resolve(root, raw));
  const nowhere: OperativeValue = {
    kind: "path",
    canonical: [],
    spellings: [...new Set([raw, asWritten])],
    outsideWorkspace: true,
    anywhere: true,
  };
  return {
    values: [...read.values, nowhere],
    places: [...new Set(read.places.map((at) => (isPlace(at) ? at : `${at}${asWritten}`)))],
    asWritten: read.asWritten,
  };
}

/**
 * The reading of `raw` with `..` collapsed ({@link readCollapsed}) and, when a `..`
 * follows a name, the place the OS lands it as well: walked from the root with each
 * link followed before the `..` after it, its last name kept as written
 * ({@link landing}). Where that is none of the collapsed reading's places, it adds the
 * values and the places that place reads as, `raw` among their spellings. A workspace opened
 * through a link lies in the directory the link leads to, and a tool may start from there: a
 * `..` that leads from the workspace itself is read there too, by the OS and collapsed.
 */
function readLanding(
  raw: string,
  root: string,
  rootSpellings: RootSpellingSources,
): WorkspacePathReading {
  const collapsed = readCollapsed(raw, root, rootSpellings);
  if (!raw.includes("..")) return collapsed;
  const rootAbs = path.resolve(root);
  const rootReal = realRootOf(rootAbs);
  if (!climbsAfterName(raw) && rootAbs === rootReal) return collapsed;
  const values = [...collapsed.values];
  const places = [...collapsed.places];
  const known = { lexical: rootReal, physical: rootReal };
  for (const text of rootAbs === rootReal ? [raw] : [raw, path.resolve(rootReal, raw)]) {
    const landed =
      text.length > MAX_PATH_CHARS
        ? ANYWHERE_PLACE
        : toPosix(landing(text, rootReal, false, known));
    if (!isPlace(landed)) {
      places.push(landed);
      continue;
    }
    if (places.includes(landed)) continue;
    // A place inside the workspace is read from the root as it is named, so a workspace
    // opened through a link reads its own files as inside.
    const rel = path.relative(rootReal, landed);
    const there = readCollapsed(
      climbsOut(rel) ? landed : path.join(rootAbs, rel),
      root,
      rootSpellings,
    );
    // Both readings can come to one place: a volume that ignores case gives it back under
    // the name already read, and two links can lead to one file. It is recorded once.
    const at = there.places;
    const fresh = at.map((place) => !places.includes(place));
    if (!fresh.includes(true)) continue;
    const paired = at.length === there.values.length;
    values.push(
      ...there.values
        .filter((_, i) => !paired || fresh[i] === true)
        .map((v) => ({ ...v, spellings: [...new Set([raw, ...(v.spellings ?? [])])] })),
    );
    places.push(...at.filter((_, i) => fresh[i] === true));
  }
  return { values, places, asWritten: collapsed.asWritten };
}

/**
 * {@link canonicalWorkspacePath}'s reading of a path with its `..` collapsed as text,
 * before any link is followed, with the place each value stands for: the
 * absolute location, with every symlink followed, that a value inside the
 * workspace names in `canonical` — and that a value flagged outside does
 * not, since an allow never matches it. An approval is bound to these
 * places, and an outside place is a place an operator approved as much as an
 * inside one. A value flagged outside whose place can be walked carries that
 * place, every link on the way followed, as one more spelling: a workspace
 * link (to a file, or to a directory above it) that leads into a protected
 * root outside the workspace names that root, so the runtime-state floor and
 * every deny or ask read it there.
 *
 * Where `realpath` cannot say where a path lands, the rule still reads only
 * the outside flag, but the place is walked name by name ({@link landing}): a
 * directory that can be searched but not read (mode 0300) stops `realpath` and
 * stops listing it, and stops no tool. Where that walk gives no place either,
 * its mark stands among the places, and {@link readWorkspacePath} says what
 * follows from it.
 */
function readCollapsed(
  raw: string,
  root: string,
  rootSpellings: RootSpellingSources,
): WorkspacePathReading {
  const rootAbs = path.resolve(root);
  const rootReal = realRootOf(rootAbs);
  const aliases = rootAliases(rootAbs, rootReal, rootSpellings);
  // Lexical: `..` collapsed, symlinks untouched.
  const lexicalAbs = path.resolve(rootAbs, raw);
  const lexicalRel = path.relative(rootAbs, lexicalAbs);
  const spellings = [raw, toPosix(lexicalRel === "" ? "." : lexicalRel), toPosix(lexicalAbs)];
  /**
   * A value flagged outside, spelled as written and as each absolute place
   * given. A fresh value per call: one outside value never takes another's
   * places.
   */
  const outsideAt = (...places: ReadonlyArray<string>): OperativeValue => {
    const more = places
      .flatMap((place) => (holdsWholeDisk(place) ? [place, "/"] : [place]))
      .filter((place) => !spellings.includes(place));
    return {
      kind: "path",
      canonical: [],
      spellings: more.length === 0 ? spellings : [...spellings, ...new Set(more)],
      outsideWorkspace: true,
    };
  };
  const asWritten = toPosix(path.resolve(rootReal, lexicalRel));
  const known = { lexical: rootAbs, physical: rootReal };
  /** Where `abs` lands, every link followed. */
  const walked = (abs: string): string => toPosix(landing(abs, rootReal, true, known));
  const read = (values: OperativeValue[], places: string[]): WorkspacePathReading => ({
    values,
    places,
    asWritten,
  });
  /**
   * The entry `name` in the directory that really holds it, and where it
   * leads when it is a symlink: the places the normal reading below gives a
   * rule, for a directory it could not read.
   */
  const entryPlaces = (dir: string, name: string): string[] => {
    const at = path.join(dir, name);
    return isSymlink(at) ? [...new Set([toPosix(at), walked(at)])] : [toPosix(at)];
  };
  /** The reading of `lexicalAbs` where its directory could not be read. */
  const readByWalk = (): WorkspacePathReading => {
    const dir = walked(path.dirname(lexicalAbs));
    const places = isPlace(dir) ? entryPlaces(dir, path.basename(lexicalAbs)) : [dir];
    const told = places.filter(isPlace);
    return read(told.length > 0 ? [outsideAt(...told)] : [], places);
  };
  let caseInsensitive = true;
  const located = (real: string): OperativeValue => {
    const rel = path.relative(rootReal, real);
    // Outside the workspace: `real` is where it lands, its links followed.
    if (climbsOut(rel)) return outsideAt(toPosix(real));
    const relPosix = rel === "" ? "." : toPosix(rel);
    const underAliases = aliases.map((a) => toPosix(rel === "" ? a : path.join(a, rel)));
    return {
      kind: "path",
      canonical:
        relPosix === "." ? [".", toPosix(real)] : [relPosix, `./${relPosix}`, toPosix(real)],
      spellings: underAliases.length === 0 ? spellings : [...spellings, ...underAliases],
      ...(caseInsensitive ? { caseInsensitive: true } : {}),
      // A tool that walks a directory (`beneath`) acts on nothing beneath a
      // file, so a deny naming something under this name cannot concern it.
      ...(isNonDirectory(real) ? { notDirectory: true } : {}),
    };
  };
  // Longer than any path can be, and inside, where `resolveLocation` would cost the square of
  // its length: read no further. The walk below costs its length alone.
  if (!climbsOut(lexicalRel) && lexicalAbs.length > MAX_PATH_CHARS) {
    return read([], [ANYWHERE_PLACE]);
  }
  // Where the OS opens the path, walked once. One it may open at a place this cannot tell
  // is read no further: `realpath` may give it a name that is not that place.
  const opened = walked(lexicalAbs);
  if (opened === ANYWHERE_PLACE) return read([], [opened]);
  // The place is a spelling a deny or ask reads, and the place an approval binds.
  if (climbsOut(lexicalRel)) return read(isPlace(opened) ? [outsideAt(opened)] : [], [opened]);
  if (lexicalAbs === rootAbs) {
    caseInsensitive = ignoresCase(rootReal) !== false;
    return read([located(rootReal)], [toPosix(rootReal)]);
  }
  let parent: string;
  try {
    parent = resolveLocation(path.dirname(lexicalAbs));
  } catch {
    // Where it lands cannot be worked out: an allow must not guess.
    return readByWalk();
  }
  // Unknown counts as "ignores case": that only widens what a deny or an ask
  // catches, never what an allow grants.
  caseInsensitive = ignoresCase(parent) !== false;
  const leaf = path.basename(lexicalAbs);
  let names = [leaf];
  if (nameExists(path.join(parent, leaf))) {
    // It exists, so the tool will open the entry the filesystem resolves the
    // name to — which, on a filesystem that folds case or Unicode form, may
    // be stored under another spelling. A rule sees that spelling.
    const stored = storedNames(parent, leaf);
    if (stored === undefined) return readByWalk();
    names = stored;
  }
  const values: OperativeValue[] = [];
  const places: string[] = [];
  for (const name of names) {
    const at = path.join(parent, name);
    values.push(located(at));
    places.push(toPosix(at));
    if (isSymlink(at)) {
      let target: string;
      try {
        target = resolveLocation(at);
      } catch {
        const place = walked(at);
        if (isPlace(place)) {
          values.push(outsideAt(place));
          places.push(place);
        }
        continue;
      }
      if (target !== at) {
        values.push(located(target));
        places.push(toPosix(target));
      }
    }
  }
  // Two tools can open one link at two places. Where it leads to nothing yet, the OS applies
  // each `..` in its text after the link before it, and `resolveLocation` collapses them
  // first. Where it leads to a file with several names, `realpath` may give another of them.
  // And where the OS opens nothing, that is said beside the places.
  if (!isPlace(opened)) places.push(opened);
  else if (!places.some((place) => samePlace(place, opened))) {
    values.push(located(opened));
    places.push(opened);
  }
  return read(values, places);
}

/** A command word read by {@link readProgramPlace}: what a rule reads, and the places an approval binds. */
type ProgramPlace = {
  /** `undefined` where the kernel runs nothing by the word either ({@link UNRESOLVED_PLACE}). */
  readonly reading: ProgramPathReading | undefined;
  /** Where it lands and, when that is a symlink, where it leads; or the mark {@link landing} gives. */
  readonly at: string[];
  /** Where it lands on its face: the directory joined to the word, `..` collapsed, nothing followed. */
  readonly asWritten: string;
};

function isSeparator(code: number): boolean {
  return code === 0x2f || (path.sep === "\\" && code === 0x5c);
}

/**
 * `rel` walked from the physical directory `dir` the way the kernel walks it:
 * `physicalPath` from a start already known to be physical, so each `..` is
 * applied after the link before it, never folded as text first.
 */
function walkFrom(dir: string, rel: string): string {
  if (rel === "") return dir;
  const joined = dir.endsWith(path.sep) ? `${dir}${rel}` : `${dir}${path.sep}${rel}`;
  return physicalPath(joined, { known: { lexical: dir, physical: dir } });
}

/**
 * Where a command word that names a file lands (`ProgramPathReader` in
 * `@crewhaus/tool-executor`): from the directory the command runs in — the
 * tools join `runsIn` to the root as text and the kernel then follows it —
 * each name followed the way the kernel follows it, a `..` after a link
 * climbing out of the link's target. `link/../run.sh` with `link →
 * secrets/deep` is `secrets/run.sh`, which `path.resolve` would fold to
 * `run.sh` before any link was seen. The last name is kept as written; when
 * it is a symlink, where it leads is the program the kernel runs, and a
 * second place.
 */
function readProgramPlace(
  word: string,
  runsIn: string | undefined,
  rootReal: string,
  prefix: string,
  walked: Map<string, string>,
  argument: boolean,
): ProgramPlace {
  const dirLexical = path.resolve(rootReal, runsIn ?? ".");
  const lexical = path.resolve(dirLexical, prefix, word);
  const asWritten = toPosix(lexical);
  const onItsFace = { at: asWritten, asWritten, writtenInWorkspace: false };
  // A word handed on to another program may be a pattern that only looks like such a path
  // (`/.git/`): it is one where the name is there.
  const dotName = ROOT_DOT_NAME.exec(asWritten)?.[0];
  if (argument && dotName !== undefined && process.platform === "darwin" && !nameExists(dotName)) {
    return { reading: onItsFace, at: [asWritten], asWritten };
  }
  const nowhere = (mark: string): ProgramPlace => ({
    reading: mark === ANYWHERE_PLACE ? { ...onItsFace, anywhere: true } : undefined,
    at: [`${mark}${asWritten}`],
    asWritten,
  });
  const inWorkspace = (p: string): string | undefined => {
    const rel = path.relative(rootReal, p);
    return climbsOut(rel) ? undefined : rel === "" ? "." : toPosix(rel);
  };
  // The kernel takes no longer text, and a word that long is seldom a path.
  if ([word, dirLexical, prefix].some((text) => text.length > MAX_PATH_CHARS)) {
    return nowhere(UNRESOLVED_PLACE);
  }
  const known = { lexical: rootReal, physical: rootReal };
  // The directory a relative word is walked from: the one the command runs
  // in, then where a wrapper moved it. Walked once per call for every word
  // read there, so a deep directory and many words cost their sum.
  let from = rootReal;
  if (!path.isAbsolute(word)) {
    const key = `${dirLexical}\u0000${prefix}`;
    let dir = walked.get(key);
    if (dir === undefined) {
      dir = landing(dirLexical, rootReal, true, known);
      if (isPlace(dir) && prefix !== "") dir = landing(prefix, dir, true, known);
      walked.set(key, dir);
    }
    if (!isPlace(dir)) return nowhere(dir);
    from = dir;
  }
  const at = landing(word, from, false, known);
  if (!isPlace(at)) return nowhere(at);
  // The OS says nothing of a path as long as that, and runs what a link there leads to all the same.
  if (Buffer.byteLength(at) >= PATH_MAX) return nowhere(ANYWHERE_PLACE);
  let target: string | undefined;
  if (isSymlink(at)) {
    const led = landing(path.basename(at), path.dirname(at), true);
    if (!isPlace(led)) return nowhere(led);
    if (led !== at) target = led;
  }
  const atInWorkspace = inWorkspace(at);
  const targetInWorkspace = target !== undefined ? inWorkspace(target) : undefined;
  const reading: ProgramPathReading = {
    at: toPosix(at),
    ...(atInWorkspace !== undefined ? { inWorkspace: atInWorkspace } : {}),
    asWritten,
    writtenInWorkspace: inWorkspace(lexical) !== undefined,
    ...(target !== undefined
      ? {
          target: {
            at: toPosix(target),
            ...(targetInWorkspace !== undefined ? { inWorkspace: targetInWorkspace } : {}),
          },
        }
      : {}),
  };
  return {
    reading,
    at: target !== undefined ? [toPosix(at), toPosix(target)] : [toPosix(at)],
    asWritten,
  };
}

/** `text` without its trailing separators, in one pass from the end. */
function withoutTrailingSeparators(text: string): string {
  let end = text.length;
  while (end > 0 && isSeparator(text.charCodeAt(end - 1))) end--;
  return text.slice(0, end);
}

/**
 * The gate's canonicaliser, keeping a record of every path it read and where
 * each one lands — absolute, every symlink followed, one place per value it
 * gave a rule (the entry itself and, when that is a symlink, its target),
 * inside or outside the workspace alike. That record is what a headless
 * approval is bound to (`landsWhereApproved` in this package). Paths a call names through a directory field (a
 * command's `cwd`, a PATH entry it sets) are read through it too, and so is
 * each command word that names a file — the program run by its path, the
 * script an interpreter is handed — through `readProgramPath`, so the record
 * is everything on the filesystem the gate's decision rested on. A pattern that may lead
 * anywhere because its directories cannot all be told has {@link ANYWHERE_PLACE} among its places.
 */
export function placeRecordingCanonicalizer(root: string = process.cwd()): {
  readonly canonicalizePath: PathCanonicalizer;
  /** Where a command word that names a file lands, recorded like a path. */
  readonly readProgramPath: ProgramPathReader;
  /**
   * Every path read so far, ordered by path, each with where it lands; then
   * every command word, ordered the same way, keyed by the word joined to
   * the directory it runs in.
   */
  readonly places: () => ApprovalPlace[];
  /**
   * True when every path and command word read lands exactly where it reads
   * on its face — one place, the root joined to the path with `..` collapsed
   * and no symlink followed. Vacuously true when nothing was read.
   */
  readonly allAsWritten: () => boolean;
} {
  const seen = new Map<string, WorkspacePathReading>();
  // The patterns that may lead anywhere because not every directory they are listed from is told.
  const untold = new Set<string>();
  const programs = new Map<string, ProgramPlace>();
  // The root as the kernel finds it, and each directory a word was read
  // from, walked once (see readProgramPlace).
  let rootReal: string | undefined;
  const realRoot = (): string => {
    if (rootReal === undefined) {
      const rootAbs = path.resolve(root);
      try {
        rootReal = realpathSync(rootAbs);
      } catch {
        rootReal = rootAbs;
      }
    }
    return rootReal;
  };
  const walked = new Map<string, string>();
  const byKey = <T>(entries: Iterable<[string, T]>): Array<[string, T]> =>
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    canonicalizePath: Object.assign(
      withNames((raw) => {
        const reading = readWorkspacePath(raw, root, {});
        seen.set(raw, reading);
        return reading.values;
      }, root),
      { leadsAnywhere: (pattern: string) => void untold.add(pattern) },
    ),
    readProgramPath: (word, runsIn, opts) => {
      const prefix = opts?.prefix ?? "";
      const place = readProgramPlace(
        word,
        runsIn,
        realRoot(),
        prefix,
        walked,
        opts?.argument === true,
      );
      // A bare word an interpreter is handed may be a subcommand or a module
      // (`bun run build`, `python -m pytest`): it is a place only where it
      // names an entry, or a card would list files that are not there.
      const separated = word.includes("/") || (path.sep === "\\" && word.includes("\\"));
      if (!separated && place.reading !== undefined && !nameExists(place.reading.at)) {
        return place.reading;
      }
      // An argument (or a candidate on a PATH the call sets) is a place only
      // where it lands elsewhere than it reads, or is a link: anywhere else
      // its text says where it lands, and it would only crowd the card. A
      // grant is still bound to it, since a link moving in or out of its way
      // adds or drops it. One that cannot be walked (text longer than any
      // path, a loop of links) is no file the call names.
      const onItsFace = place.at.length === 1 && place.at[0] === place.asWritten;
      if (opts?.argument === true && (onItsFace || place.reading === undefined)) {
        return place.reading;
      }
      const dir = [runsIn, prefix]
        .map((d) => (d !== undefined ? withoutTrailingSeparators(d) : ""))
        .filter((d) => d !== "" && d !== ".")
        .join("/");
      const key = dir === "" || path.isAbsolute(word) ? word : `${dir}/${word}`;
      programs.set(key, place);
      return place.reading;
    },
    places: () => [
      ...byKey(seen.entries()).map(([p, r]) => ({
        path: p,
        at: untold.has(p) ? [...r.places, ANYWHERE_PLACE] : [...r.places],
      })),
      ...byKey(programs.entries()).map(([p, r]) => ({ path: p, at: [...r.at] })),
    ],
    allAsWritten: () =>
      untold.size === 0 &&
      [...seen.values()].every((r) => r.places.length === 1 && r.places[0] === r.asWritten) &&
      [...programs.values()].every((r) => r.at.length === 1 && r.at[0] === r.asWritten),
  };
}

/**
 * The workspace root's absolute spellings, as named and with its links followed: what the
 * permission engine compares a directory outside the workspace against
 * (`EvaluateOptions.workspaceRoots`).
 */
export function workspaceRootSpellings(root: string = process.cwd()): string[] {
  const abs = path.resolve(root);
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    // Where the root cannot be walked, it is named as given.
  }
  return real === abs ? [toPosix(abs)] : [toPosix(abs), toPosix(real)];
}

/** The home directory's absolute spellings; none where the system names no absolute one. */
export function homeRootSpellings(home: () => string = homedir): string[] {
  try {
    const at = home();
    return path.isAbsolute(at) ? workspaceRootSpellings(at) : [];
  } catch {
    return [];
  }
}

/**
 * What the permission engine places the strings of a tool that declares no paths by, for one
 * evaluation of one call. A call approved while it was parked is evaluated again, with a
 * reading of its own, before it runs: a link may lead somewhere else by then.
 */
export function textReadingOptions(
  root: string = process.cwd(),
): Required<Pick<TextReadingOptions, "workspaceRoots" | "homeRoots" | "textLanding">> {
  return {
    workspaceRoots: workspaceRootSpellings(root),
    homeRoots: homeRootSpellings(),
    textLanding: textLandingReader(root),
  };
}

/**
 * The most the texts of one call ask of the disk, counted in names: a path that is looked up
 * costs each name in it, which is about what the system takes for it, and a directory that is
 * listed each name it holds.
 */
export const MOST_NAMES_OF_TEXTS = 2 ** 18;

/** Something may open a text, and where cannot be told. One error for all of them: a list may hold many. */
const NOT_TOLD = new Error("where the text leads cannot be told");

/** `ask`, asked once for each path: what it answered, or threw, it does again. */
function askedOnce<T>(ask: (at: string) => T): (at: string) => T {
  const told = new Map<string, () => T>();
  return (at) => {
    let answer = told.get(at);
    if (answer === undefined) {
      try {
        const value = ask(at);
        answer = () => value;
      } catch (error) {
        answer = () => {
          throw error;
        };
      }
      told.set(at, answer);
    }
    return answer();
  };
}

/**
 * Where a text lands, for one call (`EvaluateOptions.textLanding`): from the workspace at
 * `root`, as it is written and with its `..` collapsed, with every link along it followed
 * ({@link landing}). Where it ends in a link, that link is one more place, and so is each it
 * leads on to: a tool may replace it or open it.
 *
 * Most texts are no paths, so a text is not refused for what it cannot be. It may be of any
 * length, a name no volume holds is not there, and what follows a name that is not there stays
 * as it is written, with nothing looked up. So does what follows a directory this process may
 * not search: the place is what was reached, every link so far followed, with those names
 * below it. `[]`: nothing opens the text, which runs into a loop of links. `undefined`:
 * something may, and where cannot be told. It comes to a link this process may not read, which
 * the system follows all the same. On macOS it leads below a {@link ROOT_DOT_NAME} that
 * is there, or to a {@link SECOND_NAME} the system gives no other name for; or it leads to an
 * entry whose path is longer than the system takes; or the call has asked for
 * {@link MOST_NAMES_OF_TEXTS}, and nothing more is looked up.
 *
 * Each path is looked up once. `lookUp` gives the entry at a path as {@link entryAt} does.
 */
export function textLandingReader(
  root: string = process.cwd(),
  lookUp: (at: string) => Pick<Stats, "isSymbolicLink"> | undefined = entryAt,
): (text: string) => ReadonlyArray<string> | undefined {
  let read: ((text: string) => ReadonlyArray<string> | undefined) | undefined;
  const known = new Map<string, ReadonlyArray<string> | undefined>();
  return (text) => {
    if (known.has(text)) return known.get(text);
    read ??= textWalker(root, lookUp);
    const places = read(text);
    known.set(text, places);
    return places;
  };
}

/** {@link textLandingReader} without its memory of whole texts. */
function textWalker(
  root: string,
  lookUp: (at: string) => Pick<Stats, "isSymbolicLink"> | undefined,
): (text: string) => ReadonlyArray<string> | undefined {
  const rootAbs = path.resolve(root);
  // Walked, since `realpath` says nothing of a directory that can be searched and not read.
  const located = landing(rootAbs, rootAbs, true);
  const rootReal = isPlace(located) ? located : rootAbs;
  let namesLeft = MOST_NAMES_OF_TEXTS;
  const count = (names: number): void => {
    namesLeft -= names;
    if (namesLeft < 0) throw NOT_TOLD;
  };
  const walk =
    process.platform === "win32"
      ? windowsTextWalk(rootReal, [root, rootReal, ...homeRootSpellings()], count)
      : systemTextWalk(rootReal, lookUp, count);
  return (text) => {
    // Collapsing a `..` is what sets the readings apart: from the root as it is named, and from
    // the directory it is.
    const readings = text.includes("..")
      ? new Set([text, path.resolve(rootAbs, text), path.resolve(rootReal, text)])
      : [text];
    const places = new Set<string>();
    for (const reading of readings) {
      let landed: ReadonlyArray<string>;
      try {
        landed = walk(reading);
      } catch {
        return undefined;
      }
      if (landed.includes(ANYWHERE_PLACE)) return undefined;
      for (const at of landed) if (at !== UNRESOLVED_PLACE) places.add(toPosix(at));
    }
    return [...places];
  };
}

/** One text walked by {@link systemWalk}, each path looked up once and counted. */
function systemTextWalk(
  rootReal: string,
  lookUp: (at: string) => Pick<Stats, "isSymbolicLink"> | undefined,
  count: (names: number) => void,
): (text: string) => ReadonlyArray<string> {
  const countPath = (at: string): void => count(at.split("/").length - 1);
  /** The names in a directory, as they compare; none where it is no directory. */
  const namesHeld = askedOnce((dir) => {
    try {
      const names = readdirSync(dir);
      count(names.length);
      return new Set(names.map(foldedName));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return new Set<string>();
      throw NOT_TOLD;
    }
  });
  const entry = askedOnce((at) => {
    countPath(at);
    if (Buffer.byteLength(at) >= PATH_MAX) {
      // The system takes no path this long. From the directory in front of it a tool may still
      // open the name, where it is there.
      const dir = path.dirname(at);
      if (Buffer.byteLength(dir) < PATH_MAX && !namesHeld(dir).has(foldedName(path.basename(at)))) {
        return undefined;
      }
      throw NOT_TOLD;
    }
    try {
      return whereSearched(() => lookUp(at));
    } catch (error) {
      // Of a path short enough to be one, the last name is what is too long.
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return undefined;
      throw error;
    }
  });
  const linkText = askedOnce((at) => {
    countPath(at);
    // The system follows a link this process may not read all the same: not caught here, the
    // error leaves the text's place untold.
    const text = readlinkSync(at);
    // It follows a link's bytes: this is what stands for those that are no text.
    if (text.includes("\uFFFD")) throw NOT_TOLD;
    return text;
  });
  const realpath = askedOnce((at) => {
    countPath(at);
    return realpathSync(at);
  });
  const macOS = process.platform === "darwin";
  const there = (at: string, name: string) =>
    name.includes("\0") || longerThanAnyName(name) ? undefined : entry(at);
  return (text) => {
    const links: string[] = [];
    const at = systemWalk(text, rootReal, true, {
      entryAt: there,
      linkText,
      // One that is not there is an ordinary name, and what is written below it stays.
      readElsewhere: (at, last) =>
        macOS &&
        !last &&
        ROOT_DOT_NAME.exec(at)?.[0] === at &&
        there(at, at.slice(1)) !== undefined,
      hasSecondName: (at) => macOS && SECOND_NAME.test(at),
      realpath,
      onLastLink: (link) => links.push(link),
    });
    return [...links, at];
  };
}

/** The computer a Windows path to a share names (`\\host\share`), in small letters. */
function hostOf(text: string): string | undefined {
  return /^[\\/]{2}(?:[?.][\\/]+unc[\\/]+)?([^\\/]+)/i.exec(text)?.[1]?.toLowerCase();
}

/** The path on a drive that a share of the whole drive names: `C:\x` for `\\host\C$\x`. */
function onSharedDrive(text: string): string | undefined {
  const share = /^[\\/]{2}[^\\/]+[\\/]+([a-z])\$(?=[\\/]|$)/i.exec(text);
  return share === null ? undefined : `${share[1]}:${text.slice(share[0].length) || "/"}`;
}

/**
 * `text` with the drive or the share Windows opens it on written in front, so that it compares
 * with a place that is spelled that way; its `..` stay. `root` is the working directory:
 *
 * - `\\?\` and `\\.\` in front of a drive or of `UNC\host` change nothing. In front of
 *   anything else they name a device, and where that leads cannot be told: `undefined`;
 * - a path with one separator in front starts at the top of the working directory's drive;
 * - `C:name` starts in the working directory where that lies on the same drive, and in the one
 *   the environment keeps for any other (`=D:`), else at its top;
 * - `C$` on this computer (`\\localhost\C$`) is the drive itself, unless `hosts` names that
 *   computer: then the places it is compared with are spelled by it.
 */
export function windowsSpelling(
  text: string,
  root: string,
  hosts: ReadonlySet<string | undefined>,
): string | undefined {
  const device = /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]+/.exec(text)?.[0];
  let named = device === undefined ? text : text.slice(device.length);
  if (device !== undefined) {
    if (/^unc[\\/]/i.test(named)) named = named.replace(/^unc[\\/]+/i, "//");
    else if (!/^[a-z]:[\\/]/i.test(named)) return undefined;
  }
  const host = hostOf(named);
  if (host !== undefined) {
    const here = /^(?:localhost|127(?:\.\d+){3})$/.test(host) || host === hostname().toLowerCase();
    return here && !hosts.has(host) ? (onSharedDrive(named) ?? named) : named;
  }
  const top = path.win32.parse(root).root.replace(/[\\/]+$/, "");
  if (/^[\\/]/.test(named)) return top + named;
  const drive = /^[a-z]:(?![\\/])/i.exec(named)?.[0];
  if (drive === undefined) return named;
  const own = drive.toLowerCase() === top.toLowerCase();
  const from = own ? "." : (process.env[`=${drive.toUpperCase()}`] ?? drive);
  return `${from}/${named.slice(drive.length)}`;
}

/** What {@link windowsTextWalk} walks by where a directory may not be searched. */
const WHERE_SEARCHED: WalkedDisk = {
  entryAt: (at) => whereSearched(() => entryAt(at)),
  // One that may not be read is followed all the same: the error leaves the place untold.
  linkText: (at) => readlinkSync(at),
  readElsewhere: () => false,
  hasSecondName: () => false,
  realpath: (at) => at,
};

/**
 * One text walked by {@link walkByName}, which asks the disk itself: its names are counted
 * before it does. The first name no volume holds ends the walk, and what follows it stays as
 * it is written. A text is walked by its {@link windowsSpelling}. One that names another
 * computer is a place as it is written, and that one is asked nothing: it may be any computer.
 * Only one that a directory in `own` lies on is, the workspace's and the home directory's.
 * This computer may have names nothing here knows, so where a share is a whole drive (`C$`),
 * the path on that drive is one more place.
 */
function windowsTextWalk(
  rootReal: string,
  own: ReadonlyArray<string>,
  count: (names: number) => void,
): (text: string) => ReadonlyArray<string> {
  const names = (text: string): number => text.split(/[\\/]+/).length;
  const known = { lexical: rootReal, physical: rootReal };
  const hosts = new Set(own.map(hostOf));
  /** The text of the link at `at`; `undefined` for anything else, and where that cannot be told. */
  const linkAt = (at: string): string | undefined => {
    count(names(at));
    try {
      return entryAt(at)?.isSymbolicLink() === true ? readlinkSync(at) : undefined;
    } catch {
      return undefined;
    }
  };
  /** Where `raw` lands, read from the directory `from`. */
  const landed = (raw: string, from: string, follow: boolean): string => {
    count(names(raw));
    try {
      return walkByName(raw, from, follow, known);
    } catch (error) {
      if (mayNotSearch(error as NodeJS.ErrnoException)) {
        count(names(raw));
        return systemWalk(raw, from, follow, WHERE_SEARCHED);
      }
      return opensNothing(error as NodeJS.ErrnoException) ? UNRESOLVED_PLACE : ANYWHERE_PLACE;
    }
  };
  const placesOf = (text: string): ReadonlyArray<string> => {
    const host = hostOf(text);
    if (host !== undefined && !hosts.has(host)) return [path.normalize(text)];
    let end = text.length;
    for (const { 0: name, index } of text.matchAll(/[^\\/]+/g)) {
      if (name.includes("\0") || longerThanAnyName(name)) {
        end = index;
        break;
      }
    }
    if (end < text.length) {
      const at = landed(text.slice(0, end), rootReal, true);
      return [isPlace(at) ? path.join(at, text.slice(end)) : at];
    }
    // The text's last name, then where it leads, one link at a time.
    const places = [landed(text, rootReal, false)];
    for (let links = 0; links < MAX_LINKS; links++) {
      const at = places.at(-1) as string;
      const next = isPlace(at) ? linkAt(at) : undefined;
      if (next === undefined) break;
      places.push(landed(next, path.dirname(at), false));
    }
    places.push(landed(text, rootReal, true));
    return places;
  };
  return (written) => {
    const text = windowsSpelling(written, rootReal, hosts);
    if (text === undefined) throw NOT_TOLD;
    const drive = onSharedDrive(text);
    return drive === undefined ? placesOf(text) : [...placesOf(text), ...placesOf(drive)];
  };
}

/**
 * The canonicaliser the permission gate hands `preparePermissionSubject`:
 * paths resolved against `root` — by default the current working directory,
 * which is the root every workspace tool resolves against at call time.
 */
export function workspacePathCanonicalizer(root: string = process.cwd()): PathCanonicalizer {
  return withNames((raw) => canonicalWorkspacePath(raw, root), root);
}
