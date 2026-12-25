import { type Dirent, type Stats, lstatSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { type SafeFsFailure, escapes, fail, fromErrno, quote, requireLimit } from "./failure";
import {
  type Overlay,
  type Placed,
  type PlannedEntry,
  isWithin,
  lstatEntry,
  notPlaced,
  physicalFrom,
  physicalFromIn,
  physicalIn,
  prepareRoot,
  readLinkText,
  resolveIn,
  toPosix,
} from "./resolve";
import { lexicalIn } from "./write";

/**
 * Before a rename moves a tree: would every symlink in it still lead inside
 * the destination root from where the rename puts it?
 *
 * A rename moves links to a new depth, and a relative link means something
 * else there: `a/b/up -> ../..` inside the workspace leads outside it once
 * `a/b` is moved one level up (security-11#2). Running `copyTreeSafe` with
 * `dryRun` answers that, but it plans every entry and applies a copy's
 * budgets: on a 60 600-entry tree it refused MovePath's default of 50 000
 * entries after 915 ms, and with the cap raised it walked for 2.5 s, where
 * the rename itself took 0.6 ms. A move has no content to budget.
 *
 * So this walks with the directory listing's own file types, descends into
 * directories only to reach links, and reads nothing but link text. Each
 * link is resolved from its new place the way the kernel will: through the
 * moved tree as it will stand (the source seen at the destination), `..`
 * after each hop.
 *
 * Where the destination already exists and the rename replaces it, what is
 * there now is consulted for paths the moved tree does not have; that can
 * only refuse more.
 */

export type RelocateOptions = {
  /** Most links checked; more refuses the move as `too-large`. Default 100 000. */
  readonly maxLinks?: number;
  /**
   * A link that leads outside the destination root from where the rename
   * puts it: `refuse` (the default), or `keep-unchanged` to accept it when
   * it leads to exactly where it leads from where it is now (an absolute
   * link to an interpreter, say), so the move reaches nothing it did not.
   * `keep-unchanged` applies only when both roots are one; such links are
   * listed in `outsideLinks`.
   */
  readonly outsideLinks?: "refuse" | "keep-unchanged";
  /** Most entries listed, of every kind; more refuses as `too-large`. Default 1 000 000. */
  readonly maxVisited?: number;
};

export type RelocateResult =
  | {
      readonly ok: true;
      /** Links checked. */
      readonly links: number;
      /** Entries listed. */
      readonly visited: number;
      /**
       * Destination paths of links that will lead outside the destination
       * root exactly where they lead now (`keep-unchanged` only).
       */
      readonly outsideLinks: readonly string[];
    }
  | SafeFsFailure;

export const RELOCATE_DEFAULTS = { maxLinks: 100_000, maxVisited: 1_000_000 } as const;

/**
 * The moved tree, seen at its destination: what is at `dstTop/rel` after
 * the rename is what is at `srcTop/rel` now. Looked up lazily, one `lstat`
 * per path the resolution asks about.
 */
function movedTree(srcTop: string, dstTop: string): Overlay {
  const memo = new Map<string, PlannedEntry | undefined>();
  const get = (p: string): PlannedEntry | undefined => {
    if (!isWithin(dstTop, p)) return undefined;
    if (memo.has(p)) return memo.get(p);
    const from = path.join(srcTop, path.relative(dstTop, p));
    let entry: PlannedEntry | undefined;
    try {
      const st = lstatEntry(from);
      entry = st.isSymbolicLink()
        ? { kind: "symlink", text: readLinkText(from) }
        : st.isDirectory()
          ? { kind: "directory" }
          : { kind: "file" };
    } catch (err) {
      // What cannot be looked at is not "nothing there": the walk stops on it.
      const code = (err as { code?: unknown }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      entry = undefined;
    }
    memo.set(p, entry);
    return entry;
  };
  // `walk` in resolve.ts asks only `get` and `has`.
  return { get, has: (p: string) => get(p) !== undefined } as unknown as Overlay;
}

/** Whether the link at `real`, with text `text`, leads to `target` from where it is now. */
function landsNowAt(real: string, text: string, target: string): boolean {
  try {
    return physicalFrom(path.dirname(real), text) === target;
  } catch {
    return false;
  }
}

/**
 * Check that moving `src` (inside `srcRoot`) to `dst` (inside `dstRoot`)
 * leaves every symlink under it leading inside `dstRoot`. `src` itself may
 * be a link, and is judged at `dst`. Writes nothing.
 */
export function checkRelocatedLinks(
  srcRoot: string,
  src: string,
  dstRoot: string,
  dst: string,
  options: RelocateOptions = {},
): RelocateResult {
  requireLimit("maxLinks", options.maxLinks, false);
  requireLimit("maxVisited", options.maxVisited, false);
  const maxLinks = options.maxLinks ?? RELOCATE_DEFAULTS.maxLinks;
  const maxVisited = options.maxVisited ?? RELOCATE_DEFAULTS.maxVisited;

  const sRoot = prepareRoot(srcRoot, src);
  if ("ok" in sRoot) return sRoot;
  const sLex = lexicalIn(sRoot, src);
  if ("ok" in sLex) return sLex;
  if (sLex.abs === sLex.base) {
    return fail(
      "invalid-path",
      src,
      `${quote(src)} names the workspace root, which cannot be moved`,
    );
  }
  const srcAt = resolveIn(sRoot, src, { followLeaf: false });
  if (!srcAt.ok) return srcAt;
  const srcTop = srcAt.real;
  let top: Stats;
  try {
    top = lstatEntry(srcTop);
  } catch (err) {
    return fromErrno(src, err, "moved");
  }

  const dRoot = prepareRoot(dstRoot, dst);
  if ("ok" in dRoot) return dRoot;
  const dLex = lexicalIn(dRoot, dst);
  if ("ok" in dLex) return dLex;
  if (dLex.abs === dLex.base) {
    return fail(
      "invalid-path",
      dst,
      `${quote(dst)} names the workspace root; move to a path below it`,
    );
  }
  let dstAt: Placed;
  try {
    dstAt = physicalIn(dRoot.physical, path.dirname(dLex.abs), { known: dLex.known });
  } catch (err) {
    return notPlaced(dRoot, dst, err, "its directory");
  }
  if (!dstAt.inside) return escapes(dst, "its directory");
  const dstTop = path.join(dstAt.at, path.basename(dLex.abs));
  if (isWithin(srcTop, dstTop)) {
    return fail(
      "overlaps-source",
      dst,
      `${quote(dst)} is inside ${quote(src)}; a tree cannot be moved into itself`,
    );
  }

  const overlay = movedTree(srcTop, dstTop);
  const srcRel = toPosix(path.relative(sLex.base, sLex.abs));
  const dstRel = toPosix(path.relative(dLex.base, dLex.abs));
  const join = (a: string, b: string): string => (b === "" ? a : a === "" ? b : `${a}/${b}`);
  let links = 0;
  let visited = 0;
  const keepUnchanged =
    options.outsideLinks === "keep-unchanged" && sRoot.physical === dRoot.physical;
  const outsideLinks: string[] = [];

  const judge = (rel: string, srcReal: string): SafeFsFailure | undefined => {
    links += 1;
    if (links > maxLinks) {
      return fail(
        "too-large",
        src,
        `${quote(src)} holds more than ${maxLinks} links; they were not all checked`,
      );
    }
    let text: string;
    try {
      text = readLinkText(srcReal);
    } catch (err) {
      return fromErrno(join(srcRel, rel), err, "read");
    }
    const placed = rel === "" ? dstTop : path.join(dstTop, rel);
    let to: Placed;
    try {
      to = physicalFromIn(dRoot.physical, path.dirname(placed), text, { overlay });
    } catch (err) {
      return notPlaced(dRoot, join(srcRel, rel), err);
    }
    if (to.inside) return undefined;
    if (keepUnchanged && landsNowAt(srcReal, text, to.at)) {
      outsideLinks.push(join(dstRel, rel));
      return undefined;
    }
    const at = join(srcRel, rel);
    return fail(
      "escapes-root",
      at,
      `${quote(at)} is a symbolic link that would lead outside the workspace once moved to ${quote(join(dstRel, rel))}`,
    );
  };

  if (top.isSymbolicLink()) {
    const refused = judge("", srcTop);
    return refused ?? { ok: true, links, visited, outsideLinks };
  }
  if (!top.isDirectory()) return { ok: true, links, visited, outsideLinks };

  const stack: Array<{ real: string; rel: string; stats: Stats }> = [
    { real: srcTop, rel: "", stats: top },
  ];
  while (stack.length > 0) {
    const dir = stack.pop() as { real: string; rel: string; stats: Stats };
    let entries: Dirent[];
    try {
      entries = readdirSync(dir.real, { withFileTypes: true });
      // The directory listed must be the one checked, not a link swapped in.
      const after = lstatSync(dir.real);
      if (!after.isDirectory() || after.dev !== dir.stats.dev || after.ino !== dir.stats.ino) {
        const at = join(srcRel, dir.rel);
        return fail("changed", at, `${quote(at)} changed while it was being checked`);
      }
    } catch (err) {
      return fromErrno(join(srcRel, dir.rel), err, "listed");
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxVisited) {
        return fail(
          "too-large",
          src,
          `${quote(src)} has more than ${maxVisited} entries; its links were not all checked`,
        );
      }
      const rel = join(dir.rel, entry.name);
      const real = path.join(dir.real, entry.name);
      if (entry.isSymbolicLink()) {
        const refused = judge(rel, real);
        if (refused !== undefined) return refused;
      } else if (entry.isDirectory()) {
        let stats: Stats;
        try {
          stats = lstatSync(real);
        } catch (err) {
          return fromErrno(join(srcRel, rel), err, "listed");
        }
        if (stats.isDirectory()) stack.push({ real, rel, stats });
        else if (stats.isSymbolicLink()) {
          // Swapped for a link since the listing: judged as one.
          const refused = judge(rel, real);
          if (refused !== undefined) return refused;
        }
      }
    }
  }
  return { ok: true, links, visited, outsideLinks };
}
