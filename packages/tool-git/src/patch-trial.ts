/**
 * A patch tried in a folder of its own, so that git itself says what it leaves.
 *
 * The folder is made in the system's temporary folder, for this user alone. It
 * is removed when the call ends, and also when the program is asked to stop
 * meanwhile (not on Windows, and not when it is killed outright). It holds a
 * tree that stands for the repository's top level, with only what the patch
 * names in it, links as links. The same `git apply` runs there with the
 * repository's own settings, and with a copy of the index where the call uses
 * one. What git leaves in the tree is then asked about name by name
 * ({@link PatchTrial.entry}, {@link PatchTrial.links}).
 *
 * git itself writes nothing into the workspace or its git directory: the index
 * is a copy, new objects go to the folder, and no hook runs.
 *
 * Three things a caller should know:
 *
 *   - The workspace can change between the trial and the real run, and nothing
 *     here guards against that.
 *   - The repository's filters run in the trial as well, smudge filters too:
 *     also for a call that only asks, and for a patch that is then refused. What
 *     a filter itself writes or fetches is its own doing.
 *   - A filter that needs a file of the working tree which the patch does not
 *     name makes the trial, and so the call, fail.
 */
import { randomUUID } from "node:crypto";
import {
  type Stats,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import { type PlannedEntry, foldedName, lstatEntry, readLinkText } from "@crewhaus/tool-safety/fs";
import { readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { addHostExitHook } from "@crewhaus/tool-safety/streams";
import { type GitRun, type Repo, type RunOptions, newlyUnmerged, unmergedPaths } from "./git-run";
import { realOrUndefined } from "./repo-bounds";

/** What one trial may copy, make and keep in mind. */
export type TrialLimits = {
  /** Entries of any kind. */
  readonly entries: number;
  /** Bytes of files. */
  readonly bytes: number;
  /** Characters of the paths kept for all names together: each step of a name has its own. */
  readonly pathChars: number;
};

export const TRIAL_LIMITS: TrialLimits = {
  entries: 10_000,
  bytes: 64 * 1024 * 1024,
  pathChars: 10_000_000,
};
/** Most of the index's own list that is read. A name past it that the index skips fails the trial. */
export const MAX_TRACKED_CHARS = 64_000_000;
/** After how many steps of the patch's names the program's other work gets a turn. */
const TURN = 200;

/** Gives the program's other work a turn now and then, for as long as the call is not stopped. */
export class Turns {
  /** Steps gone since the last turn. */
  private gone = 0;

  constructor(private readonly signal?: AbortSignal) {}

  /** `steps` more are gone, or are up next; false once the call is stopped. */
  async after(steps: number): Promise<boolean> {
    this.gone += steps;
    if (this.gone >= TURN) {
      this.gone = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return this.signal?.aborted !== true;
  }
}

/** A patch whose trial ended early: why, as a clause about it, and what the caller can do. */
export class NotTried extends Error {
  constructor(
    why: string,
    readonly instead: string,
  ) {
    super(why);
  }
}

function codeOf(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

/** What is at `at`, a link not followed; undefined when nothing is there. */
function statsAt(at: string): Stats | undefined {
  try {
    return lstatEntry(at);
  } catch (err) {
    const code = codeOf(err);
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    return undefined;
  }
}

/** Which entry of the disk this is, or undefined where the disk does not say. */
function identity(stats: Stats): string | undefined {
  return stats.ino === 0 ? undefined : `${stats.dev}:${stats.ino}`;
}

/**
 * The first name of a patch that lies beyond a symbolic link in the workspace,
 * or undefined. That goes for a link the patch itself takes away or puts
 * something else in place of as well: whether git can remove it is only known
 * once it has tried. Each directory is looked at once, and where nothing can
 * be looked up git answers for it. A call that is stopped is given no name: git
 * is not started for it any more.
 */
export async function nameBeyondLink(
  top: string,
  names: Iterable<string>,
  turns: Turns,
): Promise<string | undefined> {
  /** By directory: does the way end there? */
  const ends = new Map<string, boolean>();
  let steps = 1;
  for (const name of names) {
    if (!(await turns.after(steps))) return undefined;
    steps = 1;
    for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1)) {
      steps += 1;
      const above = name.slice(0, at);
      let end = ends.get(above);
      if (end === undefined) {
        let stats: Stats | undefined;
        try {
          stats = statsAt(nodePath.join(top, above));
        } catch {
          stats = undefined;
        }
        if (stats?.isSymbolicLink() === true) return name;
        end = stats?.isDirectory() !== true;
        ends.set(above, end);
      }
      if (end) break;
    }
  }
  return undefined;
}

/**
 * The first of these names that is a symbolic link in the workspace, or of which
 * that can't be told (`known` is false then, as for a call that is stopped).
 */
export async function linkNamed(
  top: string,
  names: Iterable<string>,
  turns: Turns,
): Promise<{ readonly name: string; readonly known: boolean } | undefined> {
  for (const name of names) {
    if (!(await turns.after(1))) return { name, known: false };
    try {
      if (statsAt(nodePath.join(top, name))?.isSymbolicLink() === true) {
        return { name, known: true };
      }
    } catch {
      return { name, known: false };
    }
  }
  return undefined;
}

/**
 * The names as text that sorts what lies below one right after it: no name holds
 * a NUL, and nothing sorts before one.
 */
function inOrder(names: Iterable<string>): string[] {
  return [...names].map((name) => name.replaceAll("/", "\0")).sort();
}

/** Tells of a path whether it is one of these names, or a folder on the way to one. */
export function onTheWayTo(names: Iterable<string>): (path: string) => boolean {
  const sorted = inOrder(names);
  return (path) => {
    const wanted = path.replaceAll("/", "\0");
    let [from, to] = [0, sorted.length];
    while (from < to) {
      const middle = (from + to) >>> 1;
      if ((sorted[middle] ?? "") < wanted) from = middle + 1;
      else to = middle;
    }
    const next = sorted[from];
    return next !== undefined && (next === wanted || next.startsWith(`${wanted}\0`));
  };
}

/**
 * Two names of a patch of which one lies below the other, or undefined. A link at
 * the upper one and an entry at the lower one can't both be what a patch leaves,
 * so one that has to do with links says each in a patch of its own.
 */
export function nameBelowName(
  names: Iterable<string>,
): { readonly name: string; readonly above: string } | undefined {
  const sorted = inOrder(names);
  for (const [i, name] of sorted.entries()) {
    const above = sorted[i - 1];
    if (above !== undefined && name.startsWith(`${above}\0`)) {
      return { name: name.replaceAll("\0", "/"), above: above.replaceAll("\0", "/") };
    }
  }
  return undefined;
}

/**
 * The steps of a name a patch gives, or undefined for one that git refuses by
 * itself: an empty step, `.`, `..`, or one that is more than a single name here.
 */
function stepsOf(name: string): string[] | undefined {
  const steps = name.split("/");
  const plain = steps.every(
    (step) => step !== "" && step !== "." && step !== ".." && nodePath.basename(step) === step,
  );
  return plain ? steps : undefined;
}

/**
 * A name of printable ASCII: two of these are one on some disk only when
 * {@link foldedName} joins them. One with a `~` before a digit is left out: on a
 * disk of Windows it may be the short name of an entry spelled another way.
 */
const PRINTABLE = /^(?!.*~[0-9])[ -~]+$/;

/** The names of the patch in one directory. */
type Siblings = {
  readonly spelled: Set<string>;
  /** The {@link PRINTABLE} ones as {@link foldedName} reads them. */
  readonly folded: Set<string>;
  /** Is one of them not printable? */
  others: boolean;
};

function sameLink(a: PlannedEntry, b: PlannedEntry): boolean {
  return a.kind === "symlink" && b.kind === "symlink" && a.text === b.text;
}

/** What a look at one entry says. */
type Looked = { readonly entry: PlannedEntry; readonly id: string | undefined };

/** What stands at the end of a way below a directory, no link followed. */
type Below = {
  readonly looked?: Looked;
  /** Is there something on the way that is no directory? */
  readonly blocked: boolean;
};

export type TrialOptions = {
  readonly limits?: Partial<TrialLimits>;
  /** Judge the names as when the temporary folder is on another disk than the workspace. */
  readonly anotherDisk?: boolean;
};

function tooMuch(): NotTried {
  return new NotTried(
    "it names too many files, or too large ones, for that",
    "Apply it in smaller patches, the links in one of their own.",
  );
}

/** What git says of the trial: its run, and whether that ended in a merge with conflicts. */
export type TrialRun = { readonly run: GitRun; readonly merged: boolean };

/** The settings that name a file by a path, and which git reads from the environment. */
const SETTINGS_ENV = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const;

function twoSpellings(path: string): NotTried {
  return new NotTried(
    `'${path}' holds a name that a disk may keep as one entry with another name in it`,
    "Spell each path one way, or put the links in a patch of their own.",
  );
}

/**
 * The folder of one trial, in which `after/` stands for the repository's top
 * level.
 *
 * No two names of the patch may be one entry of the disk, since git compares
 * them as text. Two are certainly two on every disk when both are
 * {@link PRINTABLE} and differ as {@link foldedName} reads them. About any others
 * the disk is asked, by making them in `names/`. Its answer holds for the
 * workspace when both are on one disk; when they are not, such a pair is refused.
 */
export class PatchTrial {
  readonly folder: string;
  private readonly after: string;
  private readonly names: string;
  private readonly anotherDisk: boolean;
  private readonly limits: TrialLimits;
  private readonly forget: () => void;
  private entries = 0;
  private bytes = 0;
  private pathChars = 0;
  /** What was copied from the workspace, by {@link identity}. */
  private readonly copied = new Set<string>();
  /** What the copies are called, below the top. */
  private readonly made = new Set<string>();
  /** The first `.gitattributes` on the way that is a link itself. */
  private linkedAttributes: string | undefined;
  /** By directory of the patch's names, "" for the top. */
  private readonly siblings = new Map<string, Siblings>();
  /** Those of them in which only the disk can tell two names apart. */
  private readonly unsure = new Set<string>();
  /** By path: what is there. Asked only once git is done. */
  private readonly seen = new Map<string, Looked | undefined>();

  constructor(
    private readonly top: string,
    options: TrialOptions = {},
  ) {
    this.limits = { ...TRIAL_LIMITS, ...options.limits };
    const folder = mkdtempSync(nodePath.join(nodePath.resolve(tmpdir()), "crewhaus-patch-"));
    const removeNow = (): void => rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    this.forget = addHostExitHook(removeNow);
    try {
      this.folder = realpathSync(folder);
      this.after = nodePath.join(this.folder, "after");
      this.names = nodePath.join(this.folder, "names");
      mkdirSync(this.after, { mode: 0o700 });
      mkdirSync(this.names, { mode: 0o700 });
      this.anotherDisk =
        options.anotherDisk === true || statSync(this.folder).dev !== statSync(top).dev;
    } catch (err) {
      this.forget();
      removeNow();
      throw err;
    }
  }

  async remove(): Promise<void> {
    try {
      await rm(this.folder, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      this.forget();
    }
  }

  private count(bytes = 0): void {
    this.entries += 1;
    this.bytes += bytes;
    if (this.entries > this.limits.entries || this.bytes > this.limits.bytes) throw tooMuch();
  }

  /** Is `name`, in `dir`, exactly a name of the patch, or certainly none, on any disk? */
  private certain(dir: string, name: string): boolean {
    const beside = this.siblings.get(dir);
    if (beside === undefined || beside.spelled.has(name)) return true;
    return !beside.others && PRINTABLE.test(name) && !beside.folded.has(foldedName(name));
  }

  /** Note a name of the patch, and each directory in which two of them may be one entry. */
  private spell(steps: readonly string[]): void {
    let dir = "";
    for (const step of steps) {
      let beside = this.siblings.get(dir);
      if (beside === undefined) {
        beside = { spelled: new Set(), folded: new Set(), others: false };
        this.siblings.set(dir, beside);
      }
      const path = dir === "" ? step : `${dir}/${step}`;
      if (!beside.spelled.has(step)) {
        this.count();
        this.pathChars += path.length;
        if (this.pathChars > this.limits.pathChars) throw tooMuch();
        if (beside.spelled.size > 0 && !this.certain(dir, step)) {
          if (this.anotherDisk) throw twoSpellings(path);
          this.unsure.add(dir);
        }
        beside.spelled.add(step);
        if (PRINTABLE.test(step)) beside.folded.add(foldedName(step));
        else beside.others = true;
      }
      dir = path;
    }
  }

  /** Have the disk say, by making them, whether two names in an unsure directory are one entry. */
  private async askTheDisk(turns: Turns): Promise<void> {
    for (const dir of this.unsure) {
      const folder = mkdtempSync(nodePath.join(this.names, "in-"));
      for (const step of this.siblings.get(dir)?.spelled ?? []) {
        if (!(await turns.after(1))) return;
        this.count();
        try {
          mkdirSync(nodePath.join(folder, step), { mode: 0o700 });
        } catch (err) {
          throw codeOf(err) === "EEXIST" ? twoSpellings(nodePath.join(dir, step)) : err;
        }
      }
    }
  }

  /** Copy the entry at `rel`, a link as a link; true for a directory, which is made empty. */
  private bring(rel: string): boolean {
    const from = nodePath.join(this.top, rel);
    const to = nodePath.join(this.after, rel);
    const stats = statsAt(from);
    if (stats === undefined) return false;
    this.count(stats.isFile() ? stats.size : 0);
    const id = identity(stats);
    if (id !== undefined) this.copied.add(id);
    try {
      if (stats.isDirectory()) mkdirSync(to, { mode: 0o700 });
      else if (stats.isSymbolicLink()) symlinkSync(readLinkText(from), to);
      else if (stats.isFile()) {
        const read = readRegularFile(from, stats.size, { followLinks: false });
        if (read.kind !== "read") {
          throw new NotTried(
            `'${rel}' could not be read`,
            "Make that file readable, or leave it out of the patch.",
          );
        }
        // The owner's x bit is all git reads of a file's mode.
        const mode = (stats.mode & 0o100) === 0 ? 0o600 : 0o700;
        writeFileSync(to, read.bytes, { flag: "wx", mode });
      } else return false; // A pipe, a socket or a device: nothing git could change.
      this.made.add(rel);
    } catch (err) {
      if (codeOf(err) !== "EEXIST") throw err;
    }
    return stats.isDirectory();
  }

  /**
   * Fill the folder with what the patch names, and what decides how git reads
   * it: the `.gitattributes` of each directory on the way, and one empty file
   * for whatever else such a directory holds, so that git finds it empty
   * here only when it would be empty there. A `.gitattributes` that is a link
   * itself is only noted, for {@link links}. A call that is stopped meanwhile
   * copies no further: the next git run says that it was.
   */
  async copy(names: Iterable<string>, signal?: AbortSignal): Promise<void> {
    const directories = new Set<string>([""]);
    const ended = new Set<string>();
    const turns = new Turns(signal);
    const ways: string[][] = [];
    for (const name of names) {
      const steps = stepsOf(name);
      if (steps === undefined) continue;
      if (!(await turns.after(steps.length))) return;
      this.spell(steps);
      ways.push(steps);
    }
    await this.askTheDisk(turns);
    for (const steps of ways) {
      if (!(await turns.after(steps.length))) return;
      let rel = "";
      for (const step of steps) {
        rel = rel === "" ? step : `${rel}/${step}`;
        if (directories.has(rel)) continue;
        if (ended.has(rel)) break;
        if (!this.bring(rel)) {
          ended.add(rel);
          break;
        }
        directories.add(rel);
      }
    }
    for (const dir of directories) {
      if (!(await turns.after(1))) return;
      const attributes = dir === "" ? ".gitattributes" : `${dir}/.gitattributes`;
      const there = statsAt(nodePath.join(this.top, attributes));
      if (there?.isSymbolicLink() === true) this.linkedAttributes ??= attributes;
      if (there?.isFile() === true) this.bring(attributes);
      if (dir !== "") this.standIn(dir);
    }
  }

  private standIn(dir: string): void {
    const listing = opendirSync(nodePath.join(this.top, dir));
    try {
      for (let entry = listing.readSync(); entry !== null; entry = listing.readSync()) {
        if (this.made.has(`${dir}/${entry.name}`)) continue;
        if (statsAt(nodePath.join(this.after, dir, entry.name)) !== undefined) continue;
        this.count();
        const name = `.crewhaus-${randomUUID()}`;
        writeFileSync(nodePath.join(this.after, dir, name), "", { flag: "wx", mode: 0o600 });
        return;
      }
    } finally {
      listing.closeSync();
    }
  }

  /**
   * The call's own `git apply` in the folder. It writes there also when the
   * call only asks, since what git leaves is the question.
   */
  async apply(
    repo: Repo,
    call: {
      readonly patch: string;
      readonly flags: readonly string[];
      readonly names: ReadonlySet<string>;
      readonly index: boolean;
      readonly threeWay: boolean;
    },
  ): Promise<TrialRun> {
    const objects = nodePath.join(this.folder, "objects");
    mkdirSync(nodePath.join(objects, "info"), { recursive: true, mode: 0o700 });
    writeFileSync(
      nodePath.join(objects, "info", "alternates"),
      `${nodePath.join(repo.commonDir, "objects")}\n`,
    );
    const below = nodePath.relative(repo.root, realOrUndefined(repo.cwd) ?? repo.cwd);
    const cwd = nodePath.join(this.after, below);
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {
      GIT_DIR: repo.gitDir,
      GIT_COMMON_DIR: repo.commonDir,
      GIT_WORK_TREE: this.after,
      GIT_OBJECT_DIRECTORY: objects,
      ...this.settingsEnv(),
    };
    // An attributes file named by a relative path is read from the repository's top too.
    const named = await repo.run(["config", "--type=path", "--get", "core.attributesFile"], {
      readOnly: true,
    });
    // 1 says that no setting names one.
    if (named.code !== 0 && named.code !== 1) return { run: named, merged: false };
    const attributes = named.code === 0 ? named.stdout.replace(/\r?\n$/, "") : "";
    // No hook runs, and neither a recorded merge nor a shared index is written.
    const configArgs = [
      ...["-c", "core.hooksPath=/dev/null"],
      ...["-c", "rerere.enabled=false"],
      ...["-c", "core.splitIndex=false"],
      ...(attributes === "" || nodePath.isAbsolute(attributes)
        ? []
        : ["-c", `core.attributesFile=${this.top}/${attributes}`]),
    ];
    if (call.index) {
      const asked = await repo.run(["rev-parse", "--git-path", "index"], { readOnly: true });
      if (asked.code !== 0) return { run: asked, merged: false };
      const from = nodePath.resolve(repo.cwd, asked.stdout.replace(/\r?\n$/, ""));
      env["GIT_INDEX_FILE"] = nodePath.join(this.folder, "index");
      try {
        // As large as the repository, not as the patch: every git command reads it whole.
        copyFileSync(from, env["GIT_INDEX_FILE"]);
      } catch (err) {
        // A repository that has no index yet has nothing to copy.
        if (codeOf(err) !== "ENOENT") throw err;
      }
      await this.refresh(repo, call.names, { cwd: this.after, env, configArgs });
    }
    const top = { cwd: this.after, env };
    const before = call.threeWay ? await unmergedPaths(repo, top) : undefined;
    const run = await repo.run(["apply", ...call.flags, "-v", "-"], {
      cwd,
      env,
      configArgs,
      stdin: call.patch,
    });
    const merged =
      run.code !== 0 &&
      before !== undefined &&
      newlyUnmerged(before, await unmergedPaths(repo, top)).length > 0;
    return { run, merged };
  }

  /** What the environment names by a relative path, which git reads from the repository's top. */
  private settingsEnv(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of SETTINGS_ENV) {
      const value = process.env[name];
      if (value === undefined || value === "" || nodePath.isAbsolute(value)) continue;
      out[name] = `${this.top}/${value}`;
    }
    return out;
  }

  /**
   * Have the copied index know the copied files, which are new ones to it, also
   * those it is told to assume unchanged or to skip. Most of its others are not
   * here, which is no error.
   */
  private async refresh(
    repo: Repo,
    names: ReadonlySet<string>,
    opts: Pick<RunOptions, "cwd" | "env" | "configArgs">,
  ): Promise<void> {
    const listed = await repo.run(["ls-files", "-t", "-z"], {
      ...opts,
      readOnly: true,
      maxOutputChars: MAX_TRACKED_CHARS,
    });
    const skipped = listed.stdout
      .split("\0")
      .filter((record) => record.startsWith("S ") && names.has(record.slice(2)))
      .map((record) => `${record.slice(2)}\0`);
    if (skipped.length > 0) {
      const stdin = skipped.join("");
      await repo.run(["update-index", "--no-skip-worktree", "-z", "--stdin"], { ...opts, stdin });
    }
    await repo.run(["update-index", "-q", "--really-refresh"], opts);
  }

  private look(at: string, ask: (path: string) => void): Looked | undefined {
    if (!this.seen.has(at)) {
      ask(at);
      const stats = statsAt(at);
      let looked: Looked | undefined;
      if (stats !== undefined) {
        const entry: PlannedEntry = stats.isSymbolicLink()
          ? { kind: "symlink", text: readLinkText(at) }
          : { kind: stats.isDirectory() ? "directory" : "file" };
        looked = { entry, id: identity(stats) };
      }
      this.seen.set(at, looked);
    }
    return this.seen.get(at);
  }

  private below(base: string, steps: readonly string[], ask: (path: string) => void): Below {
    let at = base;
    let looked: Looked | undefined;
    for (const [i, step] of steps.entries()) {
      at = nodePath.join(at, step);
      looked = this.look(at, ask);
      if (looked === undefined) return { blocked: false };
      if (looked.entry.kind !== "directory" && i < steps.length - 1) return { blocked: true };
    }
    return looked === undefined ? { blocked: false } : { looked, blocked: false };
  }

  /**
   * What `rel`, a path below the repository's top, is once git has applied the
   * patch; undefined where the workspace says. Throws where there is no
   * answer: at a name the patch takes away, at a link it changes or a file or
   * directory it puts a link in place of (git may not be able to, and then leaves
   * the old one), or at one that may be another name of the patch. `ask` is told
   * each path the disk is asked about.
   */
  entry(rel: string, ask: (path: string) => void): PlannedEntry | undefined {
    const steps = rel.split(nodePath.sep);
    if (this.anotherDisk) {
      let dir = "";
      for (const step of steps) {
        if (!this.siblings.has(dir)) break;
        if (!this.certain(dir, step)) {
          throw new Error("a name on the way may be another one the patch names");
        }
        dir = dir === "" ? step : `${dir}/${step}`;
      }
    }
    const now = this.below(this.after, steps, ask);
    const before = this.below(this.top, steps, ask);
    if (now.looked !== undefined) {
      const was = before.looked?.entry;
      const next = now.looked.entry;
      const either = was?.kind === "symlink" || next.kind === "symlink";
      if (was !== undefined && either && !sameLink(was, next)) {
        throw new Error(
          "the patch changes a link on the way, or puts one in place of what is there",
        );
      }
      return next;
    }
    const taken =
      before.looked !== undefined &&
      (before.looked.id === undefined || this.copied.has(before.looked.id));
    if (now.blocked || before.blocked || taken) {
      throw new Error("the patch takes away a name on the way");
    }
    return undefined;
  }

  /**
   * Every link git left at a name the patch writes. One at a name it only reads
   * (`sources`: what it copies from) is left out while the workspace holds it
   * with that text. With a `.gitattributes` on the way that is a link itself, one
   * link ends the trial: git's versions differ on whether they follow that file,
   * and it can change the text of the link.
   */
  *links(
    sources: ReadonlySet<string>,
    ask: (path: string) => void,
  ): Generator<{ readonly path: string; readonly text: string }> {
    const pending = [""];
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      const listed = readdirSync(nodePath.join(this.after, dir), { withFileTypes: true });
      for (const entry of listed.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (entry.isFile()) continue;
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        const steps = path.split("/");
        const { looked } = this.below(this.after, steps, ask);
        if (looked === undefined) throw new Error("a name in the folder cannot be read");
        if (looked.entry.kind === "directory") pending.push(path);
        if (looked.entry.kind !== "symlink") continue;
        const before = this.below(this.top, steps, ask).looked?.entry;
        if (sources.has(path) && before !== undefined && sameLink(before, looked.entry)) continue;
        if (this.linkedAttributes !== undefined) {
          throw new NotTried(
            `'${this.linkedAttributes}' is a symbolic link itself, which some versions of git follow and others do not`,
            "Take that link away or make it an ordinary file first, in a patch of its own.",
          );
        }
        yield { path, text: looked.entry.text ?? "" };
      }
    }
  }
}
