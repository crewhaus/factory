/**
 * Where the symbolic links read from a patch lead.
 *
 * A link's text is followed the way the system follows it: one name at a time
 * from the directory that holds the link, each link on the way followed where
 * it sits, and a `..` after one going up from where that link leads. That is
 * tool-safety's walk, asked with the links and directories the patch adds as if
 * they were there, since one link of a patch may go through another.
 *
 * Whether two spellings are one name is the disk's to say, and disks differ. So
 * where the patch adds an entry, a name is that entry when it is spelled exactly
 * so, and another one only when that is certain. Every other name has no answer
 * ({@link PlannedEntries}), and a link without an answer is not inside.
 */
import * as nodePath from "node:path";
import {
  type Overlay,
  type PlannedEntry,
  foldedName,
  lstatEntry,
  physicalFromIn,
} from "@crewhaus/tool-safety/fs";
import { type PatchSymlink, symlinksCreatedByPatch } from "./git-run";
import { isInside, realOrUndefined } from "./repo-bounds";

/** A symbolic link read from a patch, and where its text leads. */
export type PatchLink = {
  /** The link's own path, as the patch names it. */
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
/** What comparing two names the disk was already asked about costs. */
const COMPARISON = 8;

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

/**
 * A name of printable ASCII: two of these are one on some disk only when
 * {@link foldedName} joins them. One with a `~` before a digit is left out: on a
 * disk of Windows it may be the short name of an entry spelled another way.
 */
const PRINTABLE = /^(?!.*~[0-9])[ -~]+$/;

/** The paths planned in one directory: all, the printable ones by folded name, and the others. */
type Siblings = {
  readonly all: string[];
  readonly printable: Map<string, string[]>;
  readonly others: string[];
};

/**
 * What a patch puts where, by its exact path. It is asked about the names a
 * link goes through, and throws where there is no answer:
 *
 *   - The name, or that of a directory above it, may be another name the patch
 *     adds in the same directory. Two names are certainly two only when the disk
 *     holds both as two entries, or when both are {@link PRINTABLE} and differ
 *     as {@link foldedName} reads them.
 *   - The patch adds a link where something is already, or two things at one path.
 */
class PlannedEntries extends Counted {
  /** By path; null where the patch puts more than one thing. */
  private readonly adds = new Map<string, PlannedEntry | null>();
  private readonly siblings = new Map<string, Siblings>();
  /** Paths whose names, each up to the root, are certainly no other planned one. */
  private readonly settled = new Set<string>();
  /** By path: the entry on the disk now, "" when it cannot be told from others. */
  private readonly present = new Map<string, string | undefined>();
  /** By directory outside the root as text: its path below the root, when it is one of its own. */
  private readonly aliases = new Map<string, string | undefined>();

  constructor(
    private readonly root: string,
    work: Work,
  ) {
    super(work);
  }

  /** Plan an entry; the same one twice is one. */
  plan(path: string, entry: PlannedEntry): void {
    this.work.ask(path);
    const before = this.adds.get(path);
    if (before !== undefined) {
      if (before?.kind !== entry.kind || before.text !== entry.text) this.adds.set(path, null);
      return;
    }
    this.adds.set(path, entry);
    const dir = nodePath.dirname(path);
    let beside = this.siblings.get(dir);
    if (beside === undefined) {
      beside = { all: [], printable: new Map(), others: [] };
      this.siblings.set(dir, beside);
    }
    beside.all.push(path);
    const name = nodePath.basename(path);
    if (!PRINTABLE.test(name)) {
      beside.others.push(path);
      return;
    }
    const folded = foldedName(name);
    const same = beside.printable.get(folded);
    if (same === undefined) beside.printable.set(folded, [path]);
    else same.push(path);
  }

  /** Is this very path planned as a directory? */
  isDirectory(path: string): boolean {
    this.work.ask(path);
    return this.adds.get(path)?.kind === "directory";
  }

  /** The entry the disk holds at `path` now, a link there not followed; undefined when nothing is there. */
  private entryAt(path: string): string | undefined {
    if (!this.present.has(path)) {
      this.work.ask(path);
      let id: string | undefined;
      try {
        const { dev, ino } = lstatEntry(path);
        id = ino === 0 ? "" : `${dev}:${ino}`;
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      }
      this.present.set(path, id);
    }
    return this.present.get(path);
  }

  /** Throw when `path` may be another entry the patch adds in its directory. */
  private tellApart(path: string): void {
    const beside = this.siblings.get(nodePath.dirname(path));
    if (beside === undefined) return;
    const name = nodePath.basename(path);
    const rivals = PRINTABLE.test(name)
      ? [beside.printable.get(foldedName(name)) ?? [], beside.others]
      : [beside.all];
    for (const others of rivals) {
      for (const other of others) {
        if (other === path) continue;
        this.work.spend(COMPARISON);
        const [mine, its] = [this.entryAt(path), this.entryAt(other)];
        if (!mine || !its || mine === its) {
          throw new Error("a name on the way may be another one the patch adds");
        }
      }
    }
  }

  private settle(path: string): void {
    const climbed: string[] = [];
    for (let at = path; at !== this.root && !this.settled.has(at); at = nodePath.dirname(at)) {
      this.work.ask(at);
      this.tellApart(at);
      climbed.push(at);
    }
    for (const at of climbed) this.settled.add(at);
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
    if (under === undefined) return undefined;
    this.settle(under);
    const entry = this.adds.get(under);
    if (entry === null) throw new Error("the patch puts two things at one path");
    if (entry?.kind === "symlink" && this.entryAt(under) !== undefined) {
      // git makes no new link where an entry is, so which one is opened is not known.
      throw new Error("something is already where the patch adds a link");
    }
    this.work.spend(entry?.text?.length ?? 0);
    return entry;
  }
}

/**
 * The symbolic links read from a patch, each with where it leads once git has
 * applied the patch; undefined when following them takes more than `maxWork`.
 * `top` is the repository's top level: git reads the names under a `diff --git`
 * header from there, whatever directory it runs in.
 */
export function patchLinks(
  patchText: string,
  top: string,
  strip: number,
  maxWork = MAX_WORK,
): PatchLink[] | undefined {
  const links = symlinksCreatedByPatch(patchText, strip).filter(({ target }) => target !== "");
  if (links.length === 0) return [];
  try {
    return followed(links, top, new Work(maxWork));
  } catch (err) {
    if (err instanceof TooMuchWork) return undefined;
    throw err;
  }
}

function followed(links: readonly PatchSymlink[], top: string, work: Work): PatchLink[] {
  const root = realOrUndefined(process.cwd());
  if (root === undefined) {
    return links.map(({ path, target }) => {
      const joined = nodePath.resolve(top, nodePath.dirname(path), target);
      return { path, places: [joined], inside: false };
    });
  }
  // A path below the root is walked from there.
  const known = { lexical: root, physical: root };
  const onDisk = { overlay: new Counted(work), known };

  /** By directory: where it is, links followed. */
  const looked = new Map<string, string | undefined>();
  const placed = links.map(({ path, target }) => {
    const named = nodePath.resolve(top, path);
    const holder = nodePath.dirname(named);
    if (!looked.has(holder)) {
      looked.set(
        holder,
        unlessThrown(() => physicalFromIn(root, root, holder, onDisk).at),
      );
    }
    return { path, target, name: nodePath.basename(named), holder, dir: looked.get(holder) };
  });

  const overlay = new PlannedEntries(root, work);
  for (const { dir, name, target } of placed) {
    if (dir === undefined) continue;
    // git makes the directories on the way to a link, and refuses a name
    // beyond another link, so each of them is a real directory.
    for (
      let at = dir;
      at !== root && isInside(root, at) && !overlay.isDirectory(at);
      at = nodePath.dirname(at)
    ) {
      overlay.plan(at, { kind: "directory" });
    }
    overlay.plan(nodePath.join(dir, name), { kind: "symlink", text: target });
  }

  return placed.map(({ path, target, holder, dir }) => {
    const joined = nodePath.resolve(dir ?? holder, target);
    // The checks on kept places ask the disk where this one leads, so what that takes is counted here.
    work.spend(unlessThrown(() => physicalFromIn(root, root, joined, onDisk))?.at.length ?? 0);
    work.spend(target.length);
    const walk =
      dir === undefined
        ? undefined
        : unlessThrown(() => {
            overlay.get(dir); // Throws when the link's own directory has no answer.
            return physicalFromIn(root, dir, target, { overlay, known });
          });
    work.spend(walk?.at.length ?? 0);
    return {
      path,
      places: walk === undefined ? [joined] : [...new Set([joined, walk.at])],
      inside: isInside(root, joined) && walk?.inside === true,
    };
  });
}
