import { type Stats, lstatSync, readlinkSync, realpathSync } from "node:fs";
import * as path from "node:path";
import {
  type SafeFsFailure,
  escapes,
  escapesAsWritten,
  fail,
  invalidPath,
  quote,
  unresolvable,
} from "./failure";
import { isWithin, sameName } from "./names";
import { holderOf, sameEntry } from "./place";

export { isWithin } from "./names";

/**
 * Where a path PHYSICALLY lands, resolved the way the kernel resolves it.
 *
 * The one walk of the tool packages: each `resolveSafe` asks it about the path
 * a caller named, and this package's operations ask it about everything
 * after that: the leaf joined onto a contained directory, the entries under
 * it, a link copied to a new depth. Two properties matter:
 *
 *   - `..` after a symlink goes to the parent of the link's TARGET, not back
 *     to where the link sits. `path.resolve("a/b/y/..")` folds that text to
 *     `a/b`, but when `y -> ../..` the kernel lands two levels higher, and
 *     every further `..` climbs again (security-11#5). So the walk is one
 *     component at a time, from a directory already known to be physical.
 *   - A dangling link is still a door: `open(O_CREAT)` through
 *     `evil -> /outside/x` creates `/outside/x`. A missing component ends the
 *     probing, but a link that exists as a NAME is always followed.
 *
 * `overlay` lets a caller ask the question about entries that do not exist
 * yet: a copy plans a tree, and a link it is about to create must be judged
 * with the links it is about to create beside it.
 */

export type PlannedEntry = {
  readonly kind: "directory" | "file" | "symlink";
  /** For a symlink: its target text. */
  readonly text?: string;
};

/** Physical absolute path → what a planned operation will put there. */
export type Overlay = ReadonlyMap<string, PlannedEntry>;

/** Symlink hops before the walk gives up, as the kernel does (ELOOP). */
const MAX_HOPS = 40;

const SPLIT = path.sep === "/" ? "/" : /[\\/]/;

function components(p: string): string[] {
  return p.split(SPLIT).filter((c) => c !== "" && c !== ".");
}

function nameExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

class LinkLoop extends Error {
  readonly code = "ELOOP";
}

const WINDOWS_PATH_MAX = 32_767;

/** The longest text the OS takes for a path: bytes, on Windows UTF-16 units. */
export const PATH_MAX =
  process.platform === "darwin" ? 1_024 : process.platform === "win32" ? WINDOWS_PATH_MAX : 4_096;

/** As the system's own error does, it carries the path that is too long. */
class PathTooLong extends Error {
  readonly code = "ENAMETOOLONG";
  constructor(readonly path: string) {
    super("the path, or a name in it, is too long");
  }
}

/** The longest name a volume on Windows holds, in UTF-16 units; a file's stream has a name of its own. */
const WINDOWS_NAME_MAX = 255;

/**
 * Is `p` too long to ask the system about, where the answer would be that nothing is there? Bun
 * gives that answer for a path of exactly {@link PATH_MAX} bytes, and Windows for a last name
 * longer than any volume holds.
 */
export function tooLongToAsk(p: string, platform: string = process.platform): boolean {
  if (platform !== "win32") return Buffer.byteLength(p) === PATH_MAX;
  const name = path.win32.basename(p);
  return (
    p.length >= WINDOWS_PATH_MAX || name.split(":").some((part) => part.length > WINDOWS_NAME_MAX)
  );
}

/**
 * `lstatSync` that throws `ENAMETOOLONG` for every path, and every last name, longer than the
 * system takes ({@link tooLongToAsk}). Asked name by name, no "nothing there" is about a length.
 */
export function lstatEntry(p: string): Stats {
  if (tooLongToAsk(p)) throw new PathTooLong(p);
  return lstatSync(p);
}

class UnreadableLink extends Error {
  readonly code = "EILSEQ";
}

/**
 * The text of the link at `p`. A link holds bytes, and the system follows
 * those: text that is not UTF-8 has no string that names the same place, so it
 * throws (`EILSEQ`) in place of answering with another name.
 */
export function readLinkText(p: string): string {
  const raw = readlinkSync(p, { encoding: "buffer" });
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw)) {
    throw new UnreadableLink("the link's text is not UTF-8");
  }
  return text;
}

/** For an error {@link physicalPath} threw: the physical directory the walk had reached. */
const reached = new WeakMap<object, string>();

export type PhysicalOptions = {
  readonly overlay?: Overlay;
  /**
   * A lexical prefix whose physical form is already known (the realpath'd
   * root), so the walk starts there instead of at `/`. Correct because
   * `realpath(lexical) === physical`, and it saves a lstat per component
   * of the root on every call.
   */
  readonly known?: { readonly lexical: string; readonly physical: string };
};

/**
 * The physical location of absolute path `abs`. The result can end in
 * components that do not exist (they are appended as written). Throws the
 * underlying errno error for anything but a missing component, and an
 * `ELOOP` error for a chain longer than 40 hops: callers fail closed.
 */
export function physicalPath(abs: string, options: PhysicalOptions = {}): string {
  return joined(place(abs, options));
}

/** Where a path lands: the part of it that is there, and the names below that part. */
type Landing = { readonly there: string; readonly below: string };

function joined({ there, below }: Landing): string {
  return below === "" ? there : pathOps.join(there, below);
}

function place(abs: string, options: PhysicalOptions = {}): Landing {
  const known = options.known;
  if (known !== undefined && isWithin(known.lexical, abs)) {
    return walk(known.physical, components(abs.slice(known.lexical.length)), options.overlay);
  }
  const root = path.parse(abs).root;
  return walk(root, components(abs.slice(root.length)), options.overlay);
}

/**
 * The system's own name for what is at `at`, links followed, each name as the
 * disk holds it; undefined when it gives none. Asked through `native`: on
 * Windows plain `realpathSync` repeats the names as they were asked.
 */
export function diskName(at: string): string | undefined {
  try {
    return realpathSync.native(at);
  } catch {
    return undefined;
  }
}

/**
 * Physical path `at` with each name below `above`, a directory on it, spelled
 * as the disk spells it: a filesystem that folds names opens an entry under
 * other spellings too. `above` keeps its own. `said` is the system's name for
 * `at`, and only spelling is taken from it: a name counts where it is the same
 * but for that, for the same entry of the same directory. So a file with a
 * second name, a directory the system reports under another one, or an entry it
 * gives no name for (a file that may not be read) keeps its name as written, and
 * every other name on the path is still spelled.
 */
function diskSpelling(above: string, at: string, system?: string): string {
  if (at === above) return at;
  const said = system ?? diskName(at);
  if (said === at) return at;
  const names = components(at.slice(above.length));
  const theirs = said?.split(path.sep).slice(-names.length) ?? [];
  // All of them at once, when nothing but their spelling differs.
  if (
    said !== undefined &&
    theirs.length === names.length &&
    names.every((name, i) => sameName(name, theirs[i] as string)) &&
    sameEntry(at, said)
  ) {
    return path.join(above, theirs.join(path.sep));
  }
  let written = above;
  let spelled = above;
  for (const name of names) {
    written = path.join(written, name);
    const whole = diskName(written);
    const own = whole === undefined ? name : path.basename(whole);
    const same =
      own === name || (whole !== undefined && sameName(name, own) && sameEntry(written, whole));
    spelled = path.join(spelled, same ? own : name);
  }
  return spelled;
}

/**
 * {@link physicalPath} with the part of the path that is there spelled as the
 * disk spells it, below `known` when it lies there. `named` is the system's own
 * name for the place where that is another one (a file's second name, a short
 * name on Windows).
 */
export function placeOnDisk(
  abs: string,
  options: PhysicalOptions = {},
): { readonly at: string; readonly named?: string } {
  const landing = place(abs, options);
  const { there } = landing;
  const base = options.known?.physical;
  const above = base !== undefined && isWithin(base, there) ? base : path.parse(there).root;
  const said = diskName(there);
  const at = joined({ ...landing, there: diskSpelling(above, there, said) });
  if (said === undefined) return { at };
  const named = joined({ ...landing, there: said });
  return named === at ? { at } : { at, named };
}

/**
 * Where relative path `rel` leads when followed from physical directory
 * `dirPhysical`: how the kernel reads a symlink's relative target, with
 * `..` applied AFTER each link, never folded as text first. The answer to
 * "where does this link point once it sits HERE" (security-11#2).
 */
export function physicalFrom(
  dirPhysical: string,
  rel: string,
  options: PhysicalOptions = {},
): string {
  return joined(placeFrom(dirPhysical, rel, options));
}

function placeFrom(dirPhysical: string, rel: string, options: PhysicalOptions): Landing {
  if (path.isAbsolute(rel)) return place(rel, options);
  return walk(dirPhysical, components(rel), options.overlay);
}

/** Where a path lands, and whether that is a root or beneath it; then `at` is spelled below the root. */
export type Placed = { readonly at: string; readonly inside: boolean };

/**
 * A link's absolute text may spell the root another way than the root does, so
 * the directories of the part that is there are compared as places. The names
 * below that part were never looked up, so they decide nothing.
 */
function judged(rootPhysical: string, first: Landing, overlay: Overlay | undefined): Placed {
  let landing = first;
  for (let hops = 0; hops <= MAX_HOPS; hops++) {
    const at = joined(landing);
    if (isWithin(rootPhysical, at)) return { at, inside: true };
    const holder = holderOf([rootPhysical], landing.there);
    if (holder === undefined) return { at, inside: false };
    const inside = joined({ ...landing, there: path.join(rootPhysical, holder.rel) });
    if (overlay === undefined) return { at: inside, inside: true };
    // A plan holds its entries by the root's own spelling: ask it by that one.
    const known = { lexical: rootPhysical, physical: rootPhysical };
    landing = place(inside, { overlay, known });
  }
  throw new LinkLoop(`more than ${MAX_HOPS} symbolic links`);
}

/** {@link physicalPath}, held against a root's realpath. Throws as that does. */
export function physicalIn(
  rootPhysical: string,
  abs: string,
  options: PhysicalOptions = {},
): Placed {
  return judged(rootPhysical, place(abs, options), options.overlay);
}

/** {@link physicalFrom}, held against a root's realpath. Throws as that does. */
export function physicalFromIn(
  rootPhysical: string,
  dirPhysical: string,
  rel: string,
  options: PhysicalOptions = {},
): Placed {
  return judged(rootPhysical, placeFrom(dirPhysical, rel, options), options.overlay);
}

/**
 * The path of `p` below directory `dir`, "" for `dir` itself, or undefined when
 * `p` lies elsewhere. Both are absolute, neither has to exist, and neither has
 * to be spelled like the other: what is compared is where each lands. When one
 * of them cannot be looked up, their text is.
 */
export function relativeToPlace(dir: string, p: string): string | undefined {
  try {
    const root = physicalPath(dir);
    const { at, inside } = physicalIn(root, p);
    return inside ? path.relative(root, at) : undefined;
  } catch {
    return isWithin(dir, p) ? path.relative(dir, p) : undefined;
  }
}

/** Is one of these absolute paths the other, or beneath it? Neither has to exist. */
export function placesOverlap(a: string, b: string): boolean {
  return relativeToPlace(a, b) !== undefined || relativeToPlace(b, a) !== undefined;
}

/**
 * The refusal for a path whose walk threw. The reason is said only of a place
 * inside the root: a walk that stopped beyond it is a way out like any other,
 * and what stopped it there is not told.
 */
export function notPlaced(root: Root, given: string, err: unknown, what?: string): SafeFsFailure {
  return stoppedOutside([root.physical], err) ? escapes(given, what) : unresolvable(given, err);
}

function stoppedOutside(roots: readonly string[], err: unknown): boolean {
  const at = typeof err === "object" && err !== null ? reached.get(err) : undefined;
  return at !== undefined && !roots.some((root) => isWithin(root, at)) && !holderOf(roots, at);
}

/**
 * {@link physicalPath} with its error as a refusal: where absolute path `abs`
 * lands, with no root it has to stay inside. Its reason may be about any
 * place, so it is not for a path that has to stay inside one:
 * {@link resolveContained} and {@link resolveAmong} word those.
 */
export function physicalPlace(
  abs: string,
): { readonly ok: true; readonly real: string } | SafeFsFailure {
  const bad = invalidPath(abs);
  if (bad !== undefined) return bad;
  try {
    return { ok: true, real: physicalPath(abs) };
  } catch (err) {
    return unresolvable(abs, err);
  }
}

/**
 * Where absolute path `abs` lands, which has to be one of `roots` or beneath
 * one. A root may be a file, and one that is not there holds nothing.
 */
export function resolveAmong(
  roots: readonly string[],
  abs: string,
): { readonly ok: true; readonly real: string } | SafeFsFailure {
  const bad = invalidPath(abs);
  if (bad !== undefined) return bad;
  const places = roots.flatMap((root) => {
    const at = physicalPlace(root);
    return at.ok ? [at.real] : [];
  });
  let landing: Landing;
  try {
    landing = place(abs);
  } catch (err) {
    return stoppedOutside(places, err) ? escapes(abs) : unresolvable(abs, err);
  }
  const real = joined(landing);
  return places.some((root) => isWithin(root, real)) || holderOf(places, landing.there)
    ? { ok: true, real }
    : escapes(abs);
}

/** The path operations the walk builds its strings with. */
const pathOps = { join: path.join, dirname: path.dirname };

/**
 * Test seam: wrap the walk's path operations, so a test can count the
 * characters they return. Pass `undefined` to restore.
 */
export function _setPathOpsForTest(
  next: { readonly join: typeof path.join; readonly dirname: typeof path.dirname } | undefined,
): void {
  pathOps.join = next?.join ?? path.join;
  pathOps.dirname = next?.dirname ?? path.dirname;
}

/**
 * The work is linear in the path and the link texts it meets, and so is what
 * a caller does with the answer: `there` is compared with a root a directory
 * at a time and is never longer than the system takes, `below` is only joined
 * on. A path comes from the model, so it can be long: taking a component copies
 * nothing that is still queued, and the names below a missing one are joined
 * once, at the end.
 */
function walk(start: string, initial: string[], overlay: Overlay | undefined): Landing {
  const at = { cur: start };
  try {
    return walkFrom(at, initial, overlay);
  } catch (err) {
    if (typeof err === "object" && err !== null) reached.set(err, at.cur);
    throw err;
  }
}

/** The walk itself; `at.cur` is the physical directory it has reached. */
function walkFrom(at: { cur: string }, initial: string[], overlay: Overlay | undefined): Landing {
  // Components still to walk, the next one LAST: a link's target goes on
  // top, so taking a component is a pop and nothing queued is copied.
  const pending = initial.slice().reverse();
  let hops = 0;
  // Once `cur` is a name that does not exist, the components written after
  // it are kept in `tail` and joined once at the end. Nothing below a name
  // that does not exist can exist either, so none of them is probed.
  let missing = false;
  const tail: string[] = [];
  while (pending.length > 0) {
    const comp = pending.pop() as string;
    if (comp === "..") {
      if (tail.length > 0) {
        tail.pop();
        // Still at or below the missing name, where nothing exists; but a
        // directory the plan is about to create counts as real (see below),
        // so a plan is asked about the very path it would have to hold.
        if (overlay !== undefined) {
          const planned = tail.length > 0 ? pathOps.join(at.cur, tail.join(path.sep)) : at.cur;
          if (overlay.has(planned)) {
            at.cur = planned;
            tail.length = 0;
            missing = false;
          }
        }
        continue;
      }
      at.cur = pathOps.dirname(at.cur);
      // Climbing out of the missing region lands back on real directories,
      // whose own children must be probed again. A directory the plan is
      // about to create counts as real: a link planned inside it is followed
      // once it exists, so it must be followed here too.
      if (missing) missing = overlay?.has(at.cur) !== true && !nameExists(at.cur);
      continue;
    }
    if (missing) {
      tail.push(comp);
      continue;
    }
    const next = pathOps.join(at.cur, comp);
    let linkText: string | undefined;
    const planned = overlay?.get(next);
    if (planned !== undefined) {
      if (planned.kind === "symlink") linkText = planned.text ?? "";
    } else {
      try {
        if (lstatEntry(next).isSymbolicLink()) linkText = readLinkText(next);
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
        missing = true;
      }
    }
    if (linkText === undefined) {
      at.cur = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_HOPS) throw new LinkLoop(`more than ${MAX_HOPS} symbolic links`);
    let parts: string[];
    if (path.isAbsolute(linkText)) {
      const root = path.parse(linkText).root;
      at.cur = root;
      parts = components(linkText.slice(root.length));
    } else {
      // Relative to the directory that really holds the link: `cur`, which
      // is physical by construction.
      parts = components(linkText);
    }
    for (let i = parts.length - 1; i >= 0; i--) pending.push(parts[i] as string);
  }
  if (!missing) return { there: at.cur, below: "" };
  // One string, not one argument per component: Bun's `path.join` keeps only
  // (argument count mod 65,536) of its arguments, without a word.
  const first = path.basename(at.cur);
  return {
    there: pathOps.dirname(at.cur),
    below: tail.length > 0 ? `${first}${path.sep}${tail.join(path.sep)}` : first,
  };
}

/** A root prepared once: its lexical form and its realpath. */
export type Root = { readonly lexical: string; readonly physical: string };

export function prepareRoot(root: string, given: string): Root | SafeFsFailure {
  const lexical = path.resolve(root);
  try {
    return { lexical, physical: realpathSync(lexical) };
  } catch {
    return fail(
      "not-found",
      given,
      `the workspace root for ${quote(given)} does not exist or cannot be read`,
    );
  }
}

/**
 * A leaf (or a relative path) under a directory's `rel`, for handing back to
 * this module: `joinRel("", "package.json")` is `"package.json"`, where a
 * template string would give `"/package.json"`, an absolute path outside
 * the root. `rel` is "" for the root itself.
 */
export function joinRel(rel: string, leaf: string): string {
  return path.posix.join(rel === "" ? "." : rel, leaf);
}

/** Slash-separated on every OS. */
export function toPosix(p: string): string {
  return path.sep === "/" ? p : p.split(path.sep).join("/");
}

export type Contained = {
  readonly ok: true;
  /** The path as the caller gave it. */
  readonly given: string;
  /** Lexical absolute path: what the caller named, `..` folded as text. */
  readonly abs: string;
  /**
   * Physical absolute path, inside the root's realpath. Do I/O on this, never
   * on `abs`: this is the place that was checked. Its names below the root are
   * spelled as the caller or a link's text spells them, so two places are
   * compared with `samePlace`, never as text, and a decision by a name or an
   * extension needs the disk's spelling: `spelling: "disk"`.
   */
  readonly real: string;
  /** Slash-separated, relative to the root, lexical; "" for the root itself. */
  readonly rel: string;
};

export type ResolveOptions = {
  /**
   * Follow a symlink at the final component (default true). False resolves
   * the PARENT physically and keeps the leaf name, so `real` names the link
   * itself: what a stat of the link, a delete of the link, or a check that
   * refuses links needs.
   */
  readonly followLeaf?: boolean;
  /**
   * How `real` spells the part of the path that is there, below the root:
   * "written" (the default) as the caller and the links on the way do, "disk"
   * as the directories that hold it do. A name that is not there yet, and the link
   * itself with `followLeaf: false`, stay as written.
   */
  readonly spelling?: "written" | "disk";
};

/**
 * The lexical absolute path, and the prefix of it whose physical form is
 * known. An absolute path may be spelled through the root's realpath
 * (`/private/var/…` for a root given as `/var/…`), which is the same place.
 */
function lexicalAbs(
  root: Root,
  given: string,
): { abs: string; base: string; known: PhysicalOptions["known"] } | SafeFsFailure {
  const bad = invalidPath(given);
  if (bad !== undefined) return bad;
  const abs = path.resolve(root.lexical, given);
  if (isWithin(root.lexical, abs)) return { abs, base: root.lexical, known: root };
  if (isWithin(root.physical, abs)) {
    return {
      abs,
      base: root.physical,
      known: { lexical: root.physical, physical: root.physical },
    };
  }
  return escapesAsWritten(given);
}

/** {@link resolveContained} against a root already prepared. */
export function resolveIn(
  root: Root,
  given: string,
  options: ResolveOptions = {},
): Contained | SafeFsFailure {
  const lex = lexicalAbs(root, given);
  if ("ok" in lex) return lex;
  const { abs, base, known } = lex;
  // The place asked about: the path's own, or its directory's, with the name kept.
  const followLeaf = options.followLeaf ?? true;
  const leaf = followLeaf || abs === base ? "" : path.basename(abs);
  let landing: Landing;
  try {
    landing =
      abs === base
        ? { there: root.physical, below: "" }
        : place(leaf === "" ? abs : path.dirname(abs), { known });
  } catch (err) {
    return notPlaced(root, given, err);
  }
  let { there } = landing;
  if (!isWithin(root.physical, path.join(joined(landing), leaf))) {
    // The directory is asked about, never the name in it, which may be a link.
    const holder = holderOf([root.physical], there);
    if (holder === undefined) return escapes(given);
    there = path.join(root.physical, holder.rel);
  }
  if (options.spelling === "disk") there = diskSpelling(root.physical, there);
  const real = path.join(joined({ ...landing, there }), leaf);
  return { ok: true, given, abs, real, rel: toPosix(path.relative(base, abs)) };
}

/**
 * Resolve `given` (relative to `root`, or absolute) to where it physically
 * lands, or refuse it with `escapes-root`. Symlinks anywhere on the way are
 * followed, dangling ones included, and the result must stay inside the
 * root's realpath. A missing tail is allowed, so a destination can be
 * checked before it is created.
 */
export function resolveContained(
  root: string,
  given: string,
  options: ResolveOptions = {},
): Contained | SafeFsFailure {
  const prepared = prepareRoot(root, given);
  if ("ok" in prepared) return prepared;
  return resolveIn(prepared, given, options);
}
