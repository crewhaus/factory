/**
 * Where a harness's session root is, for a reader that is handed the harness
 * directory: Home, and anything else that reads a harness it did not start.
 *
 * The default is `<harness>/.crewhaus/sessions`. `CREWHAUS_SESSION_DIR`, from the
 * variables the caller already parsed out of the harness's environment files,
 * moves it, but only to a place inside the harness directory after every link is
 * followed: an override that escapes it is ignored, and the answer says so rather
 * than silently reading the default.
 *
 * The default is held to the same rule as an override. The answer's `contained`
 * says whether the root it names lies inside the harness directory once every link
 * is followed; a root that does not is unreachable for approvals, and
 * `containedSessionRoot` answers it only when it is contained, so a reader of
 * approvals cannot skip the check.
 *
 * It reads no `.env` file and no process environment. It does read the filesystem,
 * because containment is a realpath check: the harness directory and the deepest
 * ancestor of the candidate that is present (a link counts, whether or not its
 * target exists) are resolved, the part that is absent is re-appended, and the
 * result must lie inside. A directory that does not exist yet is honoured; a link
 * inside the harness that points out of it, or that cannot be resolved, is not.
 * Nor is a place inside another harness nested in this one: walking up from the
 * root's real place, the nearest directory that holds a `.crewhaus` folder must
 * be the harness itself.
 */
import { constants, accessSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { holdsPeopleRecords } from "@crewhaus/control-records";

/** The variable that moves a harness's session root. */
export const SESSION_DIR_ENV = "CREWHAUS_SESSION_DIR";

export type HarnessSessionRoot = {
  /** The directory the session files and the approvals live in. */
  readonly root: string;
  /** An override is in effect. */
  readonly overrideActive: boolean;
  /** An override was set, escaped the harness directory, and was ignored. */
  readonly overrideIgnored: boolean;
  /**
   * `root` lies inside the harness directory once every link is followed, checked
   * at the time of the call. A root that is not contained is unreachable for
   * approvals: nothing is read from it and nothing is decided there.
   */
  readonly contained: boolean;
};

function realOf(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** `child` is `parent` or lies inside it. Both are real, absolute paths. */
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Something is at `path` itself: a link counts, whether or not its target exists. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** `dir` holds a `.crewhaus` folder: it is a harness's directory. */
function holdsHarnessFolder(dir: string): boolean {
  try {
    return statSync(join(dir, ".crewhaus")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Walking up from `real` to `realRoot`, the first directory that holds a `.crewhaus`
 * folder is `realRoot` itself (or there is none before it): `real` is not another
 * harness nested in this one, nor inside one.
 */
function notInNestedHarness(realRoot: string, real: string): boolean {
  let at = real;
  while (inside(realRoot, at)) {
    if (at === realRoot) return true;
    if (holdsHarnessFolder(at)) return false;
    const parent = dirname(at);
    if (parent === at) return true;
    at = parent;
  }
  return true;
}

/**
 * `candidate` (absolute, or relative to `rootDir`) when it realpath-contains inside
 * `rootDir`, and not inside another harness nested in it, as given (not resolved
 * through links); `undefined` when the root cannot be read, the candidate escapes
 * it or lies in a nested harness, or a present part of it (a dangling link, say)
 * cannot be resolved.
 */
function containedTarget(rootDir: string, candidate: string): string | undefined {
  const realRoot = realOf(rootDir);
  if (realRoot === undefined) return undefined;
  const target = isAbsolute(candidate) ? resolve(candidate) : resolve(rootDir, candidate);
  let existing = target;
  while (!present(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return undefined;
    existing = parent;
  }
  const realExisting = realOf(existing);
  if (realExisting === undefined) return undefined;
  const mapped = realExisting + target.slice(existing.length);
  return inside(realRoot, mapped) && notInNestedHarness(realRoot, mapped) ? target : undefined;
}

/**
 * The session root of the harness at `harnessDir`, given the variables its
 * environment files set. The override is trimmed, an empty one is no override,
 * and a relative one is resolved against the harness directory. The default
 * keeps its joined path whatever the check answers; `contained` carries the answer.
 */
export function resolveHarnessSessionRoot(
  harnessDir: string,
  vars: Readonly<Record<string, string | undefined>>,
): HarnessSessionRoot {
  const fallback = join(harnessDir, ".crewhaus", "sessions");
  const defaultContained = (): boolean =>
    containedTarget(harnessDir, join(".crewhaus", "sessions")) !== undefined;
  const override = vars[SESSION_DIR_ENV]?.trim();
  if (override === undefined || override === "") {
    return {
      root: fallback,
      overrideActive: false,
      overrideIgnored: false,
      contained: defaultContained(),
    };
  }
  const resolved = containedTarget(harnessDir, override);
  if (resolved === undefined) {
    return {
      root: fallback,
      overrideActive: false,
      overrideIgnored: true,
      contained: defaultContained(),
    };
  }
  return { root: resolved, overrideActive: true, overrideIgnored: false, contained: true };
}

/**
 * The harness's session root when it lies inside the harness directory once every
 * link is followed, else `undefined`: the one root a reader or writer of approvals
 * uses, so an unreachable root is never opened.
 */
export function containedSessionRoot(
  harnessDir: string,
  vars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const answer = resolveHarnessSessionRoot(harnessDir, vars);
  return answer.contained ? answer.root : undefined;
}

/**
 * Every place inside a harness where its session files can be: the folder its environment
 * files name, when that is inside it, and the usual one, which holds what was written before
 * they named another. Whether anything is there, or can be opened, is not asked. A folder
 * that they do not name is not one of these.
 *
 * First consumer: {@link harnessSessionRoots}, and the reader that says which conversation a
 * file of the harness belongs to.
 */
export function harnessSessionPlaces(
  harnessDir: string,
  vars: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const { root } = resolveHarnessSessionRoot(harnessDir, vars);
  return [...new Set([root, join(harnessDir, ".crewhaus", "sessions")])];
}

/** Whether a folder is there and can be read, is not there, or is there and can't be. */
function folderAt(path: string): "open" | "absent" | "closed" {
  try {
    lstatSync(path);
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "closed";
  }
  try {
    accessSync(path, constants.R_OK | constants.X_OK);
    return statSync(path).isDirectory() ? "open" : "closed";
  } catch {
    return "closed";
  }
}

/**
 * The folders that hold a harness's session logs, for a reader that asks what they say of
 * all of its conversations: each of {@link harnessSessionPlaces} where something is, once
 * each. What they say is joined.
 *
 * `undefined` when that can't be told whole: one of them is there and can't be opened, or
 * leads outside the harness, or into another harness nested in it, once every link is
 * followed. A folder the environment files name outside the harness counts as one, and is
 * never looked at: that nothing is there now does not say that nothing was written there.
 * "Could not determine" is never "no logs".
 *
 * First consumers: Home's people check, and the knowledge index, which both ask which
 * conversations used a person's profile.
 */
export function harnessSessionRoots(
  harnessDir: string,
  vars: Readonly<Record<string, string | undefined>>,
): readonly string[] | undefined {
  if (resolveHarnessSessionRoot(harnessDir, vars).overrideIgnored) return undefined;
  const roots = new Map<string, string>();
  for (const place of harnessSessionPlaces(harnessDir, vars)) {
    if (containedTarget(harnessDir, place) === undefined) return undefined;
    const found = folderAt(place);
    if (found === "closed") return undefined;
    // By its real path: two names of one folder are one folder.
    const real = realOf(place) ?? place;
    if (found === "open" && !roots.has(real)) roots.set(real, place);
  }
  return [...roots.values()];
}

/**
 * Whether the harness at `harnessDir` holds people records, asked of its people directory and
 * then of each of {@link harnessSessionPlaces}, by control-records' `holdsPeopleRecords`. A
 * place that leads outside the harness, or into another harness nested in it, can't be asked,
 * and counts as holding them. A folder the environment files name outside the harness is not
 * looked at: a conversation kept there marks the harness's usual folder too. `readVars`, the
 * variables of the harness's environment files, is called only when the directory is absent.
 *
 * First consumers: Home's people check, its reads of a run's people mark, and the knowledge
 * index.
 */
export function harnessHoldsPeople(
  harnessDir: string,
  readVars: () => Readonly<Record<string, string | undefined>>,
): boolean {
  if (holdsPeopleRecords(harnessDir, { sessionRoot: [] })) return true;
  // Nothing is in a directory that is not there.
  if (!present(harnessDir)) return false;
  const places = harnessSessionPlaces(harnessDir, readVars());
  if (places.some((place) => containedTarget(harnessDir, place) === undefined)) return true;
  return holdsPeopleRecords(harnessDir, { sessionRoot: places });
}

/** The code a failed look at a path gave. */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown error";
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Why the sessions a harness keeps inside its folder can't be looked at, when they are there and
 * can't be opened. `undefined` when nothing is in the way: they can be reached, there are none, or
 * they are kept outside the harness, which `resolveHarnessSessionRoot` says.
 *
 * `containedSessionRoot` answers no root for such a harness, or the default in the place of an
 * override. Whoever takes that for no approvals asks here first.
 *
 * First consumers: the control service's pass over what is due, its cancel of a run and its
 * revocation sweep.
 */
export function closedSessionRoot(
  harnessDir: string,
  vars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const answer = resolveHarnessSessionRoot(harnessDir, vars);
  if (answer.contained && !answer.overrideIgnored) return undefined;
  const override = vars[SESSION_DIR_ENV]?.trim();
  const named = override === undefined || override === "" ? answer.root : override;
  const base = resolve(harnessDir);
  const target = isAbsolute(named) ? resolve(named) : resolve(base, named);
  let why: string | undefined;
  for (let at = target; ; at = dirname(at)) {
    let real: string;
    try {
      real = realpathSync(at);
    } catch (err) {
      const code = codeOf(err);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Where a link leads can't be told: it may be outside.
        if (isLink(at)) return undefined;
        why = `${at} can't be opened (${code})`;
      }
      if (at === base || dirname(at) === at) return why;
      continue;
    }
    // The deepest part of it that can be opened: what is closed below lies where this does.
    const realBase = realOf(base);
    return realBase !== undefined && inside(realBase, real) ? why : undefined;
  }
}
