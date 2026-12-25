/**
 * Path containment — the gate every caller-supplied path in this package
 * passes through before any syscall touches it.
 *
 * Copied from `@crewhaus/tool-fsx` (which took it from `@crewhaus/tool-fs`)
 * so every package that touches the filesystem enforces the SAME boundary:
 * a lexical check alone is fooled by a symlink that lives inside the
 * workspace and points outside it (CWE-59), so the real path is checked too.
 * The workspace root is `process.cwd()`, matching tool-fs, so a manager
 * harness that trusts one tool's boundary gets the same boundary here.
 *
 * The archive helpers of the original are dropped — nothing in this package
 * extracts an archive.
 */
import * as path from "node:path";
import { CrewhausError } from "@crewhaus/errors";
import { resolveContained, unresolvedReason } from "@crewhaus/tool-safety/fs";

/**
 * How much of a caller-supplied path is echoed back in a message.
 *
 * The refusal goes into a model's context, so a caller cannot be allowed to
 * spend that context by passing a megabyte of path, and cannot be allowed to
 * smuggle control characters (a NUL, an ANSI escape, a newline that forges a
 * second line of output) through a string a human or a model then reads.
 */
const MAX_ECHOED_PATH_CHARS = 200;

/** A caller-supplied path, safe to put in a message: bounded and printable. */
export function renderPath(given: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: neutralising control characters is the point
  const printable = given.replace(/[\u0000-\u001f\u007f]/g, "\uFFFD");
  return printable.length > MAX_ECHOED_PATH_CHARS
    ? `${printable.slice(0, MAX_ECHOED_PATH_CHARS)}…`
    : printable;
}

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
        ? `tool "${toolName}" rejected path "${renderPath(attemptedPath)}": resolved location escapes the workspace root`
        : `tool "${toolName}" rejected path "${renderPath(attemptedPath)}": ${reason}`,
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
 * question is about the link ITSELF (`Stat` reporting a symlink target,
 * `RemovePath` deleting a link rather than its destination).
 */
export type SafePath = {
  readonly abs: string;
  readonly real: string;
  /** The path as the caller wrote it, for echoing back in results. */
  readonly given: string;
  /** Slash-separated path relative to the workspace root. */
  readonly rel: string;
};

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
  // A NUL truncates the path at the syscall boundary, so `a\0/../../etc` can
  // resolve differently in the check than in the open. Refused at the gate
  // rather than left to fail later as "unreadable".
  if (rel.includes("\u0000")) throw new ToolPermissionError(toolName, rel);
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
 * be absolute. Used to keep a discovery walk inside the root it was given.
 */
export function isInside(parent: string, candidate: string): boolean {
  const p = path.resolve(parent);
  const c = path.resolve(candidate);
  return c === p || c.startsWith(`${p}${path.sep}`);
}
