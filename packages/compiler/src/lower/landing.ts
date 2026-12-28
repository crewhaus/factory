/**
 * Where a path the spec names leads inside the spec's own directory, for the agreement's
 * setup asks (`carriedToolsOf` in `./authority`): the place it lands, the places its links
 * pass through on the way, and the same for each link kept inside a directory of the setup.
 *
 * This is the one module of the compiler that reads the file system, and it does so only
 * when a caller asks for the landings of an absolute `specFile`: {@link landingIn} gives
 * nothing for a bare name, and importing the module reads nothing. The reads are four,
 * `lstat`, `readlink`, `realpath` and `readdir`, all through {@link landingFs}. One compile
 * looks at {@link MOST_NAMES} names at most, whatever the links look like; past that, or
 * where a name cannot be read, {@link Landings.incomplete} says so and the caller asks for
 * every write.
 */
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { setupFilePath } from "@crewhaus/permission-engine/authority";

/** What a directory entry says about itself. */
type Entry = {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};

/** The four reads, called through this object so that a test can stand in for them. */
export const landingFs = {
  lstat: (at: string): { isSymbolicLink(): boolean; isDirectory(): boolean } => lstatSync(at),
  readlink: (at: string): string => readlinkSync(at),
  realpath: (at: string): string => realpathSync(at),
  readdir: (at: string): readonly Entry[] => readdirSync(at, { withFileTypes: true }),
};

/** The most links one path is followed through. */
const MAX_LINKS = 40;

/**
 * The most names one compile looks at: each name of a path it follows, each name a link's
 * text adds, each name the path has left below a link, since the place of that link is carried
 * with them, and each entry of a directory it lists. It bounds how deep a listing goes too,
 * since a directory in a directory is an entry.
 */
export const MOST_NAMES = 50_000;

/** What a name is. A target is held as its names in reverse, the next one last. */
type Kind =
  | { readonly is: "directory" | "file" | "missing" | "unreadable" }
  | { readonly is: "link"; readonly root: string; readonly names: readonly string[] };

/** A walk: the places its links pass through, and where it ended, when it did. */
type Walked = {
  readonly through: readonly string[];
  /** The links the path leaves again by a `..`: each is one name, with nothing below it. */
  readonly crossed: readonly string[];
  readonly linked: boolean;
  /** The links of `through`, each by its own path, without what the path names below it. */
  readonly leading: readonly string[];
  /** Absent for a loop of links, and for a name that cannot be read. */
  readonly place?: string;
};

/** The real path of the directory `specFile` is in: absent unless it is absolute and exists. */
export function specDirectory(specFile: string | undefined): string | undefined {
  return directoryOfSpec(specFile)?.dir;
}

/** The same, and whether it could be read; as written when it is there and could not be. */
function directoryOfSpec(
  specFile: string | undefined,
): { readonly dir: string; readonly read: boolean } | undefined {
  if (specFile === undefined || !path.isAbsolute(specFile)) return undefined;
  const dir = path.dirname(specFile);
  try {
    return { dir: landingFs.realpath(dir), read: true };
  } catch (err) {
    return isMissing(err, dir) ? undefined : { dir, read: false };
  }
}

/** `place` relative to `dir`, when it is inside it (`""` for `dir` itself). */
function inside(dir: string, place: string): string | undefined {
  const rel = path.relative(dir, place);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  return rel;
}

/** The names of a path in reverse, so that the next one is taken off the end. */
function namesOf(text: string): string[] {
  const parts = path.sep === "\\" ? text.split(/[\\/]/) : text.split("/");
  return parts.filter((name) => name !== "" && name !== ".").reverse();
}

/** The longest name a directory holds, in bytes. */
const NAME_BYTES = 255;

/** The longest path the OS reads, in bytes: at that length or past it, "not there" says nothing. */
export const PATH_BYTES =
  process.platform === "darwin" ? 1_023 : process.platform === "win32" ? 32_766 : 4_095;

/** Whether an error says that no program opens `at`: nothing is there, or links go in a circle. */
function isMissing(err: unknown, at: string): boolean {
  const { code } = err as NodeJS.ErrnoException;
  if (code === "ENOENT" || code === "ENOTDIR") return Buffer.byteLength(at) < PATH_BYTES;
  // A name no directory can hold: longer than one is, or with a zero byte in it.
  if (code === "ENAMETOOLONG") return Buffer.byteLength(path.basename(at)) > NAME_BYTES;
  return code === "ELOOP" || code === "ERR_INVALID_ARG_VALUE";
}

/** Places inside the spec's directory, as `/`-separated paths relative to it. */
export type Places = {
  /** Where the path ends: none when the path as written already says where it is. */
  readonly at: readonly string[];
  /** Where each link on the way sits, with what the path names below it. */
  readonly through: readonly string[];
  /** The links the path leaves again by a `..`, each as the one name it is. */
  readonly crossed: readonly string[];
  /** The real place the path ends at, inside or outside, for {@link Landings.linkedBelow}. */
  readonly real: readonly string[];
  /**
   * The link inside the spec's directory that leads the path to that directory itself or to
   * one that holds it, so that everything in it is what the path names. Absent when none does.
   */
  readonly coversAll?: string;
};

/** Where links lead, and what they pass through, as {@link Places}' paths are written. */
export type Linked = {
  readonly files: ReadonlySet<string>;
  readonly directories: ReadonlySet<string>;
  /**
   * The first of the links that leads to the spec's directory itself or to one that holds it;
   * as an absolute path when it lies outside that directory.
   */
  readonly coversAll?: string;
};

/** A {@link Linked} being filled. */
type Following = { files: Set<string>; directories: Set<string>; coversAll?: string };

export type Landings = {
  /**
   * Where a path the spec names leads. `name` says that `entry` is a file's name and no path,
   * so a backslash in it is a character of it. `opened` also reads a path with a `..` in it the way
   * the OS opens it, each link followed before the `..` after it, beside the way a program
   * that collapses `..` first reads it.
   */
  readonly of: (
    entry: string,
    options?: { readonly opened?: boolean; readonly name?: boolean },
  ) => Places;
  /**
   * Where the links directly in `entry`, a directory the spec's directory holds, lead. Its
   * other entries, and the name `except`, are not looked into. An `entry` that leads to the
   * spec's directory itself, or to one that holds it, lists what is no part of the setup, so
   * no link there makes it `coversAll`.
   */
  readonly linkedIn: (entry: string, except: string) => Linked;
  /**
   * Where the links kept anywhere below these real directories lead, and below each directory
   * one of them leads to: what a program finds there when it follows them. A link to the
   * spec's directory itself, or to one that holds it, is `coversAll` and is not looked into.
   */
  readonly linkedBelow: (directories: Iterable<string>) => Linked;
  /** Whether something was left unread, so that what was found may not be all there is. */
  readonly incomplete: () => boolean;
};

/**
 * The {@link Landings} of the directory `specFile` is in, that directory's own links
 * followed. `undefined`, and nothing read, when `specFile` is absent or not an absolute path;
 * `undefined` too when its directory does not exist.
 */
export function landingIn(specFile: string | undefined): Landings | undefined {
  const spec = directoryOfSpec(specFile);
  if (spec === undefined) return undefined;
  const { dir } = spec;

  let left = MOST_NAMES;
  let unread = !spec.read;
  /** Whether `count` more names may be looked at. */
  const spend = (count: number): boolean => {
    left -= count;
    if (left < 0) unread = true;
    return left >= 0;
  };

  const kinds = new Map<string, Kind>();
  const kindOf = (at: string): Kind => {
    const known = kinds.get(at);
    if (known !== undefined) return known;
    let kind: Kind;
    try {
      const stat = landingFs.lstat(at);
      if (stat.isSymbolicLink()) {
        const text = landingFs.readlink(at);
        const { root } = path.parse(text);
        kind = { is: "link", root, names: namesOf(text.slice(root.length)) };
      } else kind = { is: stat.isDirectory() ? "directory" : "file" };
    } catch (err) {
      kind = { is: isMissing(err, at) ? "missing" : "unreadable" };
      if (kind.is === "unreadable") unread = true;
    }
    kinds.set(at, kind);
    return kind;
  };

  const stored = new Map<string, string | undefined>();
  /** A place with no link in it, spelled as the file system stores it. */
  const spelled = (at: string): string | undefined => {
    if (!stored.has(at)) {
      let real: string | undefined;
      try {
        real = landingFs.realpath(at);
      } catch (err) {
        real = undefined;
        if (!isMissing(err, at)) unread = true;
      }
      stored.set(at, real);
    }
    return stored.get(at);
  };

  /**
   * Where the OS lands `text`, read from the directory `from`: name by name, each link
   * followed before the name (or the `..`) after it, names that do not exist yet kept as they
   * are written.
   */
  const walk = (from: string, text: string): Walked => {
    const root = path.parse(text).root;
    let at = path.isAbsolute(text) ? path.resolve(from, root) : from;
    const names = namesOf(text.slice(root.length));
    let links = 0;
    const leading: string[] = [];
    const through: string[] = [];
    const crossed: string[] = [];
    const ended = (place?: string): Walked => ({
      through,
      crossed,
      linked: links > 0,
      leading,
      ...(place !== undefined ? { place } : {}),
    });
    // The names from the first one that does not exist: none below it is looked up.
    const missing: string[] = [];
    for (let name = names.pop(); name !== undefined; name = names.pop()) {
      if (!spend(1)) return ended();
      if (name === "..") {
        if (missing.pop() === undefined) at = path.dirname(at);
        continue;
      }
      if (missing.length > 0) {
        missing.push(name);
        continue;
      }
      const next = path.join(at, name);
      const kind = kindOf(next);
      if (kind.is === "unreadable") return ended();
      if (kind.is === "missing") missing.push(name);
      else if (kind.is !== "link") at = next;
      else {
        // Whoever changes the link, or what the path names below it, changes what is read.
        const rest: string[] = [];
        let i = names.length - 1;
        for (; i >= 0 && names[i] !== ".."; i--) rest.push(names[i] as string);
        const link = path.join(spelled(at) ?? at, name);
        (i < 0 ? through : crossed).push(path.join(link, rest.join(path.sep)));
        if (i < 0) leading.push(link);
        links += 1;
        if (links > MAX_LINKS || !spend(kind.names.length + rest.length)) return ended();
        if (kind.root !== "") at = path.resolve(at, kind.root);
        for (const one of kind.names) names.push(one);
      }
    }
    const real = spelled(at);
    if (real === undefined) return ended();
    if (missing.length === 0) return ended(real);
    const end = path.join(real, missing.join(path.sep));
    // Known from the name above it, also where `end` is too long to be asked about.
    kinds.set(end, { is: "missing" });
    return ended(end);
  };

  /**
   * A place as a path below the directory. The directory itself names nothing below it, and no
   * program started there opens a path longer than the OS reads.
   */
  const below = (place: string): string | undefined => {
    const rel = inside(dir, place);
    if (rel === undefined || rel === "" || Buffer.byteLength(rel) > PATH_BYTES) return undefined;
    return rel.split(path.sep).join("/");
  };
  const belowAll = (places: readonly string[]): string[] =>
    places.map(below).filter((rel): rel is string => rel !== undefined);

  /** A link as a person finds it: by its path below the directory, else by its whole path. */
  const named = (link: string): string => below(link) ?? link;

  /** Whether a real place is the spec's directory, or holds it. */
  const coversSpec = (place: string): boolean => inside(place, dir) !== undefined;
  /**
   * The link inside the directory through which a walk came to such a place, the last when
   * there are several. A link outside it, such as the system's own on the way to an absolute
   * path, is no part of the setup, and one the path leaves again by a `..` does not lead there.
   */
  const ledToAll = ({ place, leading }: Walked): string | undefined => {
    if (place === undefined || !coversSpec(place)) return undefined;
    const link = leading.filter((one) => inside(dir, one)).at(-1);
    return link === undefined ? undefined : named(link);
  };

  /** What a real directory holds; nothing for one that is not there. */
  const entriesOf = (at: string): Array<{ readonly name: string; readonly is: Kind["is"] }> => {
    if (kinds.get(at)?.is === "missing") return [];
    let entries: readonly Entry[];
    try {
      entries = landingFs.readdir(at);
    } catch (err) {
      if (!isMissing(err, at)) unread = true;
      return [];
    }
    if (!spend(entries.length)) return [];
    // In one order, so that a compile that stops part of the way stops at the same place.
    const ordered = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return ordered.map((one) => {
      const is = one.isSymbolicLink()
        ? "link"
        : one.isDirectory()
          ? "directory"
          : one.isFile()
            ? "file"
            : // A file system that keeps no types in its directories.
              kindOf(path.join(at, one.name)).is;
      return { name: one.name, is };
    });
  };

  /**
   * Add where the link `name` in `at` leads; its real place, when that is a directory. One
   * that `counts` and leads to the spec's directory, or to one that holds it, is
   * {@link Linked.coversAll}, by the path of the last link on the way.
   */
  const follow = (
    at: string,
    name: string,
    out: Following,
    counts: boolean,
  ): string | undefined => {
    const { place, through, crossed, leading } = walk(at, name);
    for (const rel of belowAll(crossed)) out.files.add(rel);
    const is = place === undefined ? undefined : kindOf(place).is;
    // A link to nothing yet may come to lead to a directory, so it is carried as one.
    const into = is === "file" ? out.files : out.directories;
    for (const rel of belowAll(place === undefined ? through : [...through, place])) into.add(rel);
    if (is !== "directory" || place === undefined) return undefined;
    if (counts && coversSpec(place)) {
      out.coversAll ??= named(leading.at(-1) ?? path.join(at, name));
    }
    return place;
  };

  return {
    of: (entry, options = {}) => {
      const written = options.name === true ? entry : entry.replace(/\\/g, "/");
      const collapsed = path.resolve(dir, written);
      const rel = inside(dir, collapsed);
      const first = rel === undefined ? walk(dir, collapsed) : walk(dir, rel);
      const walks = [first];
      const at: string[] = [];
      // With no link on the way, a path written below the directory is where it says it is.
      // One written above it, or as an absolute path, is not written that way.
      if (
        first.place !== undefined &&
        (first.linked || path.isAbsolute(written) || setupFilePath(written) === undefined)
      ) {
        at.push(first.place);
      }
      if (options.opened === true && written.split("/").includes("..")) {
        const second = walk(dir, written);
        walks.push(second);
        if (second.linked && second.place !== undefined) at.push(second.place);
      }
      const coversAll = walks.map(ledToAll).find((link) => link !== undefined);
      return {
        at: belowAll(at),
        through: belowAll(walks.flatMap((one) => one.through)),
        crossed: belowAll(walks.flatMap((one) => one.crossed)),
        real: walks.flatMap((one) => (one.place !== undefined ? [one.place] : [])),
        ...(coversAll !== undefined ? { coversAll } : {}),
      };
    },
    linkedIn: (entry, except) => {
      const out: Following = { files: new Set(), directories: new Set() };
      const at = walk(dir, entry).place;
      if (at === undefined) return out;
      const ownSetup = !coversSpec(at);
      for (const { name, is } of entriesOf(at)) {
        if (is === "link" && name !== except) follow(at, name, out, ownSetup);
      }
      return out;
    },
    linkedBelow: (directories) => {
      const out: Following = { files: new Set(), directories: new Set() };
      const waiting = [...directories];
      const seen = new Set<string>();
      for (let at = waiting.pop(); at !== undefined; at = waiting.pop()) {
        // The spec's directory, or one that holds it, is not a directory of the setup.
        if (seen.has(at) || coversSpec(at)) continue;
        seen.add(at);
        for (const { name, is } of entriesOf(at)) {
          if (is === "directory") waiting.push(path.join(at, name));
          if (is !== "link") continue;
          const into = follow(at, name, out, true);
          if (into !== undefined) waiting.push(into);
        }
      }
      return out;
    },
    incomplete: () => unread,
  };
}
