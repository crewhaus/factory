/**
 * Path containment — the gate every caller-supplied path in this package
 * passes through before any syscall touches it.
 *
 * This started as `@crewhaus/tool-fsx`'s gate and refuses everything that one
 * refuses, for the same reason: a lexical check alone is fooled by a symlink
 * that lives inside the workspace and points outside it (CWE-59), so the real
 * path is checked too. The workspace root is `process.cwd()`, matching the
 * other file tools, so a harness that trusts one tool's boundary gets the same
 * boundary here — including for the state directory itself, which a caller may
 * name.
 *
 * Two cases this package's own layout forced, and where it is stricter:
 *
 *   - a DANGLING symlink is read as the place it names, not as a free name:
 *     `open(…, "a")` follows it and creates the file it points at. One that
 *     leads outside the workspace is refused.
 *   - an INTERIOR path is re-checked against its real location
 *     (`resolveWithin`). Approving `stateDir` says nothing about `kv/cache`
 *     inside it, and a symlink there is the escape that actually works.
 */
import * as path from "node:path";
import { CrewhausError } from "@crewhaus/errors";
import { resolveContained, unresolvedReason } from "@crewhaus/tool-safety/fs";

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
 * Raised when a caller-supplied path resolves outside the workspace root, or
 * when where it leads cannot be looked up.
 */
export class ToolPermissionError extends CrewhausError {
  override readonly name = "ToolPermissionError";
  readonly toolName: string;
  readonly path: string;
  /**
   * Why, when it is not that the location escapes the workspace root: a path
   * too long, a loop of links, a directory that may not be searched. A caller
   * that rewords the refusal says this.
   */
  readonly reason: string | undefined;

  constructor(toolName: string, attemptedPath: string, reason?: string) {
    super(
      "tool",
      reason === undefined
        ? `tool "${toolName}" rejected path "${attemptedPath}": resolved location escapes the workspace root`
        : `tool "${toolName}" rejected path "${shownPath(attemptedPath)}": ${reason}`,
    );
    this.toolName = toolName;
    this.path = attemptedPath;
    this.reason = reason;
  }
}

/**
 * A validated path, in both forms the tools need.
 *
 * `real` has every in-workspace symlink already resolved and is what I/O
 * should use — operating on it closes most of the check-to-use window.
 * `abs` is the lexical resolution, which is what a tool must use when the
 * question is about the link ITSELF.
 */
export type SafePath = {
  readonly abs: string;
  readonly real: string;
  /** The path as the caller wrote it, for echoing back in results. */
  readonly given: string;
  /** Slash-separated path relative to the workspace root. */
  readonly rel: string;
};

/**
 * Check an already-lexically-contained path beneath an ALREADY-VALIDATED root,
 * and return its real location.
 *
 * This is the second half of containment, and the half a lexical check cannot
 * do: `state/kv/x` may itself be a symlink to `/etc`, in which case the
 * joined path is textually inside the root and the write still lands outside
 * it (CWE-59). Every interior path this package touches goes through here.
 *
 * With `followLeaf: false` the last name is kept and its directory checked: the
 * place of the name itself, which is what a delete or a rename acts on.
 */
export function resolveWithin(
  toolName: string,
  rootReal: string,
  abs: string,
  label: string,
  options: { readonly followLeaf?: boolean } = {},
): string {
  const at = resolveContained(workspaceRoot(), abs, { ...options, spelling: "disk" });
  if (!at.ok) throw new ToolPermissionError(toolName, label, unresolvedReason(at));
  if (!isInside(rootReal, at.real)) throw new ToolPermissionError(toolName, label);
  return at.real;
}

/** The workspace root, resolved. Every path is contained within it. */
export function workspaceRoot(): string {
  return path.resolve(process.cwd());
}

/**
 * Resolve `rel` inside the workspace, or throw `ToolPermissionError`.
 *
 * The leaf is allowed not to exist — every tool here that creates something
 * needs to validate a destination before it is made. Where the path lands is
 * tool-safety's `resolveContained`, the one walk the tool packages share: one
 * name at a time from the workspace root, the way the system does it, each
 * link followed where it sits (one that leads to nothing yet included: an
 * `open(…, "w")` through it creates what it names), and a `..` after a link
 * going up from where the link leads. A place that cannot be looked up is
 * refused, and the error's `reason` says why.
 *
 * `real` spells what is there as the disk does and a name that is not there yet
 * as it was written. A file can have a second name, so two places are compared
 * with tool-safety's `samePlace`, not as text.
 */
export function resolveSafe(toolName: string, rel: string, root = workspaceRoot()): SafePath {
  const rootResolved = path.resolve(root);
  const abs = path.resolve(rootResolved, rel);
  // 1) Lexical containment — rejects `..` and absolute escapes. The trailing
  //    separator avoids the `/root` vs `/root-sibling` prefix pitfall.
  if (abs !== rootResolved && !abs.startsWith(`${rootResolved}${path.sep}`)) {
    throw new ToolPermissionError(toolName, rel);
  }
  // Longer than any path can be: refused before the walk below reads it.
  if (abs.length > MAX_PATH_CHARS) throw new ToolPermissionError(toolName, rel, tooLong(abs));
  // 2) Symlink-aware containment. The real path must land inside the real
  //    root, so an in-workspace symlink pointing at /etc is refused here.
  const resolved = resolveContained(rootResolved, abs, { spelling: "disk" });
  if (!resolved.ok) throw new ToolPermissionError(toolName, rel, unresolvedReason(resolved));
  return {
    abs,
    real: resolved.real,
    given: rel,
    rel: toPosix(path.relative(rootResolved, abs)),
  };
}

/** A path relative to the workspace root, with `/` separators on every OS. */
export function toPosix(p: string): string {
  return path.sep === "/" ? p : p.split(path.sep).join("/");
}

/**
 * True when `candidate` is `parent` or lives underneath it. Both must already
 * be absolute. Used to keep an imported state entry inside the state root.
 */
export function isInside(parent: string, candidate: string): boolean {
  const p = path.resolve(parent);
  const c = path.resolve(candidate);
  return c === p || c.startsWith(`${p}${path.sep}`);
}

/**
 * Reject an imported entry name that would escape its destination: an
 * absolute path, a Windows drive prefix, a NUL, or any `..`, `.` or empty
 * segment. Backslashes are normalised first, so a Windows-flavoured escape is
 * caught on a POSIX machine too. Checked on the NAME, before anything is
 * written, because afterwards the damage is done.
 */
export function entryNameEscapes(name: string): boolean {
  const normalized = name.replace(/\\/g, "/");
  if (normalized.length === 0) return true;
  if (normalized.startsWith("/")) return true;
  if (/^[A-Za-z]:/.test(normalized)) return true;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a NUL truncates a path at the syscall boundary, so it may never reach one.
  if (/[\u0000]/.test(normalized)) return true;
  return normalized
    .split("/")
    .some((segment) => segment === ".." || segment === "." || segment === "");
}
