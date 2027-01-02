/**
 * 0.8.0 (design/0.8.0-provability-release.md §1 principle 1, §5.2) — the
 * runtime-state roots a run hands its tools on the bridge
 * (`RuntimeBridge.protectedRoots`, runtime-core's `runtimeStateRoots`): the
 * session logs, the spilled tool results and the proof bundles, which the
 * provability gate and `continuity.proof` read as evidence, and the files
 * that control the run, which decide what the agent may do next — the
 * harness's run files (`.crewhaus/run`), settings file
 * (`.crewhaus/settings.json`), gate records, environment files, compiled bundle
 * and dependencies, and Hangar's directory. Evidence is checked only while the agent cannot write it, and the
 * files that control the run are not its tools' to write. A root is a
 * directory, holding everything under it, or an exact file, holding only
 * itself.
 *
 * permission-engine's runtime-state floor denies a call that NAMES a path
 * inside one. A tool that writes BENEATH a directory it names reaches past
 * that: a tree copied or moved onto `.crewhaus`, an archive whose top-level
 * `.crewhaus` replaces the workspace's, a patch whose file lies in the
 * session log directory, the workspace root removed. These let such a tool
 * refuse, before it writes, a write that would land in (or remove) one.
 *
 * Every root is given as the runtime spells it — absolute, absolute with
 * links followed, workspace-relative — and a path is compared as resolved
 * and where it lands (this package's one walk, a link to nothing followed
 * too), so a link on the way neither hides a root nor invents one. A path
 * whose place cannot be looked up counts as held: these answer for a write, or
 * for a read of a credential, and what cannot be told is not let through.
 * Each name is compared by
 * {@link foldedName} on every volume: a tool is not told how the volume it
 * writes to compares names, and refusing a name that folds to a root's costs
 * nothing.
 *
 * {@link keptPlaces} looks the roots up once and answers for many paths; the
 * functions that take a list of roots ask it for one.
 *
 * A repository's git directory is held by name, not by root: it may lie
 * anywhere in the workspace. {@link namesGitDirectory} reads a path's names,
 * and {@link landsInGitDirectory} also reads where its links lead.
 *
 * Once a conversation used a person's profile notes, the harness's state directories come last
 * among the roots ({@link ProtectedRoots}). One does not hold what lies in its worktrees
 * ({@link inWorktreeOf}), and its refusal gives a reason of its own. Which roots those are goes by
 * where they come from: a root of the run that happens to have that name holds all in it.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, join, normalize, parse, relative, resolve, sep } from "node:path";
import { unresolvedReason } from "./failure";
import { foldedName, isWithin } from "./names";
import { type PhysicalOptions, placeOnDisk, resolveContained } from "./resolve";
import { inWorktreeOf, notesKeptOutRefusal } from "./state-directory";

export { foldedName } from "./names";

/** An absolute path with each name folded ({@link foldedName}); a drive's letter in one case. */
export function foldedPath(path: string): string {
  const { root } = parse(path);
  return `${root.toLowerCase()}${path.slice(root.length).split(sep).map(foldedName).join(sep)}`;
}

/**
 * The roots a call's own look asks about. `notesKeptOut` are those among them that are there only
 * because the conversation used a person's profile notes: the harness's state directories. A list
 * taken from this one some other way than {@link rootsBesideStore} says nothing of them, and then
 * holds their worktrees too.
 */
export interface ProtectedRoots extends ReadonlyArray<string> {
  readonly notesKeptOut?: readonly string[];
}

/** `roots`, saying which of them are there for the notes alone. */
function withNotesKeptOut(roots: readonly string[], notes: readonly string[]): ProtectedRoots {
  return notes.length === 0 ? roots : Object.assign([...roots], { notesKeptOut: notes });
}

/** One list of roots on a tool call's bridge, or none when the run declares none. */
function bridgeRoots(
  ctx: unknown,
  field: "protectedRoots" | "notesKeptOut" | "credentialRoots",
): readonly string[] {
  if (typeof ctx !== "object" || ctx === null) return [];
  const bridge = (ctx as { readonly bridge?: unknown }).bridge;
  if (typeof bridge !== "object" || bridge === null) return [];
  const roots = (bridge as Readonly<Record<string, unknown>>)[field];
  return Array.isArray(roots)
    ? roots.filter((root): root is string => typeof root === "string" && root.trim() !== "")
    : [];
}

/**
 * The roots on a tool call's bridge, or none when the run declares none. The state directories a
 * conversation that used notes keeps out of come last, so a place another root holds keeps that
 * one's answer; one that is a root of the run as well stays that.
 */
export function protectedRootsOf(ctx: unknown): ProtectedRoots {
  const roots = bridgeRoots(ctx, "protectedRoots");
  const notes = bridgeRoots(ctx, "notesKeptOut").filter((dir) => !roots.includes(dir));
  return withNotesKeptOut([...roots, ...notes], notes);
}

/** The credential roots on a tool call's bridge, or none when the run declares none. */
export function credentialRootsOf(ctx: unknown): readonly string[] {
  return bridgeRoots(ctx, "credentialRoots");
}

const CREDENTIAL_FILE_NAME = /^(?:\.env(?:\.(?!(?:example|sample|template)$)[^/\\]+)?|\.npmrc)$/i;

/** A file name that holds credentials wherever it sits: a dotenv file, an npm config. */
export function isCredentialFileName(name: string): boolean {
  return CREDENTIAL_FILE_NAME.test(name);
}

/**
 * Whether a name is an environment file's or the npm configuration's, in the widest reading:
 * whatever starts with `.env`, an example file's included.
 *
 * First consumers: what a build is, what a rehearsal's copy leaves out and what it may read.
 */
export const isCredentialName = (name: string): boolean => /^(?:\.env|\.npmrc$)/i.test(name);

/** Is this name, as a volume that folds names reads it, one {@link isCredentialFileName} matches? */
function foldsToCredentialName(path: string): boolean {
  return isCredentialFileName(foldedName(basename(path)));
}

type OnDisk = ReturnType<typeof placeOnDisk>;

/** One spelling of a path, and that spelling folded for a comparison. */
type Spelling = { readonly text: string; readonly folded: string };

const spelling = (text: string): Spelling => ({ text, folded: foldedPath(text) });

/** Is `inner` `outer` or inside it, each name compared by {@link foldedName}? */
const within = (inner: Spelling, outer: Spelling): boolean => isWithin(outer.folded, inner.folded);

/**
 * Does `root` hold `inner`, by this spelling of it? A state directory that is one only for the
 * notes does not hold what lies in its worktrees ({@link inWorktreeOf}).
 */
function holdsWithin(root: PlacedRoot, by: Spelling, inner: Spelling): boolean {
  if (!within(inner, by)) return false;
  return !root.forNotes || !inWorktreeOf(relative(by.folded, inner.folded).split(sep));
}

/** A path as {@link KeptPlaces} compares it, looked up once for all its questions. */
export type PlacedPath = {
  /** The absolute path asked about. */
  readonly abs: string;
  /** Could where it leads be looked up? What cannot be told counts as held. */
  readonly known: boolean;
  /** Where it lands, as {@link placeOnDisk} says it. */
  readonly place: OnDisk | undefined;
  /** As resolved, where it lands, and the system's own name for that place. */
  readonly spelled: readonly Spelling[];
};

/** A root as compared, and whether it is one of {@link ProtectedRoots}' `notesKeptOut`. */
type PlacedRoot = PlacedPath & { readonly forNotes: boolean };

/** Answers about one set of roots, each root looked up once, when first asked about. */
export type KeptPlaces = {
  /** `path` looked up, for more than one question about it. */
  readonly placed: (path: string) => PlacedPath;
  /** {@link protectedRootHolding} */
  readonly holding: (path: string | PlacedPath) => string | undefined;
  /** {@link protectedRootBeneath} */
  readonly beneath: (dir: string | PlacedPath) => string | undefined;
  /** {@link protectedRootsBeneath} */
  readonly allBeneath: (
    dir: string | PlacedPath,
  ) => Array<{ readonly root: string; readonly rel: string }>;
  /** {@link protectedRootLinkedInto} */
  readonly linkedInto: (path: string, landsAt: string | PlacedPath) => string | undefined;
  /** {@link isHeldFile} */
  readonly holdsFile: (path: string | PlacedPath) => boolean;
  /** {@link landsInGitDirectory} */
  readonly inGitDirectory: (path: string | PlacedPath) => boolean;
};

/**
 * What `roots` hold, for a call that asks about many paths: the roots are
 * looked up once and every path is compared with that, so the work is the roots
 * and the paths, not one times the other. Make one for a call and let it go: a
 * link made on the way to a root later is not seen.
 */
export function keptPlaces(roots: ProtectedRoots, cwd: string = process.cwd()): KeptPlaces {
  const here = resolve(cwd);
  let physical: string | undefined | null = null;
  /** A walk below the working directory starts there, not at the top. */
  const from = (abs: string): PhysicalOptions => {
    if (physical === null) {
      try {
        physical = realpathSync(here);
      } catch {
        physical = undefined;
      }
    }
    if (physical === undefined) return {};
    if (isWithin(here, abs)) return { known: { lexical: here, physical } };
    return isWithin(physical, abs) ? { known: { lexical: physical, physical } } : {};
  };
  const lookUp = (abs: string): OnDisk | undefined => {
    try {
      return placeOnDisk(abs, from(abs));
    } catch {
      return undefined;
    }
  };
  const placed = (path: string): PlacedPath => {
    const abs = resolve(here, path);
    const place = lookUp(abs);
    const texts = [abs, place?.at, place?.named].filter((p): p is string => p !== undefined);
    return {
      abs,
      known: place !== undefined,
      place,
      spelled: [...new Set(texts)].map(spelling),
    };
  };
  const asked = (path: string | PlacedPath): PlacedPath =>
    typeof path === "string" ? placed(path) : path;

  const found = new Map<string, PlacedRoot>();
  /** A root as compared: by the name written alone when nothing can look it up. */
  const rootAt = (root: string): PlacedRoot => {
    const before = found.get(root);
    if (before !== undefined) return before;
    const now = { ...placed(root), forNotes: roots.notesKeptOut?.includes(root) === true };
    found.set(root, now);
    return now;
  };
  const first = (at: PlacedPath, holds: (root: PlacedRoot) => boolean): string | undefined =>
    at.known ? roots.find((root) => holds(rootAt(root))) : roots[0];
  let ownPlace: PlacedPath | undefined;

  const holding = (
    path: string | PlacedPath,
    among: (root: PlacedRoot) => boolean = () => true,
  ): string | undefined => {
    if (roots.length === 0) return undefined;
    const at = asked(path);
    return first(
      at,
      (root) =>
        among(root) && at.spelled.some((p) => root.spelled.some((r) => holdsWithin(root, r, p))),
    );
  };

  return {
    placed,
    holding: (path) => holding(path),
    beneath: (dir) => {
      if (roots.length === 0) return undefined;
      const at = asked(dir);
      return first(at, ({ spelled }) => at.spelled.some((d) => spelled.some((r) => within(r, d))));
    },
    allBeneath: (dir) => {
      if (roots.length === 0) return [];
      const at = asked(dir);
      if (!at.known) return roots.map((root) => ({ root, rel: "" }));
      return roots.flatMap((root) => {
        const { spelled } = rootAt(root);
        for (const d of at.spelled) {
          const r = spelled.find((one) => within(one, d));
          if (r === undefined) continue;
          // The root's own names below `dir`, as `dir` may spell its part another way.
          const below = relative(d.folded, r.folded);
          const names = below === "" ? 0 : below.split(sep).length;
          return [{ root, rel: names === 0 ? "" : r.text.split(sep).slice(-names).join(sep) }];
        }
        return [];
      });
    },
    linkedInto: (path, landsAt) => {
      if (roots.length === 0) return undefined;
      const lands = asked(landsAt);
      if (!lands.known) return roots[0];
      const named = spelling(resolve(here, path));
      const carried = (among: (root: PlacedRoot) => boolean) => {
        const stays = roots.some((root) => {
          const at = rootAt(root);
          const { abs, place } = at;
          if (place === undefined || !among(at)) return false;
          if (!holdsWithin(at, spelling(abs), named)) return false;
          const real = spelling(place.at);
          return lands.spelled.some((p) => within(p, real));
        });
        return { stays, into: stays ? undefined : holding(lands, among) };
      };
      // A state directory holds other roots: a link from one of them into the next stays in it
      // and is no less a link out of the first.
      const beside = carried((root) => !root.forNotes);
      if (beside.stays || beside.into !== undefined) return beside.into;
      return carried((root) => root.forNotes).into;
    },
    holdsFile: (path) => {
      const at = asked(path);
      return (
        !at.known ||
        at.spelled.some(({ text }) => foldsToCredentialName(text)) ||
        holding(at) !== undefined
      );
    },
    inGitDirectory: (path) => {
      const at = asked(path);
      if (namesGitDirectory(relative(here, at.abs))) return true;
      ownPlace ??= placed(here);
      const [own, place] = [ownPlace.place, at.place];
      if (own === undefined || place === undefined) return true;
      return (
        namesGitDirectory(relative(own.at, place.at)) ||
        namesGitDirectory(relative(own.named ?? own.at, place.named ?? place.at))
      );
    },
  };
}

/**
 * The protected root `path` lies in (or is), or `undefined`: a write there
 * writes the run's own record. A path whose place cannot be looked up may lie
 * in any, so it is held by the first.
 */
export function protectedRootHolding(
  path: string,
  roots: ProtectedRoots,
  cwd: string = process.cwd(),
): string | undefined {
  return keptPlaces(roots, cwd).holding(path);
}

/**
 * Whether `path` is a file a run keeps from its tools: by its last name, written
 * or where its links lead, or inside one of `held` (`credentialRootsOf`). One
 * whose place cannot be looked up is.
 */
export function isHeldFile(
  path: string,
  held: readonly string[],
  cwd: string = process.cwd(),
): boolean {
  return keptPlaces(held, cwd).holdsFile(path);
}

/**
 * For a tool reading the tree at `dir` without following a link: whether a file
 * at this path relative to `dir` is one a run keeps from its tools. Where `held`
 * stands against `dir` is worked out once, so the check costs no file system call
 * per file. No `held` holds nothing.
 */
export function heldInTree(
  dir: string,
  held: readonly string[],
  cwd: string = process.cwd(),
): (rel: string) => boolean {
  if (held.length === 0) return () => false;
  const kept = keptPlaces(held, cwd);
  const at = kept.placed(dir);
  if (kept.holding(at) !== undefined) return () => true;
  const folded = (rel: string): string => normalize(rel).split(sep).map(foldedName).join(sep);
  const below = kept.allBeneath(at).map(({ rel }) => folded(rel));
  return (rel) => {
    const key = folded(rel);
    return (
      foldsToCredentialName(key) || below.some((root) => key === root || key.startsWith(root + sep))
    );
  };
}

/**
 * The protected root a link carries `path` into, or `undefined`. `landsAt` is
 * where the path resolves, which a caller's own resolver also knows for a link
 * whose target does not exist yet. A path named inside a root that stays in it
 * has come through no such link, however that root is itself reached: a tool
 * that keeps a store in a root by name goes on working where an operator has
 * linked the directory that holds it.
 */
export function protectedRootLinkedInto(
  path: string,
  landsAt: string,
  roots: ProtectedRoots,
  cwd: string = process.cwd(),
): string | undefined {
  return keptPlaces(roots, cwd).linkedInto(path, landsAt);
}

/**
 * The protected root that lies in `dir` (or is it), or `undefined`: what is
 * written beneath `dir` may land in it, and removing or replacing `dir`
 * removes it. A `dir` whose place cannot be looked up may hold any.
 */
export function protectedRootBeneath(
  dir: string,
  roots: ProtectedRoots,
  cwd: string = process.cwd(),
): string | undefined {
  return keptPlaces(roots, cwd).beneath(dir);
}

/**
 * Every protected root that lies in `dir` (or is it), each with its path
 * below `dir` (`""` for `dir` itself), measured between spellings that
 * agree — `dir` as resolved against a root as resolved, or both with links
 * followed — so a root reached only through a link is still placed. A `dir`
 * whose place cannot be looked up is given every root, as `dir` itself.
 */
export function protectedRootsBeneath(
  dir: string,
  roots: ProtectedRoots,
  cwd: string = process.cwd(),
): Array<{ readonly root: string; readonly rel: string }> {
  return keptPlaces(roots, cwd).allBeneath(dir);
}

/**
 * `roots` without `store`'s own spellings, for a tool that keeps its store in a
 * root and adds to it through a format of its own: every other root still
 * holds. `store` keeps its place by name, and with the directories above it
 * followed, so an operator's link at `.crewhaus` changes nothing. A link at the
 * store itself leaves where it leads among the roots, so that link cannot make
 * another root the tool's store. A store whose directory cannot be looked up is
 * left out by its name alone.
 */
export function rootsBesideStore(
  store: string,
  roots: ProtectedRoots,
  cwd: string = process.cwd(),
): ProtectedRoots {
  const { placed } = keptPlaces([], cwd);
  const named = resolve(cwd, store);
  const dir = placed(dirname(named)).place?.at;
  const landsAt = dir === undefined ? named : join(dir, basename(named));
  const beside = roots.filter((root) => {
    const { abs, place } = placed(root);
    return abs !== named && abs !== landsAt && place?.at !== landsAt;
  });
  const notes = (roots.notesKeptOut ?? []).filter((root) => beside.includes(root));
  return withNotesKeptOut(beside, notes);
}

/**
 * Does `path` have a name git treats as its own directory? Each name is compared
 * by {@link foldedName} on every volume, so `.GIT`, `.git.`, `.git ` and
 * `.git::$INDEX_ALLOCATION` count, as does the short name `git~1`; `.gitignore`,
 * `.github` and `foo.git` do not. Give a workspace-relative path: a workspace
 * that itself sits under such a name is not inside a git directory of its own.
 */
export function namesGitDirectory(path: string): boolean {
  return path.split(/[\\/]/).some((name) => {
    const folded = foldedName(name);
    return folded === ".git" || folded === "git~1";
  });
}

/**
 * Does `path` lie under a name git treats as its own directory, read from the
 * workspace `cwd` both as resolved and where it lands? A path whose place
 * cannot be looked up may lie under one, so it does.
 */
export function landsInGitDirectory(path: string, cwd: string = process.cwd()): boolean {
  return keptPlaces([], cwd).inGitDirectory(path);
}

/** The refusal a tool returns for a write into a repository's git directory. */
export function gitDirectoryWriteRefusal(tool: string, what: string): string {
  return `${tool}: refused — ${what} would write inside a repository's git directory, which belongs to git and to the person running it. Nothing was written.`;
}

/**
 * The refusal a tool returns for a write into a protected root. Given the `root` it reaches and
 * the `roots` it asked about, one that is there for the conversation's notes alone answers with
 * that reason ({@link notesKeptOutRefusal}).
 */
export function protectedWriteRefusal(
  tool: string,
  what: string,
  root?: string,
  roots?: ProtectedRoots,
): string {
  if (root !== undefined && roots?.notesKeptOut?.includes(root)) return notesKeptOutRefusal(tool);
  return `${tool}: refused — ${what} would write where the runtime keeps its own record of the run (session logs, spilled tool results, proof bundles) or the files that control it (the harness's run files, settings, gate records, environment files, compiled bundle and dependencies, Hangar's directory), which no tool may change. Nothing was written.`;
}

/** The refusal a tool returns for an input that names a file a run keeps from its tools. */
export function heldFileRefusal(tool: string, what: string): string {
  return `${tool}: refused — ${what} names a credential file this run keeps from its tools. Nothing was written.`;
}

/**
 * The refusal for a path whose place could not be looked up ({@link PlacedPath}'s
 * `known`): the reason, not the root or file it may be. For a place outside
 * `cwd` it says only that.
 */
export function unplacedRefusal(
  tool: string,
  what: string,
  path: string,
  cwd: string = process.cwd(),
): string {
  const at = resolveContained(cwd, path);
  const reason = at.ok ? "it changed while it was looked up" : unresolvedReason(at);
  return `${tool}: refused — ${what}: ${reason ?? "it leads outside the workspace"}. Nothing was written.`;
}
