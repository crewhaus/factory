import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { resolveContained, unresolvedReason } from "@crewhaus/tool-safety/fs";

/**
 * Workspace containment for every path a caller supplies — the working
 * directory a command runs in, and the file a wait watches.
 *
 * Resolved lexically first (cheap, catches `..` and absolute escapes), then
 * where the path lands, so an in-workspace symlink pointing outside is caught
 * too (CWE-59). That is tool-safety's `resolveContained`, the one walk the
 * tool packages share. A tool that can be pointed at `/etc` is a defect, so
 * this fails closed: anything it cannot prove is inside the root is refused.
 *
 * It returns a result rather than throwing, because the tools report a
 * caller's mistake as a readable string instead of an exception.
 */
export type SafePath =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly message: string };

/**
 * The longest path this resolves, in UTF-16 code units; a longer one is
 * refused before it is walked. Nothing that long can be opened or created:
 * PATH_MAX is 1,024 bytes on macOS and 4,096 on Linux, Windows stops at
 * 32,767 UTF-16 units, and a path's UTF-8 form is never shorter than its
 * UTF-16 one. The limit is twice that because the part of a path that exists
 * is itself under PATH_MAX, so the part that does not is over PATH_MAX on its
 * own: no spelling of the place reaches it, not even one through a symlink
 * that shortens the part that exists.
 */
export const MAX_PATH_CHARS =
  2 * (process.platform === "darwin" ? 1_024 : process.platform === "win32" ? 32_767 : 4_096);

/** A path as a refusal quotes it: whole, unless it is past {@link MAX_PATH_CHARS}. */
function shownPath(given: string): string {
  return given.length > MAX_PATH_CHARS ? `${given.slice(0, 64)}…` : given;
}

/** Why a path past {@link MAX_PATH_CHARS} is refused: its length and the limit. */
function tooLong(abs: string): string {
  return `it is ${abs.length} characters once resolved, over the ${MAX_PATH_CHARS}-character limit: no path that long can be opened or created`;
}

/**
 * Is `candidate` the root itself, or something beneath it? Both arguments
 * must already be REAL paths — this is a string containment test, and it is
 * only sound once the symlinks are out of the way.
 */
export function isInsideRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * Re-check, at the moment of use, that a path resolved earlier still lives
 * inside the root.
 *
 * `resolveSafe` can only resolve the symlinks that exist when it is called.
 * A path that does not exist at all is admitted on the strength of its
 * parent, and a link planted or swapped AFTER that call was never seen. A
 * tool that polls a path for seconds or minutes — `WaitForFile` does exactly
 * that — would happily report on the target once somebody creates it outside
 * the root, so every poll asks again.
 *
 * (An outward DANGLING link is refused up front, because `resolveSafe`
 * follows it. This is the guard for everything that only becomes a symlink
 * later.)
 *
 * Returns `"absent"` when nothing is there yet (which is not an escape — it
 * is the condition `WaitForFile` may be waiting for), `"inside"` when the
 * real path is contained, and `"escaped"` when it is not.
 */
export function recheckContainment(
  target: string,
  root: string = process.cwd(),
): "inside" | "absent" | "escaped" {
  let rootReal: string;
  try {
    rootReal = realpathSync(path.resolve(root));
  } catch {
    return "escaped";
  }
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    // Nothing (or a dangling link) is there: there is no target to escape
    // to yet, and the caller reads this as "absent".
    return "absent";
  }
  return isInsideRoot(real, rootReal) ? "inside" : "escaped";
}

export function resolveSafe(toolName: string, rel: string, root: string = process.cwd()): SafePath {
  const refusal = (why: string): SafePath => ({
    ok: false,
    message: `[${toolName} error] refused path "${rel}": ${why}. Paths must stay inside the workspace root.`,
  });
  const rootResolved = path.resolve(root);
  const abs = path.resolve(rootResolved, rel);
  if (!isInsideRoot(abs, rootResolved)) {
    return refusal("it resolves outside the workspace root");
  }
  // Longer than any path can be: refused before the walk below reads it.
  if (abs.length > MAX_PATH_CHARS) {
    return {
      ok: false,
      message: `[${toolName} error] refused path "${shownPath(rel)}": ${tooLong(abs)}.`,
    };
  }
  // The leaf may not exist yet (a wait can watch for a file's creation), and a
  // link whose target is missing is followed as whatever opens the path later
  // follows it.
  const landed = resolveContained(rootResolved, abs, { spelling: "disk" });
  if (landed.ok) return { ok: true, path: landed.real };
  return refusal(unresolvedReason(landed) ?? "a symlink on it leads outside the workspace root");
}

/**
 * Containment for a directory that must already exist (a command's cwd).
 *
 * `existsSync` is the right probe HERE, unlike in the walk: a cwd has
 * to be a directory the OS can actually chdir into, so a name that leads
 * nowhere is useless and following the link is exactly what is wanted.
 */
export function resolveSafeDir(toolName: string, rel: string, root?: string): SafePath {
  const resolved = resolveSafe(toolName, rel, root);
  if (!resolved.ok) return resolved;
  if (!existsSync(resolved.path)) {
    return { ok: false, message: `[${toolName} error] directory "${rel}" does not exist.` };
  }
  return resolved;
}
