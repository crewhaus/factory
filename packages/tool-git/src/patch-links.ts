/**
 * Which symbolic links a patch leaves, and where each leads.
 *
 * git says which: a patch that has to do with a link ({@link linkIn}) is tried in
 * a folder of its own first (`./patch-trial`), and each link git makes, changes or
 * moves there is judged, however the patch is written. Any other patch is git's
 * alone to answer.
 *
 * A link's text is followed the way the system follows it: one name at a time
 * from the directory that holds the link, each link on the way followed where
 * it sits, and a `..` after one going up from where that link leads. That is
 * tool-safety's walk, asked with what the trial holds as if it were in the
 * workspace, since one link of a patch may go through another. A name without an
 * answer (one the patch takes away, a link it changes, a file or directory it puts
 * a link in place of, a loop of links) is not inside.
 */
import * as nodePath from "node:path";
import { type Overlay, type PlannedEntry, physicalFromIn } from "@crewhaus/tool-safety/fs";
import type { GitRun, Repo } from "./git-run";
import {
  MAX_TRACKED_CHARS,
  NotTried,
  PatchTrial,
  type TrialOptions,
  Turns,
  linkNamed,
  nameBelowName,
  nameBeyondLink,
  onTheWayTo,
} from "./patch-trial";
import { isInside, realOrUndefined } from "./repo-bounds";

/** A symbolic link a patch leaves, and where its text leads. */
export type PatchLink = {
  /** The link's own path below the repository's top. */
  readonly path: string;
  /** Where it leads: the text joined onto its directory, then where the walk came to an end, if it did. */
  readonly places: readonly string[];
  /** Did the walk come to an end, and is every place inside the workspace? */
  readonly inside: boolean;
};

/**
 * What following one patch's links may cost, in characters of the paths asked
 * about and answered. A patch comes from the model, and nothing else runs while
 * its links are followed. Thousands of ordinary links stay below it.
 */
const MAX_WORK = 10_000_000;
/** What one question costs beside its path's length: the disk may be asked too. */
const QUESTION = 64;

class TooMuchWork extends Error {}

/** What following the links of one patch may still cost. */
class Work {
  constructor(private left: number) {}

  spend(chars: number): void {
    this.left -= chars;
    if (this.left < 0) throw new TooMuchWork("the patch's links take too long to follow");
  }

  ask(path: string): void {
    this.spend(QUESTION + path.length);
  }
}

/** What `ask` answers, or undefined when it cannot be told. Too much work is no answer: it goes on up. */
function unlessThrown<T>(ask: () => T): T | undefined {
  try {
    return ask();
  } catch (err) {
    if (err instanceof TooMuchWork) throw err;
    return undefined;
  }
}

/** Nothing planned: a walk that is given this one asks the disk alone, and each name it asks about is counted. */
class Counted extends Map<string, PlannedEntry> implements Overlay {
  constructor(protected readonly work: Work) {
    super();
  }

  protected planned(_path: string): PlannedEntry | undefined {
    return undefined;
  }

  override get(path: string): PlannedEntry | undefined {
    this.work.ask(path);
    return this.planned(path);
  }

  override has(path: string): boolean {
    return this.get(path) !== undefined;
  }
}

/** Asked with what a trial holds, by the workspace's own paths. */
class Tried extends Counted {
  /** By directory outside the root as text: its path below the root, when it is one of its own. */
  private readonly aliases = new Map<string, string | undefined>();

  constructor(
    private readonly root: string,
    private readonly top: string,
    private readonly trial: PatchTrial,
    work: Work,
  ) {
    super(work);
  }

  /** `path`, outside the root as text, spelled below it when its directory is one of the root's. */
  private belowRoot(path: string): string | undefined {
    const dir = nodePath.dirname(path);
    if (!this.aliases.has(dir)) {
      const { at, inside } = physicalFromIn(this.root, this.root, dir, {
        overlay: new Counted(this.work),
      });
      this.aliases.set(dir, inside ? at : undefined);
    }
    const at = this.aliases.get(dir);
    return at === undefined ? undefined : nodePath.join(at, nodePath.basename(path));
  }

  protected override planned(path: string): PlannedEntry | undefined {
    const under = isInside(this.root, path) ? path : this.belowRoot(path);
    if (under === undefined || under === this.top || !isInside(this.top, under)) return undefined;
    const entry = this.trial.entry(nodePath.relative(this.top, under), (at) => this.work.ask(at));
    this.work.spend(entry?.text?.length ?? 0);
    return entry;
  }
}

/** One call of `git apply`, as far as its links are concerned. */
export type PatchCall = {
  /** The patch, as git gets it. */
  readonly patch: string;
  /** Every name in it, old and new, from the repository's top: what git lists. */
  readonly names: ReadonlySet<string>;
  /** Those of them it writes or takes away, so all but the ones it only copies or moves from. */
  readonly written: ReadonlySet<string>;
  /** All of what `git apply --summary` prints of it, which only reads the patch. */
  readonly summary: string;
  /** The call's `-p`, or nothing. */
  readonly strip: readonly string[];
  readonly index: boolean;
  readonly threeWay: boolean;
  /** `git apply --check` of this patch without the two options above, its types held against the disk. */
  readonly preflight: GitRun;
  /** The same check as the repository's own settings have it. */
  readonly ownCheck: () => Promise<GitRun>;
};

/** The links a patch leaves, up to the first that is not inside; or why it is refused, in words or as git's own failed run. */
export type PatchLinks =
  | { readonly kind: "links"; readonly links: readonly PatchLink[] }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "failed"; readonly run: GitRun };

export type PatchLinksOptions = TrialOptions & {
  /** What following the links may cost; {@link MAX_WORK} when left out. */
  readonly work?: number;
};

function refused(why: string, instead: string): PatchLinks {
  return {
    kind: "refused",
    reason: `GitApplyPatch: the patch is refused: ${why}. Nothing was applied. ${instead}`,
  };
}

/**
 * What `--summary` prints of one file: a line with a mode or two, or one without
 * any. A patch without git's own headers gives no mode: what it makes is an
 * ordinary file then, and what it takes away is of the type that is there.
 */
const SUMMARY_LINE =
  /^ (?:(?:create|delete) (?:mode ([0-7]+) |(?!mode ))|mode change ([0-7]+) => ([0-7]+)(?: |$)|(?:rename|copy|rewrite) )/;
/** The bits of a mode that say what kind of entry it is, and three such kinds. */
const KIND_BITS = 0o170000;
const FILE = 0o100000;
const SUBMODULE = 0o160000;
const LINK = 0o120000;

/**
 * Why this `--summary` does not say that the patch is without a link, or
 * undefined when it does: each mode in it is a file's or a submodule's. git may
 * print a mode as the patch wrote it, so each number is read as git reads it, and
 * a line that is none of git's own (a name can hold a line break) tells nothing.
 */
function linkInSummary(summary: string): string | undefined {
  let unread = false;
  for (const line of summary.split("\n")) {
    if (line === "") continue;
    const found = SUMMARY_LINE.exec(line);
    if (found === null) unread = true;
    for (const mode of found?.slice(1) ?? []) {
      if (mode === undefined) continue;
      const kind = Number.parseInt(mode, 8) & KIND_BITS;
      if (kind === LINK) return "it makes, changes or takes away a symbolic link";
      if (kind !== FILE && kind !== SUBMODULE) unread = true;
    }
  }
  return unread
    ? "what git says it makes can't be read, so it may make a symbolic link"
    : undefined;
}

/**
 * Why a patch has to do with a symbolic link, as a clause for the caller, or
 * undefined when it has not. It has not when all four hold:
 *
 *   - git's summary of the patch names modes of files and submodules alone;
 *   - none of its names is a link in the workspace now;
 *   - each type the patch gives an entry is the one on the disk (`typed` says that
 *     one is not, and that git takes it from the patch);
 *   - where the call uses the index, neither a name nor a folder above one is a
 *     link there.
 *
 * A question without an answer counts as a yes. A folder above a name that is a
 * link in the workspace is {@link nameBeyondLink}'s, which is asked before.
 */
async function linkIn(
  repo: Repo,
  call: PatchCall,
  typed: boolean,
  turns: Turns,
): Promise<string | undefined> {
  const made = linkInSummary(call.summary);
  if (made !== undefined) return made;
  const named = await linkNamed(repo.root, call.names, turns);
  if (named !== undefined) {
    return named.known
      ? `'${named.name}' in it is a symbolic link in the workspace`
      : `what is at '${named.name}' can't be told, so it may be a symbolic link`;
  }
  if (typed) return "git takes the type of an entry in it from the patch here, not from the disk";
  if (!call.index && !call.threeWay) return undefined;
  const tracked = await repo.run(["ls-files", "-s", "-z"], {
    cwd: repo.root,
    readOnly: true,
    maxOutputChars: MAX_TRACKED_CHARS,
  });
  if (tracked.code !== 0 || tracked.truncated) {
    return "the index could not be read whole, so a name in it may be a symbolic link there";
  }
  const links = tracked.stdout.split("\0").filter((record) => record.startsWith("120000 "));
  if (links.length === 0) return undefined;
  const concerned = onTheWayTo(call.names);
  const link = links.map((record) => record.slice(record.indexOf("\t") + 1)).find(concerned);
  return link === undefined ? undefined : `'${link}' is a symbolic link in the index`;
}

/** What a byte that is not UTF-8 is read as; a name with this very character cannot be told from one. */
const NOT_UTF8 = "\ufffd";
/** No system opens a longer path, in bytes. */
const MAX_NAME_BYTES = 4096;

/**
 * The symbolic links a patch leaves, or why it is refused. In every mode a name
 * beyond a link in the workspace is refused, and so is one that is not UTF-8 or
 * longer than any path the system takes.
 *
 * A check that failed is the answer where the real run would be the same one,
 * without the index and without a three-way merge. `preflight` holds each type
 * the patch gives an entry against the disk. When it fails, the check is asked
 * once more as the repository's settings have it, and what passes then has to do
 * with a link. With the index git takes the types from there.
 *
 * A patch that has nothing to do with a link ({@link linkIn}) is not tried, nor
 * held to anything else here: git answers for it. One that has is refused when
 * one name in it lies below another, since such a patch asks for a directory
 * where it may leave a link.
 */
export async function patchLinks(
  repo: Repo,
  call: PatchCall,
  options: PatchLinksOptions = {},
): Promise<PatchLinks> {
  const { names, preflight } = call;
  for (const name of names) {
    if (Buffer.byteLength(name) > MAX_NAME_BYTES) {
      return refused(
        `a name in it is longer than the ${MAX_NAME_BYTES} bytes a path can have`,
        "Leave that file out of the patch.",
      );
    }
    if (name.includes(NOT_UTF8)) {
      return refused(
        "a name in it is not UTF-8, so what is at that path cannot be checked",
        "Leave that file out of the patch.",
      );
    }
  }
  const turns = new Turns(repo.signal);
  const beyond = await nameBeyondLink(repo.root, names, turns);
  if (beyond !== undefined) {
    return refused(
      `affected file '${beyond}' is beyond a symbolic link`,
      "Name the file by its own path. To put a directory where the link is, take the link away first, in a patch of its own.",
    );
  }
  const index = call.index || call.threeWay;
  let typed = false;
  if (preflight.code !== 0 && !index) {
    const run = await call.ownCheck();
    if (run.code !== 0) return { kind: "failed", run };
    typed = true;
  }
  const why = await linkIn(repo, call, typed, turns);
  if (why === undefined) return { kind: "links", links: [] };
  const nested = nameBelowName(names);
  if (nested !== undefined) {
    return refused(
      `${why}, and '${nested.name}' in it lies below '${nested.above}', another name in it`,
      "Put the two in patches of their own, the one that takes something away first.",
    );
  }

  const first = `${why}, so it is tried in a temporary folder first`;
  try {
    return await tried(repo, call, index, options);
  } catch (err) {
    if (err instanceof NotTried) return refused(`${first}, and ${err.message}`, err.instead);
    if (err instanceof TooMuchWork) {
      return refused(
        "following its symbolic links takes too long, so where they lead is not known",
        "Apply it in smaller patches.",
      );
    }
    const code = (err as { code?: unknown } | null)?.code;
    return refused(
      `${first}, and that failed (${typeof code === "string" ? code : "unknown error"})`,
      "Check that each file and link it names can be read, and that the temporary folder can be written.",
    );
  }
}

async function tried(
  repo: Repo,
  call: PatchCall,
  index: boolean,
  options: PatchLinksOptions,
): Promise<PatchLinks> {
  const trial = new PatchTrial(repo.root, options);
  try {
    await trial.copy(call.names, repo.signal);
    const flags = [
      ...(call.index ? ["--index"] : []),
      ...(call.threeWay ? ["--3way"] : []),
      ...call.strip,
    ];
    const { patch, names, threeWay } = call;
    const { run, merged } = await trial.apply(repo, { patch, flags, names, index, threeWay });
    // A merge that left conflicts has written its files, and its links with them.
    if (run.code !== 0 && !merged) return { kind: "failed", run };
    const sources = new Set([...names].filter((name) => !call.written.has(name)));
    const work = new Work(options.work ?? MAX_WORK);
    return { kind: "links", links: followed(trial, repo.root, sources, work) };
  } finally {
    await trial.remove();
  }
}

/** Each link of the trial with where it leads, up to the first that is not inside. */
function followed(
  trial: PatchTrial,
  top: string,
  sources: ReadonlySet<string>,
  work: Work,
): PatchLink[] {
  const root = realOrUndefined(process.cwd());
  const out: PatchLink[] = [];
  // A path below the root is walked from there.
  const known = { lexical: root ?? top, physical: root ?? top };
  const onDisk = { overlay: new Counted(work), known };
  const tried = { overlay: new Tried(known.physical, top, trial, work), known };
  for (const { path, text } of trial.links(sources, (at) => work.ask(at))) {
    // git makes real directories on the way to a link, so this is where it sits.
    const dir = nodePath.dirname(nodePath.join(top, path));
    const joined = nodePath.resolve(dir, text);
    if (root === undefined) return [{ path, places: [joined], inside: false }];
    // The checks on kept places ask the disk where this one leads, so what that takes is counted here.
    work.spend(unlessThrown(() => physicalFromIn(root, root, joined, onDisk))?.at.length ?? 0);
    work.spend(text.length);
    const walk = unlessThrown(() => physicalFromIn(root, dir, text, tried));
    work.spend(walk?.at.length ?? 0);
    const inside = isInside(root, joined) && walk?.inside === true;
    out.push({
      path,
      places: walk === undefined ? [joined] : [...new Set([joined, walk.at])],
      inside,
    });
    if (!inside) break;
  }
  return out;
}
