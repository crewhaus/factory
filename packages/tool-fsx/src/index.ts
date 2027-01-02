/**
 * @crewhaus/tool-fsx — the filesystem work that is not read, write or edit.
 *
 * `@crewhaus/tool-fs` covers a file's contents. This package covers
 * everything around them: what a path IS (`Stat`, `FileHash`), what a tree
 * contains (`Tree`, `FindFiles`, `DiskUsage`), moving bytes about
 * (`CopyPath`, `MovePath`, `RemovePath`, `SplitFile`, `ConcatFiles`),
 * archives, and two file formats a harness edits constantly and a model
 * should not have to hand-parse (markdown front matter, Jupyter notebooks).
 *
 * Three properties hold across the package:
 *
 *   1. CONTAINMENT. Every caller-supplied path goes through `resolveSafe`,
 *      which refuses anything resolving outside `process.cwd()`, including
 *      via a symlink inside the workspace. Archive extraction additionally
 *      refuses members whose names would escape the destination.
 *   2. DETERMINISM. The same call against the same tree returns the same
 *      bytes: listings are sorted with plain string comparison, time bounds
 *      come from the caller rather than the clock, and nothing samples a
 *      random source except the temp suffix of an atomic write.
 *   3. SAFETY FLAGS THAT MEAN SOMETHING. Reads are `readOnly` +
 *      `concurrencySafe`; anything that writes is `destructive` and not
 *      concurrency-safe; the two tools that spawn `tar`/`zip` declare
 *      `scope: "external"` and `ioCapability: "process"`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "node:fs";
import * as path from "node:path";
import { buildTool } from "@crewhaus/tool-builder";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import {
  type CopyResult,
  type KeptPlaces,
  type ProtectedRoots,
  RELOCATE_DEFAULTS,
  type SafeFsFailure,
  beginAtomicWrite,
  checkRelocatedLinks,
  copyTreeSafe,
  ensureDirContained,
  gitDirectoryWriteRefusal,
  keptPlaces,
  landsInGitDirectory,
  namesGitDirectory,
  protectedRootsOf,
  protectedWriteRefusal,
  resolveContained,
  samePlace,
  unplacedRefusal,
  unresolvedReason,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import { openRegularFile } from "@crewhaus/tool-safety/streams";
import { z } from "zod";
import {
  type ArchiveEntry,
  type ArchiveFormat,
  ArchiveFormatError,
  detectArchiveFormat,
  readArchiveEntries,
} from "./lib/archive-format";
import { type UnsafeLink, memberComponents, unsafeArchiveLinks } from "./lib/archive-links";
import {
  type TreeNode,
  formatBytes,
  formatModeOctal,
  formatModeSymbolic,
  isoFromMs,
  parseInstant,
  renderTree,
} from "./lib/format";
import {
  FRONTMATTER_KEY,
  type FrontmatterData,
  FrontmatterError,
  type FrontmatterValue,
  parseFrontmatter,
  renderDocument,
  serializeFrontmatter,
  splitFrontmatter,
} from "./lib/frontmatter";
import { compileGlob } from "./lib/glob";
import {
  NotebookError,
  applyNotebookEdit,
  cellSource,
  parseNotebook,
  serializeNotebook,
  summarizeOutputs,
} from "./lib/notebook";
import {
  type SafePath,
  ToolPermissionError,
  archiveEntryEscapes,
  entryOf,
  isInside,
  resolveSafe,
  workspaceRoot,
} from "./paths";
import {
  DEFAULT_PROCESS_TIMEOUT_MS,
  MAX_PROCESS_TIMEOUT_MS,
  describeFailure,
  runProcess,
} from "./proc";
import { scanStagedTree, watchTreeSize } from "./staging";
import { type WalkNode, type WalkOptions, compareStrings, rollUpSizes, walkTree } from "./walk";

/** Compact JSON — the reader is a model, and every byte is context. */
const json = (value: unknown): string => JSON.stringify(value);

/** Whole-file reads (notebooks, front matter) refuse anything larger. */
const MAX_WHOLE_FILE_BYTES = 32 * 1024 * 1024;
/** An archive is parsed in memory, and a gzip member is expanded there too. */
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
/** Chunk size for every streaming read; bounded memory regardless of file size. */
const CHUNK_BYTES = 256 * 1024;

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

/**
 * Open a validated regular file for reading, never following a link at the
 * leaf. `resolveSafe` already proved the path is inside the workspace, but
 * the leaf could be swapped afterwards (CWE-367), so the open itself refuses
 * a link (`O_NOFOLLOW`). It also refuses a FIFO, socket or device BEFORE
 * opening it, and opens with `O_NONBLOCK`: a plain open of a FIFO blocks the
 * event loop until a writer appears, and no timeout or abort signal reaches
 * a blocked open (C074). tool-safety's openRegularFile makes both checks and
 * compares the descriptor with what was checked. The caller closes the fd.
 */
function openNoFollow(toolName: string, target: { real: string; rel: string }): number {
  const opened = openRegularFile(target.real, { followSymlinks: false });
  if (opened.ok) return opened.fd;
  const shown = target.rel === "" ? "." : target.rel;
  switch (opened.code) {
    case "symlink-refused":
      throw new ToolPermissionError(toolName, shown);
    case "not-regular-file":
      throw new Error(
        `${shown} is a ${opened.kind ?? "special file"}, not a regular file; it was not opened`,
      );
    case "changed-while-opening":
      throw new Error(`${shown} was replaced while it was being opened; it was not read`);
    case "not-found":
      throw new Error(`no such file: ${shown}`);
    case "permission-denied":
      throw new Error(`${shown} cannot be read: permission denied`);
    default:
      throw new Error(`${shown} could not be read`);
  }
}

/** Feed a file to `onChunk` in fixed-size pieces, never holding it all at once. */
function streamFile(fd: number, onChunk: (chunk: Buffer, length: number) => void): number {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = 0;
  for (;;) {
    const read = readSync(fd, buffer, 0, CHUNK_BYTES, position);
    if (read <= 0) break;
    onChunk(buffer, read);
    position += read;
  }
  return position;
}

/** Hash a file without loading it: fixed-size chunks into the digest. */
function hashFile(
  toolName: string,
  target: SafePath,
  algorithm: string,
): { hex: string; bytes: number } {
  const hasher = createHash(algorithm);
  const fd = openNoFollow(toolName, target);
  try {
    const bytes = streamFile(fd, (chunk, length) => {
      hasher.update(chunk.subarray(0, length));
    });
    return { hex: hasher.digest("hex"), bytes };
  } finally {
    closeSync(fd);
  }
}

/** Read a whole file, refusing anything over `limit`. */
function readWholeFile(toolName: string, target: SafePath, limit: number): Buffer {
  const fd = openNoFollow(toolName, target);
  try {
    const { size } = fstatSync(fd);
    if (size > limit) {
      throw new Error(
        `"${target.rel}" is ${formatBytes(size)}, over this tool's ${formatBytes(limit)} limit`,
      );
    }
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return offset === size ? buffer : buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/**
 * Replace (or create) a workspace file's contents through tool-safety's
 * writeFileSafe: a temp created with O_EXCL|O_NOFOLLOW under a random name
 * beside it, 0600 until complete, then renamed into place. An existing
 * file keeps its permission bits. The copy that lived here always left the
 * file at 0600, so FrontmatterWrite and NotebookEdit made a 0644 document
 * private and a 0755 file lose its execute bit (C213). Missing parents are
 * created one at a time, never through a link. Returns the refusal reason,
 * or undefined when the bytes are in place.
 */
function writeAtomic(
  target: SafePath,
  contents: string,
  options: { createParents: boolean },
): string | undefined {
  const written = writeFileSafe(workspaceRoot(), relArg(target), contents, {
    overwrite: true,
    createParents: options.createParents,
  });
  return written.ok ? undefined : written.reason;
}

type Existing = { kind: "file" | "dir" | "symlink" | "other"; size: number; mtimeMs: number };

/**
 * Would copying the tree at `source` onto `destination` write into a
 * runtime-state root (`protectedRootsOf`)? Into one that holds the
 * destination, always; into one beneath it, only where the source has
 * something at the same place below it — a copy merges entry by entry, so
 * `CopyPath notes.md .` writes `./notes.md` and nothing under `.crewhaus/`.
 */
function copyReachesProtected(
  source: string,
  destination: string,
  roots: ProtectedRoots,
): string | undefined {
  if (roots.length === 0) return undefined;
  const kept = keptPlaces(roots);
  const to = kept.placed(destination);
  const holding = kept.holding(to);
  if (holding !== undefined) return holding;
  for (const { root, rel } of kept.allBeneath(to)) {
    // The copy writes `<destination>/<x>` for each `<source>/<x>`: it reaches
    // the root when the source has something on the root's path below it —
    // a directory all the way to the root, or a file or link on the way,
    // which is written where a directory holding the root stands.
    let at = source;
    let reaches = true;
    for (const name of rel === "" ? [] : rel.split(path.sep)) {
      const here = peek(at);
      if (here === undefined) {
        reaches = false;
        break;
      }
      if (here.kind !== "dir") break;
      at = path.join(at, name);
    }
    if (reaches && peek(at) !== undefined) return root;
  }
  return undefined;
}

/** lstat without throwing: undefined when the path is not there. */
function peek(abs: string): Existing | undefined {
  try {
    const stat = lstatSync(abs);
    const kind = stat.isSymbolicLink()
      ? "symlink"
      : stat.isDirectory()
        ? "dir"
        : stat.isFile()
          ? "file"
          : "other";
    return { kind, size: stat.isFile() ? stat.size : 0, mtimeMs: Math.floor(stat.mtimeMs) };
  } catch {
    return undefined;
  }
}

/** Walk options for an exhaustive internal walk (copy, remove, disk usage). */
function exhaustiveWalk(maxEntries: number): WalkOptions {
  return {
    maxDepth: 64,
    maxEntries,
    respectGitignore: false,
    includeHidden: true,
    exclude: [],
  };
}

/** The shared schema fragment for the listing tools. */
const listingFields = {
  respectGitignore: z
    .boolean()
    .optional()
    .describe("apply .gitignore rules found in the walked tree (default true)"),
  includeHidden: z.boolean().optional().describe("include dot-files and dot-directories"),
  exclude: z
    .array(z.string().min(1))
    .max(100)
    .optional()
    .describe("glob patterns; an entry matching one by name or relative path is skipped"),
};

// ---------------------------------------------------------------------------
// inspecting a path
// ---------------------------------------------------------------------------

export const stat: RegisteredTool = buildTool({
  name: "Stat",
  description:
    "Report what a path is: type, size, mtime, permissions, link count, symlink target and a sha256 of its contents. Use it before a conditional write — re-Stat later and a changed hash means somebody else touched the file.",
  inputSchema: z.object({
    path: z.string().min(1),
    hash: z
      .boolean()
      .optional()
      .describe("compute the sha256 of a regular file (default true, skipped above 256 MiB)"),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("Stat", input.path);
    // lstat on the name itself, so a symlink is reported as itself rather
    // than silently described as whatever it points at.
    const entry = entryOf(target);
    const info = peek(entry);
    if (info === undefined) {
      return json({ path: target.rel, exists: false });
    }
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(entry);
    } catch {
      // Removed between the two calls; report it gone rather than throwing.
      return json({ path: target.rel, exists: false });
    }
    const base: Record<string, unknown> = {
      path: target.rel,
      exists: true,
      type: info.kind,
      size: stats.size,
      sizeHuman: formatBytes(stats.size),
      mtime: isoFromMs(stats.mtimeMs),
      ctime: isoFromMs(stats.ctimeMs),
      mode: formatModeOctal(stats.mode),
      permissions: formatModeSymbolic(stats.mode),
      links: stats.nlink,
    };
    if (info.kind === "symlink") {
      const linkText = readlinkSync(entry);
      const resolved = path.resolve(path.dirname(entry), linkText);
      base["linkTarget"] = linkText;
      // Ask the containment guard rather than comparing strings: the
      // workspace root and the link may spell the same place differently
      // when a parent directory is itself a symlink (as /tmp is on macOS).
      base["linkTargetInsideWorkspace"] = ((): boolean => {
        try {
          // Compare REAL paths: the root and the link can spell the same
          // place differently when a parent is itself a symlink, as the
          // per-user temp directory is on macOS.
          const parent = realpathSync(path.dirname(resolved));
          return isInside(
            realpathSync(workspaceRoot()),
            path.join(parent, path.basename(resolved)),
          );
        } catch {
          return false;
        }
      })();
      base["linkBroken"] = !existsSync(entry);
      return json(base);
    }
    if (info.kind === "file" && input.hash !== false) {
      if (stats.size > 256 * 1024 * 1024) {
        base["sha256"] = null;
        base["sha256Note"] = "skipped: file is over 256 MiB — call FileHash explicitly to hash it";
      } else {
        base["sha256"] = hashFile("Stat", target, "sha256").hex;
      }
    }
    return json(base);
  },
});

export const fileHash: RegisteredTool = buildTool({
  name: "FileHash",
  description:
    "Hash a file with sha256, sha1 or md5, reading it in fixed-size chunks so size does not matter. Use it to compare two files without reading either into context, or to record a checksum a later run can re-check.",
  inputSchema: z.object({
    path: z.string().min(1),
    algorithm: z.enum(["sha256", "sha1", "md5"]).optional(),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("FileHash", input.path);
    const info = peek(entryOf(target));
    if (info === undefined) return `no such file: ${target.rel}`;
    if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not a regular file`;
    const algorithm = input.algorithm ?? "sha256";
    const result = hashFile("FileHash", target, algorithm);
    return json({ path: target.rel, algorithm, hash: result.hex, bytes: result.bytes });
  },
});

// ---------------------------------------------------------------------------
// listing a tree
// ---------------------------------------------------------------------------

function toTreeNodes(nodes: ReadonlyArray<WalkNode>, showSizes: boolean): TreeNode[] {
  return nodes.map((node) => {
    const elided =
      node.depthLimited === true
        ? "…(depth limit)"
        : node.droppedChildren !== undefined
          ? `…(${node.droppedChildren} more)`
          : undefined;
    return {
      name: node.name,
      kind: node.kind === "other" ? "file" : node.kind,
      ...(showSizes && node.kind === "file" ? { size: node.size } : {}),
      ...(node.children !== undefined ? { children: toTreeNodes(node.children, showSizes) } : {}),
      ...(elided !== undefined ? { elided } : {}),
    };
  });
}

export const tree: RegisteredTool = buildTool({
  name: "Tree",
  // The directory it walks: a deny or ask naming anything under it fires.
  operativeArgs: [
    { field: "path", kind: "path", default: ".", beneath: "visible", hiddenWhen: "includeHidden" },
  ],
  description:
    "Draw a directory as an indented tree, depth-capped, entry-capped and sorted. Use it to learn a project's shape in one call instead of a dozen listings, with .gitignore applied so vendored and build output stay out of the way.",
  inputSchema: z.object({
    path: z.string().optional().describe("directory to draw; defaults to the workspace root"),
    maxDepth: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe("levels of entries to show, as `tree -L` counts them (default 3)"),
    maxEntries: z.number().int().min(1).max(20_000).optional().describe("hard cap (default 500)"),
    sizes: z.boolean().optional().describe("show each file's size (default true)"),
    ...listingFields,
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("Tree", input.path ?? ".");
    const info = peek(entryOf(target));
    if (info === undefined) return `no such directory: ${target.rel === "" ? "." : target.rel}`;
    if (info.kind !== "dir") return `${target.rel} is a ${info.kind}, not a directory`;

    const result = walkTree(target.real, {
      maxDepth: input.maxDepth ?? 3,
      maxEntries: input.maxEntries ?? 500,
      respectGitignore: input.respectGitignore ?? true,
      includeHidden: input.includeHidden ?? false,
      exclude: input.exclude ?? [],
    });
    const files = result.entries.filter((e) => e.kind === "file").length;
    const directories = result.entries.filter((e) => e.kind === "dir").length;
    const label = target.rel === "" ? "." : target.rel;
    const body = renderTree(
      `${label}/`,
      toTreeNodes(result.root.children ?? [], input.sizes !== false),
    );
    const footer = `\n\n${directories} director${directories === 1 ? "y" : "ies"}, ${files} file${files === 1 ? "" : "s"}${
      result.truncated ? " (listing cut short by a depth or entry cap)" : ""
    }`;
    // Plain text rather than JSON: a tree is read by eye, and escaping every
    // newline into a JSON string would double its size for no one's benefit.
    return body + footer;
  },
});

export const diskUsage: RegisteredTool = buildTool({
  name: "DiskUsage",
  // The directory it totals, hidden entries included unless the call says otherwise.
  operativeArgs: [{ field: "path", kind: "path", default: ".", beneath: "all" }],
  description:
    "Total the apparent size of every directory in a tree and list them largest-first. Use it to find what is actually taking the space before deleting anything.",
  inputSchema: z.object({
    path: z.string().optional().describe("directory to total; defaults to the workspace root"),
    maxDepth: z.number().int().min(0).max(20).optional().describe("how deep to REPORT (default 2)"),
    top: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("how many directories to list (default 20)"),
    maxEntries: z
      .number()
      .int()
      .min(1)
      .max(500_000)
      .optional()
      .describe("cap on entries visited while totalling (default 100000)"),
    ...listingFields,
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("DiskUsage", input.path ?? ".");
    const info = peek(entryOf(target));
    if (info === undefined) return `no such directory: ${target.rel === "" ? "." : target.rel}`;
    if (info.kind !== "dir") return `${target.rel} is a ${info.kind}, not a directory`;

    // The walk must be exhaustive for the totals to be true; `maxDepth` only
    // controls how much of the result is REPORTED.
    const result = walkTree(target.real, {
      maxDepth: 64,
      maxEntries: input.maxEntries ?? 100_000,
      respectGitignore: input.respectGitignore ?? true,
      includeHidden: input.includeHidden ?? true,
      exclude: input.exclude ?? [],
    });
    const totals = rollUpSizes(result.root);
    const reportDepth = input.maxDepth ?? 2;
    const rows = [...totals.entries()]
      .filter(([rel]) => rel !== "" && rel.split("/").length <= reportDepth)
      .map(([rel, value]) => ({
        path: rel,
        bytes: value.bytes,
        size: formatBytes(value.bytes),
        files: value.files,
      }))
      // Largest first; ties broken by path so the order never wobbles.
      .sort((a, b) => b.bytes - a.bytes || compareStrings(a.path, b.path))
      .slice(0, input.top ?? 20);
    const root = totals.get("") ?? { bytes: 0, files: 0 };
    return json({
      root: target.rel === "" ? "." : target.rel,
      totalBytes: root.bytes,
      totalSize: formatBytes(root.bytes),
      files: root.files,
      truncated: result.truncated,
      directories: rows,
    });
  },
});

export const findFiles: RegisteredTool = buildTool({
  name: "FindFiles",
  // The directory it walks: a deny or ask naming anything under it fires.
  operativeArgs: [
    { field: "path", kind: "path", default: ".", beneath: "visible", hiddenWhen: "includeHidden" },
  ],
  description:
    "Find entries by name glob, size range, modification window and type, sorted by path. Use it when Glob's name matching is not enough — time and size bounds come from you as ISO strings and byte counts, never from the clock.",
  inputSchema: z.object({
    path: z.string().optional().describe("directory to search; defaults to the workspace root"),
    name: z
      .string()
      .optional()
      .describe(
        "glob; matched against the basename, or against the relative path when it contains /",
      ),
    type: z.enum(["file", "dir", "symlink", "any"]).optional().describe("default 'file'"),
    minSize: z.number().int().min(0).optional().describe("bytes, inclusive"),
    maxSize: z.number().int().min(0).optional().describe("bytes, inclusive"),
    modifiedAfter: z.string().optional().describe("ISO-8601 instant, inclusive lower bound"),
    modifiedBefore: z.string().optional().describe("ISO-8601 instant, inclusive upper bound"),
    maxDepth: z.number().int().min(1).max(64).optional().describe("default 20"),
    limit: z.number().int().min(1).max(5000).optional().describe("default 200"),
    maxEntries: z
      .number()
      .int()
      .min(1)
      .max(500_000)
      .optional()
      .describe("entries visited (default 50000)"),
    ...listingFields,
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("FindFiles", input.path ?? ".");
    const info = peek(entryOf(target));
    if (info === undefined) return `no such directory: ${target.rel === "" ? "." : target.rel}`;
    if (info.kind !== "dir") return `${target.rel} is a ${info.kind}, not a directory`;

    let after: number | undefined;
    let before: number | undefined;
    if (input.modifiedAfter !== undefined) {
      after = parseInstant(input.modifiedAfter);
      if (after === undefined)
        return `modifiedAfter is not a date I can read: ${input.modifiedAfter}`;
    }
    if (input.modifiedBefore !== undefined) {
      before = parseInstant(input.modifiedBefore);
      if (before === undefined)
        return `modifiedBefore is not a date I can read: ${input.modifiedBefore}`;
    }
    if (after !== undefined && before !== undefined && after > before) {
      return "modifiedAfter is later than modifiedBefore, so nothing could match";
    }

    const result = walkTree(target.real, {
      maxDepth: input.maxDepth ?? 20,
      maxEntries: input.maxEntries ?? 50_000,
      respectGitignore: input.respectGitignore ?? true,
      includeHidden: input.includeHidden ?? false,
      exclude: input.exclude ?? [],
    });

    const wantType = input.type ?? "file";
    const namePattern = input.name;
    // Compiled once for the whole walk, not once per entry.
    const nameTest = namePattern === undefined ? undefined : compileGlob(namePattern);
    const byPath = namePattern?.includes("/") === true;
    const matches = result.entries.filter((entry) => {
      if (wantType !== "any" && entry.kind !== wantType) return false;
      if (nameTest !== undefined && !nameTest(byPath ? entry.rel : entry.name)) return false;
      if (input.minSize !== undefined && entry.size < input.minSize) return false;
      if (input.maxSize !== undefined && entry.size > input.maxSize) return false;
      if (after !== undefined && entry.mtimeMs < after) return false;
      if (before !== undefined && entry.mtimeMs > before) return false;
      return true;
    });
    const limit = input.limit ?? 200;
    const shown = [...matches].sort((a, b) => compareStrings(a.rel, b.rel)).slice(0, limit);
    return json({
      root: target.rel === "" ? "." : target.rel,
      count: matches.length,
      truncated: matches.length > shown.length || result.truncated,
      matches: shown.map((entry) => ({
        path: entry.rel,
        type: entry.kind,
        size: entry.size,
        mtime: isoFromMs(entry.mtimeMs),
      })),
    });
  },
});

// ---------------------------------------------------------------------------
// reading part of a file
// ---------------------------------------------------------------------------

/** Characters of line text ReadLines returns by default, across all the lines. */
export const READ_LINES_DEFAULT_MAX_CHARS = 256 * 1024;
/** The most a caller may raise that budget to. */
export const READ_LINES_MAX_CHARS = 4 * 1024 * 1024;
/**
 * How far past a cut ReadLines keeps reading to measure the cut line's full
 * length. Only reading, never storing; past this the length is a lower bound.
 */
const READ_LINES_MEASURE_BYTES = 64 * 1024 * 1024;

type CutLine = { line: number; chars: number } | { line: number; charsAtLeast: number };

/**
 * The first `take` UTF-16 units of `text`, never ending inside a surrogate
 * pair, so a cut line is still valid text.
 */
function cutAt(text: string, take: number): string {
  if (take <= 0) return "";
  const last = text.charCodeAt(take - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, take - 1) : text.slice(0, take);
}

export const readLines: RegisteredTool = buildTool({
  name: "ReadLines",
  description:
    "Return a numbered line range from a file, reading only as far as the range needs. Use it to look at one region of a large log or data file without pulling the whole thing into context. The lines returned share a character budget (maxChars, default 262144): a line that would pass it is cut and reported with its full length, and the range stops there.",
  inputSchema: z.object({
    path: z.string().min(1),
    start: z.number().int().min(1).optional().describe("first line, 1-based (default 1)"),
    end: z.number().int().min(1).optional().describe("last line, inclusive"),
    maxLines: z
      .number()
      .int()
      .min(1)
      .max(20_000)
      .optional()
      .describe("cap on lines returned (default 500)"),
    maxChars: z
      .number()
      .int()
      .min(1024)
      .max(READ_LINES_MAX_CHARS)
      .optional()
      .describe(
        `budget for the text of all returned lines (default ${READ_LINES_DEFAULT_MAX_CHARS})`,
      ),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("ReadLines", input.path);
    const info = peek(entryOf(target));
    if (info === undefined) return `no such file: ${target.rel}`;
    if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not a regular file`;

    const start = input.start ?? 1;
    const maxLines = input.maxLines ?? 500;
    const end = Math.min(input.end ?? start + maxLines - 1, start + maxLines - 1);
    if (end < start) return `end (${end}) is before start (${start})`;

    // A line was held whole until its newline, and lines before `start` were
    // accumulated too, so `maxLines: 1` on a minified bundle or a JSON file
    // with no newline returned (and held) the whole file (C164). Now:
    //  - lines before `start` are counted on the raw bytes (0x0a never occurs
    //    inside a UTF-8 sequence) and never decoded or kept;
    //  - the returned text shares one character budget; the line that would
    //    pass it is cut on a code-point boundary, its full length measured by
    //    reading on without storing (up to READ_LINES_MEASURE_BYTES), and the
    //    range stops after it.
    const budget = input.maxChars ?? READ_LINES_DEFAULT_MAX_CHARS;
    let budgetLeft = budget;
    const fd = openNoFollow("ReadLines", target);
    const lines: string[] = [];
    let cutLine: CutLine | undefined;
    let lineNo = 1; // the line the next byte belongs to
    let current = ""; // kept text of the in-range line being read
    let currentChars = 0; // its full length so far
    let cut = false; // it passed the budget
    let measured = 0; // bytes read past the cut
    let reachedEnd = false; // the last requested line was completed
    let stoppedAtBudget = false;
    let endOfFile = false;
    // ignoreBOM: the decoder is flushed at every line end, and a flushed
    // decoder would otherwise strip U+FEFF from the start of the next line.
    // The file's own BOM is dropped by hand below, as 0.7.0 did.
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

    const take = (text: string): void => {
      currentChars += text.length;
      if (cut) return;
      if (text.length <= budgetLeft) {
        current += text;
        budgetLeft -= text.length;
        return;
      }
      current += cutAt(text, budgetLeft);
      budgetLeft = 0;
      cut = true;
    };
    const finishLine = (complete: boolean): void => {
      lines.push(current);
      if (cut) {
        cutLine = complete
          ? { line: lineNo, chars: currentChars }
          : { line: lineNo, charsAtLeast: currentChars };
      }
      current = "";
      currentChars = 0;
      cut = false;
    };

    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      let position = 0;
      scan: for (;;) {
        const read = readSync(fd, buffer, 0, CHUNK_BYTES, position);
        if (read <= 0) {
          endOfFile = true;
          break;
        }
        const chunkStart = position;
        position += read;
        let at = 0;
        while (at < read) {
          const newline = buffer.indexOf(0x0a, at);
          const stop = newline === -1 || newline >= read ? read : newline;
          if (lineNo >= start) {
            let from = at;
            // The file's byte-order mark is not part of line 1, as before.
            if (
              chunkStart + at === 0 &&
              read >= 3 &&
              buffer[0] === 0xef &&
              buffer[1] === 0xbb &&
              buffer[2] === 0xbf
            ) {
              from = 3;
            }
            if (cut) measured += stop - from;
            take(decoder.decode(buffer.subarray(from, stop), { stream: true }));
          }
          if (stop === read) break; // the line goes on into the next chunk
          // A newline ends line `lineNo`.
          if (lineNo >= start) {
            take(decoder.decode());
            finishLine(true);
            if (lineNo >= end) {
              reachedEnd = true;
              break scan;
            }
            if (budgetLeft === 0) {
              // Out of budget with lines still wanted: stopped by the budget
              // only if there IS another line; at the end of the file the
              // answer is complete.
              const more = stop + 1 < read || readSync(fd, buffer, 0, 1, chunkStart + read) > 0;
              if (more) stoppedAtBudget = true;
              else endOfFile = true;
              break scan;
            }
          }
          lineNo += 1;
          at = stop + 1;
        }
        if (cut && measured >= READ_LINES_MEASURE_BYTES) {
          // Stop measuring: the cut line's length is a lower bound.
          take(decoder.decode());
          finishLine(false);
          stoppedAtBudget = lineNo < end;
          reachedEnd = lineNo >= end;
          break;
        }
      }
      if (endOfFile && lineNo >= start && (currentChars > 0 || cut)) {
        // A last line with no newline after it.
        take(decoder.decode());
        finishLine(true);
      } else if (endOfFile && lineNo >= start) {
        const rest = decoder.decode();
        if (rest !== "") {
          take(rest);
          finishLine(true);
        }
      }
    } finally {
      closeSync(fd);
    }
    return json({
      path: target.rel,
      start,
      end: start + lines.length - 1,
      requestedEnd: end,
      lines,
      returned: lines.length,
      // True when the file ran out before the requested end — the caller
      // knows there is nothing more to ask for.
      endOfFile: endOfFile && !reachedEnd,
      // Present only when the budget cut the answer short, so an answer
      // that fits is byte-for-byte what 0.7.0 returned.
      ...(cutLine !== undefined || stoppedAtBudget
        ? {
            truncated: true,
            maxChars: budget,
            ...(cutLine !== undefined ? { truncatedLines: [cutLine] } : {}),
            ...(stoppedAtBudget ? { stoppedAtBudget: true } : {}),
          }
        : {}),
    });
  },
});

export const tailFile: RegisteredTool = buildTool({
  name: "TailFile",
  description:
    "Return the last N lines of a file, read backwards from the end. Use it on a log whose interesting part is always at the bottom, where reading forwards would cost the whole file.",
  inputSchema: z.object({
    path: z.string().min(1),
    lines: z.number().int().min(1).max(5000).optional().describe("how many lines (default 50)"),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(64 * 1024 * 1024)
      .optional()
      .describe("how far back to scan before giving up (default 1 MiB)"),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("TailFile", input.path);
    const info = peek(entryOf(target));
    if (info === undefined) return `no such file: ${target.rel}`;
    if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not a regular file`;

    const wanted = input.lines ?? 50;
    const scanLimit = input.maxBytes ?? 1024 * 1024;
    const fd = openNoFollow("TailFile", target);
    let text: string;
    let scanned = 0;
    let hitStart = false;
    try {
      const size = fstatSync(fd).size;
      const pieces: Buffer[] = [];
      let position = size;
      let newlines = 0;
      while (position > 0 && scanned < scanLimit && newlines <= wanted) {
        const length = Math.min(CHUNK_BYTES, position, scanLimit - scanned);
        position -= length;
        const buffer = Buffer.allocUnsafe(length);
        const read = readSync(fd, buffer, 0, length, position);
        pieces.unshift(buffer.subarray(0, read));
        scanned += read;
        for (let i = 0; i < read; i++) {
          if (buffer[i] === 0x0a) newlines += 1;
        }
      }
      hitStart = position === 0;
      // Concatenate the raw bytes and decode ONCE, so a multi-byte character
      // straddling two backwards reads is not mangled.
      text = Buffer.concat(pieces).toString("utf8");
    } finally {
      closeSync(fd);
    }

    const withoutFinalNewline = text.endsWith("\n") ? text.slice(0, -1) : text;
    const all = withoutFinalNewline === "" ? [] : withoutFinalNewline.split("\n");
    // The first line of a partial scan is very likely cut in half; drop it.
    const usable = hitStart ? all : all.slice(1);
    const lines = usable.slice(Math.max(0, usable.length - wanted));
    return json({
      path: target.rel,
      lines,
      returned: lines.length,
      bytesScanned: scanned,
      wholeFileScanned: hitStart,
    });
  },
});

// ---------------------------------------------------------------------------
// creating paths
// ---------------------------------------------------------------------------

export const makeDirectory: RegisteredTool = buildTool({
  name: "MakeDirectory",
  operativeArgs: [{ field: "path", kind: "path" }],
  description:
    "Create a directory inside the workspace, with its parents when asked. Use it before writing output rather than discovering the parent is missing when the write fails.",
  inputSchema: z.object({
    path: z.string().min(1),
    parents: z.boolean().optional().describe("create missing parent directories (default true)"),
  }),
  destructive: true,
  execute: async (input) => {
    const target = resolveSafe("MakeDirectory", input.path);
    const existing = peek(entryOf(target));
    if (existing !== undefined) {
      if (existing.kind === "dir") return json({ path: target.rel, created: false, existed: true });
      return `${target.rel} already exists and is a ${existing.kind}, not a directory`;
    }
    try {
      mkdirSync(target.real, { recursive: input.parents !== false });
    } catch (err) {
      return `could not create ${target.rel}: ${(err as Error).message}`;
    }
    return json({ path: target.rel, created: true, existed: false });
  },
});

export const touchFile: RegisteredTool = buildTool({
  name: "TouchFile",
  operativeArgs: [{ field: "path", kind: "path" }],
  description:
    "Create an empty file if it is missing, and set its timestamps when you supply one. Use it to make a marker or placeholder file; with no `mtime` an existing file is left exactly as it is, because bumping it from the clock would make this call's result differ every run.",
  inputSchema: z.object({
    path: z.string().min(1),
    mtime: z
      .string()
      .optional()
      .describe("ISO-8601 instant to set as the access and modification time"),
    parents: z.boolean().optional().describe("create missing parent directories (default false)"),
  }),
  destructive: true,
  execute: async (input) => {
    const target = resolveSafe("TouchFile", input.path);
    let when: number | undefined;
    if (input.mtime !== undefined) {
      when = parseInstant(input.mtime);
      if (when === undefined) return `mtime is not a date I can read: ${input.mtime}`;
    }
    const existing = peek(entryOf(target));
    if (existing !== undefined && existing.kind !== "file") {
      return `${target.rel} already exists and is a ${existing.kind}, not a regular file`;
    }
    if (input.parents === true) {
      mkdirSync(path.dirname(target.real), { recursive: true });
    }
    let created = false;
    if (existing === undefined) {
      try {
        closeSync(openSync(target.real, "a"));
        created = true;
      } catch (err) {
        return `could not create ${target.rel}: ${(err as Error).message}`;
      }
    }
    if (when !== undefined) {
      const seconds = when / 1000;
      utimesSync(target.real, seconds, seconds);
    }
    return json({
      path: target.rel,
      created,
      timestampsSet: when !== undefined,
      ...(when !== undefined ? { mtime: isoFromMs(when) } : {}),
    });
  },
});

/**
 * The place the run keeps that removing or replacing what is at `path` would change: one it lies
 * in, is, or holds.
 */
function changesKept(kept: KeptPlaces, path: string): string | undefined {
  const at = kept.placed(path);
  return kept.holding(at) ?? kept.beneath(at);
}

const TEMP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Where TempDir makes its directory when the call names no `base`. */
const TEMP_BASE = ".tmp";

export const tempDir: RegisteredTool = buildTool({
  name: "TempDir",
  // A rule reads the directory the tool makes, `base/name`, and with `clear`
  // everything in it, which the tool deletes first.
  operativeArgs: [
    {
      field: "name",
      kind: "path",
      within: "base",
      withinDefault: TEMP_BASE,
      beneath: "all",
      beneathWhen: "clear",
    },
  ],
  description:
    "Create a scratch directory inside the workspace under a name you choose, and report its path. Use it as somewhere to stage intermediate files; the name comes from you rather than a random suffix so the same call twice gives the same directory instead of littering.",
  inputSchema: z.object({
    name: z
      .string()
      .min(1)
      .max(64)
      .describe("directory name; letters, digits, dot, dash and underscore only"),
    base: z.string().optional().describe("parent directory inside the workspace (default '.tmp')"),
    clear: z.boolean().optional().describe("empty the directory first if it already exists"),
  }),
  destructive: true,
  execute: async (input, ctx) => {
    if (!TEMP_NAME.test(input.name)) {
      return `"${input.name}" is not a usable directory name — letters, digits, '.', '-' and '_' only, and it may not start with a dot`;
    }
    const base = input.base ?? TEMP_BASE;
    const target = resolveSafe("TempDir", path.join(base, input.name));
    if (samePlace(target.real, workspaceRoot())) {
      return "refusing to use the workspace root as a scratch directory";
    }
    const existing = peek(entryOf(target));
    if (existing !== undefined && existing.kind !== "dir") {
      return `${target.rel} already exists and is a ${existing.kind}, not a directory`;
    }
    let cleared = false;
    if (existing !== undefined && input.clear === true) {
      const roots = protectedRootsOf(ctx);
      const held = changesKept(keptPlaces(roots), target.abs);
      if (held !== undefined) {
        return protectedWriteRefusal("TempDir", `clearing ${target.rel}`, held, roots);
      }
      rmSync(target.real, { recursive: true, force: true });
      cleared = true;
    }
    mkdirSync(target.real, { recursive: true });
    return json({
      path: target.rel,
      created: existing === undefined || cleared,
      existed: existing !== undefined,
      cleared,
    });
  },
});

// ---------------------------------------------------------------------------
// moving bytes about
// ---------------------------------------------------------------------------

/** A workspace-relative path as `@crewhaus/tool-safety/fs` takes it: "." for the root. */
function relArg(target: SafePath): string {
  return target.rel === "" ? "." : target.rel;
}

/**
 * A refusal from `@crewhaus/tool-safety/fs`, answered as JSON. `reason`
 * names the caller's path and why; it never names where an escaping path
 * led.
 */
function refusal(flag: "copied" | "moved", failure: SafeFsFailure, note = ""): string {
  return json({ [flag]: false, code: failure.code, reason: `${failure.reason}${note}` });
}

/**
 * Links a copy or move leaves leading outside the workspace, each exactly
 * where the original led (a virtualenv's interpreter, say), so the caller
 * is told rather than left to find them. Empty when there are none.
 */
function outsideLinkFields(paths: readonly string[]): Record<string, unknown> {
  if (paths.length === 0) return {};
  const sorted = [...paths].sort(compareStrings);
  return {
    outsideLinks: sorted.slice(0, 50),
    outsideLinkCount: sorted.length,
    outsideLinkNote: "these symlinks lead outside the workspace, exactly where the originals do",
  };
}

const copyMoveSchema = {
  source: z.string().min(1),
  destination: z.string().min(1),
  overwrite: z.boolean().optional().describe("replace files that already exist at the destination"),
  dryRun: z.boolean().optional().describe("report what would happen and change nothing"),
  maxEntries: z
    .number()
    .int()
    .min(1)
    .max(500_000)
    .optional()
    .describe("cap on entries touched (default 50000)"),
};

/**
 * The copy both tools share (CopyPath, and MovePath across a filesystem
 * boundary): `copyTreeSafe`, which plans every entry before writing one.
 * Every destination path is checked, not only the destination root: an
 * existing symlink anywhere under it is refused, whatever it points at, so
 * a planted `dst/sub -> ~/.ssh` is never written through. Links in the
 * source are copied as links only when, from their NEW place, they lead
 * inside the workspace (`a/b/up -> ../..` copied one level up would lead
 * out) or exactly where the original leads (an absolute link out, such as
 * a virtualenv's interpreter: the copy reaches nothing the source did not). Files are created with `O_EXCL|O_NOFOLLOW`, and a
 * replaced file goes through a temp and a rename. FIFOs, sockets and
 * devices are refused, since opening one to copy it can block for ever.
 *
 * Every copied file gets the source's permission bits, replaced or new, as
 * 0.7.0's `copyFileSync` gave them: a 0600 secret copied over a 0644 file
 * stays 0600, and a script keeps its execute bits. Keeping the replaced
 * file's bits (the helper's default, as `cp` does) made the secret readable
 * by all (0.7.1 review). Set-id and sticky bits are not copied.
 */
function copyContained(
  source: SafePath,
  destination: SafePath,
  options: { maxEntries: number; overwrite: boolean; dryRun: boolean },
): CopyResult {
  const root = workspaceRoot();
  return copyTreeSafe(root, relArg(source), root, relArg(destination), {
    symlinks: "copy-no-new-reach",
    specials: "refuse",
    fileModes: "source",
    maxEntries: options.maxEntries,
    overwrite: options.overwrite,
    createParents: true,
    dryRun: options.dryRun,
  });
}

export const copyPath: RegisteredTool = buildTool({
  name: "CopyPath",
  operativeArgs: [
    { field: "source", kind: "path", beneath: "all", reads: true },
    { field: "destination", kind: "path", beneath: "all" },
  ],
  description:
    "Copy a file or a whole directory inside the workspace, refusing to overwrite unless told to. Use `dryRun` first on anything large — it lists every path that would be written and every one that already exists. Symlinks are copied as links, and only when, from where the copy puts them, they point inside the workspace or exactly where the original points; an existing symlink under the destination is never written through.",
  inputSchema: z.object(copyMoveSchema),
  destructive: true,
  execute: async (input, ctx) => {
    const source = resolveSafe("CopyPath", input.source);
    const destination = resolveSafe("CopyPath", input.destination);
    if (isInside(source.abs, destination.abs) && source.abs !== destination.abs) {
      return `refusing to copy ${source.rel} into itself (${destination.rel})`;
    }
    if (source.abs === destination.abs) return "source and destination are the same path";
    if (peek(entryOf(source)) === undefined) return `no such path: ${source.rel}`;
    const roots = protectedRootsOf(ctx);
    const reached = copyReachesProtected(entryOf(source), destination.abs, roots);
    if (reached !== undefined) {
      return protectedWriteRefusal(
        "CopyPath",
        `copying ${source.rel} onto ${destination.rel === "" ? "." : destination.rel}`,
        reached,
        roots,
      );
    }
    const maxEntries = input.maxEntries ?? 50_000;
    const result = copyContained(source, destination, {
      maxEntries,
      overwrite: input.overwrite === true,
      dryRun: input.dryRun === true,
    });
    if (!result.ok) {
      if (result.code === "exists" && result.conflicts !== undefined) {
        const conflicts = [...result.conflicts].sort(compareStrings);
        return json({
          copied: false,
          reason: "destination exists",
          conflicts: conflicts.slice(0, 50),
          conflictCount: conflicts.length,
          hint: "pass overwrite: true to replace them",
        });
      }
      if (result.code === "too-large") {
        return `${source.rel} has more entries than the cap allows — raise maxEntries or copy a subdirectory at a time`;
      }
      return refusal("copied", result);
    }
    const replaced = [...result.replaced].sort(compareStrings);
    const summary = {
      source: source.rel,
      destination: destination.rel,
      files: result.files,
      directories: result.directories,
      symlinks: result.symlinks,
      bytes: result.bytes,
      size: formatBytes(result.bytes),
      overwrites: replaced.length,
      ...outsideLinkFields(result.outsideLinks),
    };
    if (result.dryRun) {
      return json({
        ...summary,
        dryRun: true,
        copied: false,
        wouldOverwrite: replaced.slice(0, 50),
      });
    }
    return json({ ...summary, dryRun: false, copied: true });
  },
});

let renameForMove: (from: string, to: string) => void = renameSync;

/**
 * Test seam: the rename MovePath tries first, so a test can make it fail
 * with `EXDEV` and exercise the copy-then-delete fallback without a second
 * filesystem. Pass `undefined` to restore.
 */
export function _setMoveRenameForTest(fn: ((from: string, to: string) => void) | undefined): void {
  renameForMove = fn ?? renameSync;
}

/**
 * Whether renaming `srcTop` into the directory `dstDir` (or, when that does
 * not exist yet, its nearest existing ancestor) crosses a filesystem: the
 * device numbers differ, which is when rename(2) answers EXDEV.
 */
function defaultCrossesFilesystem(srcTop: string, dstDir: string): boolean {
  try {
    const src = lstatSync(srcTop).dev;
    let dir = dstDir;
    for (;;) {
      try {
        return lstatSync(dir).dev !== src;
      } catch {
        const up = path.dirname(dir);
        if (up === dir) return false;
        dir = up;
      }
    }
  } catch {
    return false;
  }
}

let crossesFilesystem: (srcTop: string, dstDir: string) => boolean = defaultCrossesFilesystem;

/**
 * Test seam: whether MovePath predicts that its rename will cross a
 * filesystem, so a dry run can be shown to plan the copy it would fall back
 * to. Pass `undefined` to restore.
 */
export function _setMoveCrossesFilesystemForTest(
  fn: ((srcTop: string, dstDir: string) => boolean) | undefined,
): void {
  crossesFilesystem = fn ?? defaultCrossesFilesystem;
}

/**
 * The name MovePath parks an existing destination under while it moves:
 * beside it, so on its filesystem, and short, so it fits whatever the
 * destination's own name is.
 */
function asideBase(): string {
  return `.crewhaus-move-${randomBytes(6).toString("hex")}`;
}

/** An errno failure, by the caller's path, never the absolute one. */
function errnoOf(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? "an error";
}

const MOVE_LINK_CAP_BASE = {
  maxLinks: RELOCATE_DEFAULTS.maxLinks,
  maxVisited: RELOCATE_DEFAULTS.maxVisited,
};
let moveLinkCapBase: { maxLinks: number; maxVisited: number } = MOVE_LINK_CAP_BASE;

/**
 * Test seam: the link check's base caps, so the way maxEntries raises them
 * is exercised without a tree of 100 000 links. `undefined` restores.
 */
export function _setMoveLinkCapsForTest(
  caps: { maxLinks: number; maxVisited: number } | undefined,
): void {
  moveLinkCapBase = caps ?? MOVE_LINK_CAP_BASE;
}

/**
 * The caps on MovePath's link check: tool-safety's defaults (which bound a
 * walk that reads nothing but link text), raised by the caller's maxEntries.
 */
function moveLinkCaps(maxEntries: number | undefined): { maxLinks: number; maxVisited: number } {
  return {
    maxLinks: Math.max(moveLinkCapBase.maxLinks, maxEntries ?? 0),
    maxVisited: Math.max(moveLinkCapBase.maxVisited, (maxEntries ?? 0) * 20),
  };
}

const MOVE_TOO_LARGE_HINT = "raise maxEntries (up to 500000), or move subdirectories one at a time";

/** Whether `a` and `b` are one directory, however each is spelled. */
function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const x = lstatSync(a);
    const y = lstatSync(b);
    return x.isDirectory() && y.isDirectory() && x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/**
 * Whether `a` and `b` (physical paths, leaves not followed) are ONE
 * directory entry spelled two ways: `README.md` and `readme.md` on a
 * filesystem that folds case (APFS and NTFS by default), or two Unicode
 * normalisations of one name. Same inode in the same directory, and not two
 * entries of their own there: two hard links to one file are both listed,
 * and a move between them is an ordinary overwrite.
 */
function sameEntryRespelled(a: string, b: string): boolean {
  try {
    const x = lstatSync(a);
    const y = lstatSync(b);
    if (x.dev !== y.dev || x.ino !== y.ino) return false;
    if (!sameDirectory(path.dirname(a), path.dirname(b))) return false;
    const names = new Set(readdirSync(path.dirname(a)));
    return !(names.has(path.basename(a)) && names.has(path.basename(b)));
  } catch {
    return false;
  }
}

export const movePath: RegisteredTool = buildTool({
  name: "MovePath",
  operativeArgs: [
    { field: "source", kind: "path", beneath: "all" },
    { field: "destination", kind: "path", beneath: "all" },
  ],
  description:
    "Move or rename a file or directory inside the workspace, refusing to overwrite unless told to. Use `dryRun` to see what would be replaced before anything is gone. A move is refused when it would leave a symlink pointing outside the workspace somewhere it did not point before.",
  inputSchema: z.object(copyMoveSchema),
  destructive: true,
  execute: async (input, ctx) => {
    const source = resolveSafe("MovePath", input.source);
    const destination = resolveSafe("MovePath", input.destination);
    // A move takes the source away whole and puts it at the destination
    // whole (replacing what is there): a runtime-state root under either is
    // removed or written.
    const roots = protectedRootsOf(ctx);
    const kept = keptPlaces(roots);
    const keptRefusal = (...changed: string[]): string | undefined => {
      for (const at of changed) {
        const held = changesKept(kept, at);
        if (held === undefined) continue;
        return protectedWriteRefusal(
          "MovePath",
          `moving ${source.rel === "" ? "." : source.rel} to ${destination.rel === "" ? "." : destination.rel}`,
          held,
          roots,
        );
      }
      return undefined;
    };
    const refused = keptRefusal(source.abs, destination.abs);
    if (refused !== undefined) return refused;
    if (source.abs === destination.abs) return "source and destination are the same path";
    if (isInside(source.abs, destination.abs)) {
      return `refusing to move ${source.rel} into itself (${destination.rel})`;
    }
    const existing = peek(entryOf(source));
    if (existing === undefined) return `no such path: ${source.rel}`;
    const root = workspaceRoot();
    // Where each really is: its directory resolved, its own name not
    // followed (a link is moved as the link). The lexical checks above miss
    // a symlinked spelling, and the one that matters here is the reverse
    // overlap: a destination that holds the source. With overwrite, 0.7.0
    // deleted the destination first — and the source with it, since it was
    // inside — and then failed ENOENT (`MovePath proj/src -> proj`, or
    // `pl/q -> p` with `pl -> p`). CopyPath refuses the same pair.
    const srcAt = resolveContained(root, relArg(source), { followLeaf: false });
    const dstAt = resolveContained(root, relArg(destination), { followLeaf: false });
    if (!srcAt.ok) return refusal("moved", srcAt, "; nothing was moved");
    if (!dstAt.ok) return refusal("moved", dstAt, "; nothing was moved");
    const srcTop = srcAt.real;
    const dstTop = dstAt.real;
    // What moves and what is replaced are these entries, a link there too, so
    // each is asked about as itself and not only by where its name leads.
    const entryRefused = keptRefusal(srcTop, dstTop);
    if (entryRefused !== undefined) return entryRefused;
    if (srcTop === dstTop) return "source and destination are the same path";
    // The workspace root holds everything; the link check below names that
    // case ("names the workspace root") better than an overlap would.
    if (destination.rel !== "" && isInside(dstTop, srcTop)) {
      return json({
        moved: false,
        code: "overlaps-source",
        reason: `${JSON.stringify(destination.rel)} holds ${JSON.stringify(source.rel)}: moving onto it would delete the source with it; nothing was moved`,
      });
    }
    // One entry spelled two ways, such as a case-only rename (README.md ->
    // readme.md) where the filesystem folds case, as APFS and NTFS do by
    // default: the destination is the source, not an entry in the way. 0.7.1
    // before this said "destination exists", and with overwrite it set the
    // entry aside, failed ENOENT and put it back under the new spelling
    // while reporting failure; 0.7.0 deleted it.
    const respelled = sameEntryRespelled(srcTop, dstTop);
    const destExisting = respelled ? undefined : peek(dstTop);
    if (destExisting !== undefined && input.overwrite !== true) {
      return json({
        moved: false,
        reason: "destination exists",
        destination: destination.rel,
        destinationType: destExisting.kind,
        hint: "pass overwrite: true to replace it",
      });
    }
    const maxEntries = input.maxEntries ?? 50_000;
    const dstDir = path.dirname(dstTop);
    const crossing = crossesFilesystem(srcTop, dstDir);
    // A rename moves every link in the tree to a new depth, where a relative
    // target means something else: `a/b/up -> ../..` is the workspace root
    // where it is, and the workspace's parent once `a/b` moves one level up.
    // Judged before anything moves, so dryRun gives the same verdict. A link
    // that leads out exactly where it led before (an absolute link to an
    // interpreter) is moved as 0.7.0 moved it: the move adds no reach. The
    // walk reads only link text, so its caps are far above a copy's; the
    // caller's maxEntries raises them for a tree with more links still
    // (a large pnpm node_modules), where fixed caps refused a rename 0.7.0
    // made with no way through.
    //
    // A rename within one directory moves nothing to a new depth: every link
    // keeps its text and its depth, so it leads where it led. The walk is
    // skipped there, since it blocks the thread (735 ms for a 67 000-entry
    // node_modules renamed in place, 0.7.1 review). The one thing such a
    // rename can change is a dangling link whose text passes through the new
    // name; creating that name any other way (MakeDirectory, Write) changes
    // it the same, so the walk was never what guarded it.
    let outsideLinks: readonly string[] = [];
    if (crossing || !(respelled || sameDirectory(path.dirname(srcTop), dstDir))) {
      const relocated = checkRelocatedLinks(root, relArg(source), root, relArg(destination), {
        outsideLinks: "keep-unchanged",
        ...moveLinkCaps(input.maxEntries),
      });
      if (!relocated.ok) {
        const hint = relocated.code === "too-large" ? `; ${MOVE_TOO_LARGE_HINT}` : "";
        return refusal("moved", relocated, `; nothing was moved${hint}`);
      }
      outsideLinks = relocated.outsideLinks;
    }

    // A rename that will cross a filesystem becomes a copy, and a copy can
    // refuse what a rename would not (a FIFO, an unreadable file, more
    // entries than maxEntries). Planned now, before anything is touched, so
    // a dry run gives the verdict the real call will: 0.7.1 before this said
    // "wouldOverwrite" and then refused mid-move. The plan is made against a
    // name beside the destination when the destination exists, because the
    // real copy goes into a destination the move has set aside.
    const copyOptions = (dryRun: boolean) => ({ maxEntries, overwrite: false, dryRun });
    if (crossing) {
      const planTarget =
        destExisting === undefined
          ? destination
          : resolveSafe(
              "MovePath",
              path.posix.join(path.posix.dirname(relArg(destination)), asideBase()),
            );
      const plan = copyContained(source, planTarget, copyOptions(true));
      if (!plan.ok) return crossRefusal(source, plan);
    }
    if (input.dryRun === true) {
      return json({
        source: source.rel,
        destination: destination.rel,
        dryRun: true,
        moved: false,
        wouldOverwrite: destExisting !== undefined,
        ...(crossing ? { crossesFilesystem: true } : {}),
        ...outsideLinkFields(outsideLinks),
      });
    }
    const parent = ensureDirContained(root, path.posix.dirname(relArg(destination)));
    if (!parent.ok) return refusal("moved", parent, "; nothing was moved");

    // An existing destination is set aside, not deleted, until the move has
    // succeeded: a copy that refuses, or a rename that fails, puts it back.
    // 0.7.0 deleted it first, so a move that then failed lost it.
    let aside: string | undefined;
    if (destExisting !== undefined) {
      aside = path.join(dstDir, asideBase());
      try {
        renameSync(dstTop, aside);
      } catch (err) {
        return `could not move ${source.rel}: the existing ${destination.rel} could not be set aside (${errnoOf(err)}); nothing was moved`;
      }
    }
    const putBack = (): string => {
      if (aside === undefined) return "";
      try {
        renameSync(aside, dstTop);
        return `; ${destination.rel} was left as it was`;
      } catch (err) {
        return `; the existing ${destination.rel} could not be put back (${errnoOf(err)}) and is at ${path.posix.join(path.posix.dirname(relArg(destination)), path.basename(aside))}`;
      }
    };
    try {
      renameForMove(srcTop, dstTop);
    } catch (err) {
      // A workspace can straddle mount points (a bind-mounted cache, a
      // container volume), and rename(2) cannot cross one. Fall back to
      // copy-then-delete, which is what `mv` does in the same situation.
      if (errnoOf(err) !== "EXDEV") {
        return `could not move ${source.rel} to ${destination.rel}: ${errnoOf(err)}${putBack()}`;
      }
      const copied = copyContained(source, destination, copyOptions(false));
      if (!copied.ok) {
        // Whatever the copy wrote before it failed is its own: the
        // destination was set aside (or absent), and a copy that found
        // something there refuses as "exists" without writing.
        if (copied.code !== "exists" && peek(dstTop) !== undefined) {
          rmSync(dstTop, { recursive: true, force: true });
        }
        const restored = putBack();
        return crossRefusal(source, copied, restored);
      }
      // The copy judged every link from its new place itself: its list is
      // what this move left behind.
      outsideLinks = copied.outsideLinks;
      rmSync(srcTop, { recursive: true, force: true });
    }
    if (aside !== undefined) rmSync(aside, { recursive: true, force: true });
    return json({
      source: source.rel,
      destination: destination.rel,
      dryRun: false,
      moved: true,
      overwrote: destExisting !== undefined,
      ...outsideLinkFields(outsideLinks),
    });
  },
});

/** A copy MovePath had to fall back to (or planned) refused: nothing moved, nothing lost. */
function crossRefusal(source: SafePath, copied: SafeFsFailure, restored = ""): string {
  if (copied.code === "too-large") {
    // The copy half of copy-then-delete would be partial, and the delete
    // half would then destroy the only complete copy.
    return `${source.rel} has more entries than the cap allows, and this move has to cross a filesystem boundary — ${MOVE_TOO_LARGE_HINT}${restored}`;
  }
  return refusal(
    "moved",
    copied,
    `; the move has to cross a filesystem boundary, and ${source.rel} was left where it is${restored}`,
  );
}

export const removePath: RegisteredTool = buildTool({
  name: "RemovePath",
  description:
    "Delete a file, a symlink or (with `recursive`) a directory inside the workspace. Use `dryRun` first: it counts exactly what would go and returns the same summary the real call would, without deleting anything.",
  inputSchema: z.object({
    path: z.string().min(1),
    recursive: z.boolean().optional().describe("required to delete a directory that has contents"),
    dryRun: z.boolean().optional(),
    missingOk: z.boolean().optional().describe("succeed quietly when the path is not there"),
    maxEntries: z.number().int().min(1).max(500_000).optional(),
  }),
  destructive: true,
  // A `RemovePath(build/**)` rule is about `path`, resolved the way this tool
  // resolves it: through a symlinked directory, `build/link/x` is `src/x`.
  operativeArgs: [{ field: "path", kind: "path", beneath: "all" }],
  execute: async (input, ctx) => {
    const target = resolveSafe("RemovePath", input.path);
    if (target.abs === workspaceRoot()) return "refusing to delete the workspace root";
    // Deleting a directory deletes a runtime-state root beneath it.
    const roots = protectedRootsOf(ctx);
    const kept = keptPlaces(roots);
    const held = changesKept(kept, target.abs);
    if (held !== undefined) {
      return protectedWriteRefusal("RemovePath", `removing ${target.rel}`, held, roots);
    }
    // What is deleted is the name, in the directory it is really in.
    const name = resolveContained(workspaceRoot(), relArg(target), { followLeaf: false });
    if (!name.ok) throw new ToolPermissionError("RemovePath", input.path, unresolvedReason(name));
    const entry = name.real;
    if (entry === realpathSync(workspaceRoot())) return "refusing to delete the workspace root";
    // Asked about as itself too: a link there is what goes, not where it leads.
    const heldEntry = changesKept(kept, entry);
    if (heldEntry !== undefined) {
      return protectedWriteRefusal("RemovePath", `removing ${target.rel}`, heldEntry, roots);
    }
    const existing = peek(entry);
    if (existing === undefined) {
      if (input.missingOk === true) {
        return json({ path: target.rel, removed: false, existed: false });
      }
      return `no such path: ${target.rel}`;
    }

    let files = 0;
    let directories = 0;
    let bytes = 0;
    if (existing.kind === "dir") {
      const walked = walkTree(target.real, exhaustiveWalk(input.maxEntries ?? 200_000));
      if (walked.truncated) {
        return `${target.rel} holds more entries than the cap allows — raise maxEntries, or delete subdirectories first`;
      }
      if (walked.entries.length > 0 && input.recursive !== true) {
        return `${target.rel} is a directory with ${walked.entries.length} entr${walked.entries.length === 1 ? "y" : "ies"} — pass recursive: true to delete it`;
      }
      directories = 1;
      for (const node of walked.entries) {
        if (node.kind === "dir") directories += 1;
        else {
          files += 1;
          bytes += node.size;
        }
      }
    } else {
      files = 1;
      bytes = existing.size;
    }

    const summary = {
      path: target.rel,
      type: existing.kind,
      files,
      directories,
      bytes,
      size: formatBytes(bytes),
    };
    if (input.dryRun === true) return json({ ...summary, dryRun: true, removed: false });
    // `rmSync` on a symlink removes the link itself, which is what we want:
    // following it would delete something outside the workspace.
    rmSync(entry, { recursive: existing.kind === "dir", force: false });
    return json({ ...summary, dryRun: false, removed: true });
  },
});

// ---------------------------------------------------------------------------
// splitting and joining
// ---------------------------------------------------------------------------

function partName(prefix: string, index: number): string {
  return `${prefix}${String(index).padStart(4, "0")}`;
}

export const splitFile: RegisteredTool = buildTool({
  name: "SplitFile",
  operativeArgs: [
    { field: "path", kind: "path", readsWhen: "outputDir" },
    { field: "outputDir", kind: "path", beneath: "all" },
  ],
  description:
    "Split a file into numbered parts by byte size or by line count, streaming rather than loading it. Use it to get a file under a size limit, or to hand a huge log to something that processes one chunk at a time.",
  inputSchema: z
    .object({
      path: z.string().min(1),
      maxBytes: z.number().int().min(1).optional().describe("part size in bytes"),
      maxLines: z.number().int().min(1).optional().describe("part size in lines"),
      outputDir: z.string().optional().describe("where the parts go (default: beside the source)"),
      prefix: z
        .string()
        .optional()
        .describe("part name prefix (default: the source name plus '.part')"),
      overwrite: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      maxParts: z.number().int().min(1).max(10_000).optional().describe("default 1000"),
    })
    .refine((value) => (value.maxBytes === undefined) !== (value.maxLines === undefined), {
      message: "set exactly one of maxBytes or maxLines",
    }),
  destructive: true,
  execute: async (input) => {
    const target = resolveSafe("SplitFile", input.path);
    const info = peek(entryOf(target));
    if (info === undefined) return `no such file: ${target.rel}`;
    if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not a regular file`;

    const outDir = resolveSafe("SplitFile", input.outputDir ?? (path.dirname(target.rel) || "."));
    const outDirInfo = peek(entryOf(outDir));
    if (outDirInfo !== undefined && outDirInfo.kind !== "dir") {
      return `${outDir.rel} is a ${outDirInfo.kind}, not a directory`;
    }
    const prefix = input.prefix ?? `${path.basename(target.abs)}.part`;
    if (prefix.includes("/") || prefix.includes(path.sep) || prefix.includes("..")) {
      return "prefix must be a plain name, not a path";
    }
    const maxParts = input.maxParts ?? 1000;

    // Plan first so an existing part can be refused before anything is written.
    const planned: { name: string; bytes: number; lines?: number }[] = [];
    const fd = openNoFollow("SplitFile", target);
    try {
      if (input.maxBytes !== undefined) {
        const size = fstatSync(fd).size;
        const count = Math.max(1, Math.ceil(size / input.maxBytes));
        if (count > maxParts) {
          return `splitting ${target.rel} at ${input.maxBytes} bytes would make ${count} parts, over the ${maxParts} cap`;
        }
        for (let i = 0; i < count; i++) {
          const bytes = Math.min(input.maxBytes, size - i * input.maxBytes);
          planned.push({ name: partName(prefix, i + 1), bytes });
        }
      } else {
        // Line mode counts RAW BYTES, scanning for 0x0A directly rather than
        // decoding to text first. Decoding would turn any byte sequence that
        // is not valid UTF-8 into a replacement character of a different
        // length, and the write pass below copies byte counts — so a single
        // stray byte would shift every part boundary after it.
        const perPart = input.maxLines as number;
        const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
        let position = 0;
        let lines = 0;
        let partBytes = 0;
        let pendingBytes = 0;
        for (;;) {
          const read = readSync(fd, buffer, 0, CHUNK_BYTES, position);
          if (read <= 0) break;
          position += read;
          for (let i = 0; i < read; i++) {
            pendingBytes += 1;
            if (buffer[i] !== 0x0a) continue;
            lines += 1;
            partBytes += pendingBytes;
            pendingBytes = 0;
            if (lines >= perPart) {
              planned.push({ name: partName(prefix, planned.length + 1), bytes: partBytes, lines });
              partBytes = 0;
              lines = 0;
            }
          }
        }
        // A trailing line with no newline still counts.
        if (pendingBytes > 0) {
          lines += 1;
          partBytes += pendingBytes;
        }
        if (lines > 0) {
          planned.push({ name: partName(prefix, planned.length + 1), bytes: partBytes, lines });
        }
        if (planned.length > maxParts) {
          return `splitting ${target.rel} at ${perPart} lines would make ${planned.length} parts, over the ${maxParts} cap`;
        }
      }
    } finally {
      closeSync(fd);
    }

    const parts = planned.map((part) => ({
      ...part,
      abs: path.join(outDir.real, part.name),
      rel: path.posix.join(outDir.rel === "" ? "." : outDir.rel, part.name),
    }));
    // A part name that is a symlink (dangling or not), a directory or a FIFO
    // is refused whether or not `overwrite` is set, and named as what it is:
    // listing it as an ordinary conflict would invite `overwrite: true`,
    // which on 0.7.0 wrote the part THROUGH the link, outside the workspace.
    for (const part of parts) {
      const leaf = peek(part.abs);
      if (leaf !== undefined && leaf.kind !== "file") {
        return `${part.rel} is a ${leaf.kind}, not a regular file; no part was written`;
      }
    }
    const conflicts = parts.filter((part) => peek(part.abs) !== undefined).map((part) => part.rel);
    if (conflicts.length > 0 && input.overwrite !== true) {
      return json({
        split: false,
        reason: "part files already exist",
        conflicts: conflicts.slice(0, 20),
        hint: "pass overwrite: true to replace them",
      });
    }
    const summary = {
      path: target.rel,
      parts: parts.map((part) => ({
        path: part.rel,
        bytes: part.bytes,
        ...(part.lines !== undefined ? { lines: part.lines } : {}),
      })),
      count: parts.length,
    };
    if (input.dryRun === true) return json({ ...summary, dryRun: true, split: false });

    const root = workspaceRoot();
    const dir = ensureDirContained(root, relArg(outDir));
    if (!dir.ok) return json({ split: false, code: dir.code, reason: dir.reason });
    // Each part goes through `beginAtomicWrite`: a temp made with
    // O_CREAT|O_EXCL|O_NOFOLLOW beside the part, renamed into place. A link
    // swapped in at a part name after the check above is replaced as a name,
    // never written through, and a dangling one never creates its target.
    const written: string[] = [];
    const source = openNoFollow("SplitFile", target);
    try {
      let position = 0;
      for (const part of parts) {
        const begun = beginAtomicWrite(root, part.rel, { overwrite: input.overwrite === true });
        if (!begun.ok) {
          return json({ split: false, code: begun.code, reason: begun.reason, written });
        }
        const { writer } = begun;
        try {
          let remaining = part.bytes;
          const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(remaining, 1)));
          while (remaining > 0) {
            const read = readSync(source, buffer, 0, Math.min(buffer.length, remaining), position);
            if (read <= 0) break;
            writer.write(buffer.subarray(0, read));
            position += read;
            remaining -= read;
          }
        } catch (err) {
          writer.abort();
          throw err;
        }
        const committed = writer.commit();
        if (!committed.ok) {
          return json({ split: false, code: committed.code, reason: committed.reason, written });
        }
        written.push(part.rel);
      }
    } finally {
      closeSync(source);
    }
    return json({ ...summary, dryRun: false, split: true });
  },
});

export const concatFiles: RegisteredTool = buildTool({
  name: "ConcatFiles",
  operativeArgs: [
    { field: "paths", kind: "path", reads: true },
    { field: "destination", kind: "path" },
  ],
  description:
    "Join files, in the order you give them, into one output file, streaming rather than buffering. Use it to reassemble SplitFile parts or to merge shards back into a single artifact.",
  inputSchema: z.object({
    paths: z.array(z.string().min(1)).min(1).max(5000),
    destination: z.string().min(1),
    separator: z
      .string()
      .max(4096)
      .optional()
      .describe("text inserted between files, e.g. a newline"),
    overwrite: z.boolean().optional(),
    dryRun: z.boolean().optional(),
  }),
  destructive: true,
  execute: async (input) => {
    const destination = resolveSafe("ConcatFiles", input.destination);
    const sources: SafePath[] = [];
    for (const raw of input.paths) {
      const source = resolveSafe("ConcatFiles", raw);
      const info = peek(entryOf(source));
      if (info === undefined) return `no such file: ${source.rel}`;
      if (info.kind !== "file") return `${source.rel} is a ${info.kind}, not a regular file`;
      if (source.abs === destination.abs) return "the destination is also one of the sources";
      sources.push(source);
    }
    const separator = input.separator ?? "";
    const bytes =
      sources.reduce((total, source) => total + (peek(entryOf(source))?.size ?? 0), 0) +
      Buffer.byteLength(separator, "utf8") * Math.max(0, sources.length - 1);
    const existing = peek(entryOf(destination));
    if (existing !== undefined && existing.kind !== "file") {
      // Without this, `overwrite: true` onto a directory reaches `openSync`
      // and throws EISDIR out of the tool instead of answering the caller.
      return `${destination.rel} is a ${existing.kind}, not a regular file`;
    }
    if (existing !== undefined && input.overwrite !== true) {
      return json({
        concatenated: false,
        reason: "destination exists",
        destination: destination.rel,
        hint: "pass overwrite: true to replace it",
      });
    }
    const summary = {
      destination: destination.rel,
      sources: sources.map((source) => source.rel),
      bytes,
      size: formatBytes(bytes),
    };
    if (input.dryRun === true) return json({ ...summary, dryRun: true, concatenated: false });

    // Through a temp beside the destination, renamed into place: a link
    // swapped in at the destination after the check above is replaced, never
    // written through, and a half-written join never replaces a good file.
    const begun = beginAtomicWrite(workspaceRoot(), relArg(destination), {
      overwrite: input.overwrite === true,
      createParents: true,
    });
    if (!begun.ok) return json({ concatenated: false, code: begun.code, reason: begun.reason });
    const { writer } = begun;
    const separatorBytes = Buffer.from(separator, "utf8");
    try {
      for (const [index, source] of sources.entries()) {
        if (index > 0 && separatorBytes.length > 0) writer.write(separatorBytes);
        const fd = openNoFollow("ConcatFiles", source);
        try {
          streamFile(fd, (chunk, length) => {
            writer.write(chunk.subarray(0, length));
          });
        } finally {
          closeSync(fd);
        }
      }
    } catch (err) {
      writer.abort();
      throw err;
    }
    const committed = writer.commit();
    if (!committed.ok) {
      return json({ concatenated: false, code: committed.code, reason: committed.reason });
    }
    return json({ ...summary, dryRun: false, concatenated: true });
  },
});

// ---------------------------------------------------------------------------
// archives
// ---------------------------------------------------------------------------

const ARCHIVE_FORMATS = ["tar", "tar.gz", "zip"] as const;

function formatFromName(name: string): ArchiveFormat | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".tar")) return "tar";
  return undefined;
}

/** Read an archive's entry list in-process. Returns a message on failure. */
function inspectArchive(
  toolName: string,
  target: SafePath,
): { format: ArchiveFormat; entries: ArchiveEntry[] } | string {
  const info = peek(entryOf(target));
  if (info === undefined) return `no such file: ${target.rel}`;
  if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not an archive file`;
  let bytes: Buffer;
  try {
    bytes = readWholeFile(toolName, target, MAX_ARCHIVE_BYTES);
  } catch (err) {
    return (err as Error).message;
  }
  const format = detectArchiveFormat(bytes, target.abs);
  if (format === undefined) {
    return `${target.rel} is not a tar, tar.gz or zip archive as far as its bytes and name say`;
  }
  try {
    return { format, entries: readArchiveEntries(bytes, format, MAX_ARCHIVE_BYTES) };
  } catch (err) {
    if (err instanceof ArchiveFormatError) return `${target.rel}: ${err.message}`;
    return `${target.rel}: could not be read as ${format} — ${(err as Error).message}`;
  }
}

/** Declared bytes of an archive's regular-file members, from its own index. */
function declaredBytes(entries: ReadonlyArray<ArchiveEntry>): number {
  let total = 0;
  for (const entry of entries) if (entry.kind === "file") total += entry.size;
  return total;
}

/**
 * `name (fifo)` for a member that would be made as a FIFO, device or
 * socket; nothing for any other.
 */
function describeSpecial(entry: ArchiveEntry): string[] {
  return entry.special === undefined ? [] : [`${entry.name} (${entry.special})`];
}

/** `name -> target (why)`, the form every link refusal takes. */
function describeUnsafeLink(link: UnsafeLink): string {
  return link.linkTarget === ""
    ? `${link.name} (${link.why})`
    : `${link.name} -> ${link.linkTarget} (${link.why})`;
}

export const archiveList: RegisteredTool = buildTool({
  name: "ArchiveList",
  description:
    "List a tar, tar.gz or zip archive's members with their sizes and kinds, and flag any whose path or link would escape a destination. Use it before extracting anything you did not build yourself — the entry names come from the archive's own index, read in this process, not from another program's printed listing.",
  inputSchema: z.object({
    path: z.string().min(1),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20_000)
      .optional()
      .describe("members to return (default 500)"),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("ArchiveList", input.path);
    const read = inspectArchive("ArchiveList", target);
    if (typeof read === "string") return read;
    const sorted = [...read.entries].sort((a, b) => compareStrings(a.name, b.name));
    const unsafe = sorted.filter((entry) => archiveEntryEscapes(entry.name)).map((e) => e.name);
    const unsafeLinks = unsafeArchiveLinks(sorted).map(describeUnsafeLink);
    const special = sorted.flatMap(describeSpecial);
    const limit = input.limit ?? 500;
    return json({
      path: target.rel,
      format: read.format,
      count: sorted.length,
      // Declared by the archive's index. For a zip it is a claim: ArchiveExtract
      // measures what was really written before it accepts anything.
      totalBytes: declaredBytes(sorted),
      truncated: sorted.length > limit,
      unsafeEntries: unsafe.slice(0, 50),
      unsafeLinks: unsafeLinks.slice(0, 50),
      // FIFOs, devices and sockets: ArchiveExtract refuses an archive that has any.
      ...(special.length > 0 ? { specialEntries: special.slice(0, 50) } : {}),
      entries: sorted.slice(0, limit).map((entry) => ({
        name: entry.name,
        kind: entry.kind,
        size: entry.size,
        ...(entry.linkTarget !== undefined ? { linkTarget: entry.linkTarget } : {}),
        ...(entry.special !== undefined ? { special: entry.special } : {}),
      })),
    });
  },
});

const timeoutField = z
  .number()
  .int()
  .min(1000)
  .max(MAX_PROCESS_TIMEOUT_MS)
  .optional()
  .describe(`milliseconds before the archiver is killed (default ${DEFAULT_PROCESS_TIMEOUT_MS})`);

export const archiveCreate: RegisteredTool = buildTool({
  name: "ArchiveCreate",
  operativeArgs: [
    { field: "source", kind: "path", beneath: "all", reads: true },
    { field: "output", kind: "path" },
  ],
  description:
    "Pack a file or directory into a tar, tar.gz or zip archive, then read the result back to report what it contains. Use it to bundle build output or a working directory; the format comes from the output name unless you say otherwise.",
  inputSchema: z.object({
    source: z.string().min(1),
    output: z.string().min(1).describe("archive path; its extension picks the format"),
    format: z.enum(ARCHIVE_FORMATS).optional(),
    overwrite: z.boolean().optional(),
    timeout: timeoutField,
  }),
  // Shells out to `tar` or `zip`, so it crosses a process boundary and says so.
  destructive: true,
  scope: "external",
  ioCapability: "process",
  execute: async (input, ctx) => {
    const source = resolveSafe("ArchiveCreate", input.source);
    const output = resolveSafe("ArchiveCreate", input.output);
    const info = peek(source.abs);
    if (info === undefined) return `no such path: ${source.rel}`;
    const format = input.format ?? formatFromName(output.abs);
    if (format === undefined) {
      return `cannot tell the archive format from "${output.rel}" — end it in .tar, .tar.gz, .tgz or .zip, or pass format`;
    }
    if (info.kind === "dir" && isInside(source.abs, output.abs)) {
      return `the archive would be written inside the directory being archived (${output.rel}) — put it somewhere else`;
    }
    const outputInfo = peek(output.abs);
    if (outputInfo !== undefined && outputInfo.kind !== "file") {
      // `rmSync(..., { force: true })` below is non-recursive, so a directory
      // here would throw out of the tool instead of answering the caller.
      return `${output.rel} is a ${outputInfo.kind}, not an archive file this tool may replace`;
    }
    if (outputInfo !== undefined && input.overwrite !== true) {
      return json({
        created: false,
        reason: "output exists",
        output: output.rel,
        hint: "pass overwrite: true to replace it",
      });
    }
    mkdirSync(path.dirname(output.abs), { recursive: true });
    if (peek(output.abs) !== undefined) rmSync(output.abs, { force: true });

    const parent = path.dirname(source.abs);
    const name = path.basename(source.abs);
    // `--` ends the option list. Nothing here is a shell string — every
    // argument is an argv element — but `name` is the basename of a
    // caller-supplied path, and a directory called `-x` or `-FS` is an
    // OPTION to both `tar` and `zip`, not a member to pack. Without the
    // separator `zip -r -X out.zip -x` fails as a malformed exclude, and a
    // better-chosen name would have changed what the archiver did.
    const argv =
      format === "zip"
        ? // -X drops the extra attribute blocks (uid/gid, resource forks), which
          // are host state rather than content; -r recurses; -q stays quiet.
          // -y stores a symlink AS a link, as tar does. Without it zip follows
          // the link: a file link packed the outside file's bytes, and a
          // directory link (`dirlink -> ~/.ssh`) made it recurse into and
          // pack the whole outside directory.
          ["zip", "-q", "-r", "-X", "-y", output.abs, "--", name]
        : format === "tar.gz"
          ? ["tar", "-c", "-z", "-f", output.abs, "-C", parent, "--", name]
          : ["tar", "-c", "-f", output.abs, "-C", parent, "--", name];
    const result = await runProcess(argv, {
      agentTool: "ArchiveCreate",
      cwd: format === "zip" ? parent : workspaceRoot(),
      timeoutMs: input.timeout ?? DEFAULT_PROCESS_TIMEOUT_MS,
      ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    if (result.code !== 0 || result.missing) {
      return `could not create ${output.rel}: ${describeFailure(argv, result)}`;
    }
    const read = inspectArchive("ArchiveCreate", resolveSafe("ArchiveCreate", output.rel));
    const size = peek(output.abs)?.size ?? 0;
    // Links are stored as links in every format. One that leads outside the
    // archive's own tree is harmless here, but ArchiveExtract will refuse the
    // archive for it, so the caller hears about it now.
    const linksLeaving =
      typeof read === "string" ? [] : unsafeArchiveLinks(read.entries).map(describeUnsafeLink);
    return json({
      created: true,
      output: output.rel,
      format,
      bytes: size,
      size: formatBytes(size),
      entries: typeof read === "string" ? null : read.entries.length,
      ...(typeof read === "string" ? { verifyNote: read } : {}),
      ...(linksLeaving.length > 0
        ? {
            linksLeavingArchive: linksLeaving.slice(0, 50),
            linksNote:
              "these symlinks were stored as links; they lead outside the archived tree, so ArchiveExtract will refuse to extract this archive",
          }
        : {}),
    });
  },
});

/** The staging directory an extraction lands in before anything is accepted. */
const STAGING_NAME = ".crewhaus-extract";

/**
 * Default cap on the bytes an extraction may write: eight times the largest
 * archive this tool reads. tar and tar.gz are already bounded by that read
 * (their content is parsed in memory); a zip is not, since deflate reaches
 * about 1000:1.
 */
const DEFAULT_EXTRACT_BYTES = 8 * MAX_ARCHIVE_BYTES;
/** The most a caller may raise `maxBytes` to. */
const MAX_EXTRACT_BYTES = 16 * 1024 * 1024 * 1024;

let extractCommandForTest:
  | ((argv: ReadonlyArray<string>, staging: string) => string[] | undefined)
  | undefined;

/**
 * Test seam: rewrite the extractor's argv, so a test can stand in for an
 * extractor that reads the archive differently from this tool's own index
 * (writes a name it does not list, links a file from outside) and prove the
 * post-extraction gate catches it. Pass `undefined` to restore.
 */
export function _setExtractCommandForTest(
  fn: ((argv: ReadonlyArray<string>, staging: string) => string[] | undefined) | undefined,
): void {
  extractCommandForTest = fn;
}

export const archiveExtract: RegisteredTool = buildTool({
  name: "ArchiveExtract",
  operativeArgs: [
    { field: "archive", kind: "path", reads: true },
    { field: "destination", kind: "path", beneath: "all" },
  ],
  description:
    "Extract a tar, tar.gz or zip archive into a destination inside the workspace, refusing any member that would escape it. Use `dryRun` to see the member list, the total size and the verdict first; extraction happens into a staging directory and is only accepted once nothing has escaped and no more than `maxBytes` was written.",
  inputSchema: z.object({
    archive: z.string().min(1),
    destination: z.string().min(1),
    overwrite: z.boolean().optional().describe("replace top-level entries that already exist"),
    dryRun: z.boolean().optional(),
    maxEntries: z.number().int().min(1).max(200_000).optional().describe("default 20000"),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(MAX_EXTRACT_BYTES)
      .optional()
      .describe(
        `most bytes of file content the extraction may write (default ${formatBytes(DEFAULT_EXTRACT_BYTES)})`,
      ),
    timeout: timeoutField,
  }),
  destructive: true,
  scope: "external",
  ioCapability: "process",
  execute: async (input, ctx) => {
    const archive = resolveSafe("ArchiveExtract", input.archive);
    const destination = resolveSafe("ArchiveExtract", input.destination);
    const destinationInfo = peek(entryOf(destination));
    if (destinationInfo !== undefined && destinationInfo.kind !== "dir") {
      return `${destination.rel} is a ${destinationInfo.kind}, not a directory to extract into`;
    }
    const read = inspectArchive("ArchiveExtract", archive);
    if (typeof read === "string") return read;
    const { format, entries } = read;
    const maxEntries = input.maxEntries ?? 20_000;
    if (entries.length > maxEntries) {
      return `${archive.rel} holds ${entries.length} members, over the ${maxEntries} cap`;
    }
    const maxBytes = input.maxBytes ?? DEFAULT_EXTRACT_BYTES;
    const totalBytes = declaredBytes(entries);

    // ZIP-SLIP GATE. Every member name is checked against the destination
    // BEFORE the extractor runs, using the archive's own index rather than a
    // printed listing. A member with a `..` segment, an absolute path or a
    // drive prefix is refused, and so is a link member that leads out of the
    // destination once extracted: resolved over the archive's own tree, one
    // component at a time, so a chain through another link member is seen
    // (`x -> a/b/y/../f` with `a/b/y -> ../..`).
    const refusals: string[] = [];
    for (const entry of entries) {
      if (archiveEntryEscapes(entry.name)) {
        refusals.push(`${entry.name} (path escapes the destination)`);
        continue;
      }
      const landing = path.resolve(destination.abs, entry.name);
      if (!isInside(destination.abs, landing)) {
        refusals.push(`${entry.name} (resolves outside the destination)`);
        continue;
      }
      if ((memberComponents(entry.name)[0] ?? "") === STAGING_NAME) {
        // The staging directory lives at `<destination>/<STAGING_NAME>`, so a
        // member of that name would be promoted onto the directory it is
        // being promoted out of — which fails mid-loop and takes the rest of
        // the extraction down with it.
        refusals.push(
          `${entry.name} (collides with the staging directory this tool extracts into)`,
        );
      }
    }
    for (const link of unsafeArchiveLinks(entries)) refusals.push(describeUnsafeLink(link));
    // A FIFO, device or socket member: tar makes a FIFO without privilege,
    // and the next tool to open it (a table reader on `data.csv`) blocks
    // until a writer appears. Refused here, so ArchiveList and dryRun show
    // it, and again in the staged tree below in case an extractor makes one
    // the index did not describe.
    const special = entries.flatMap(describeSpecial);
    if (refusals.length > 0 || special.length > 0) {
      const all = [
        ...refusals,
        ...special.map((s) => `${s}: only files, directories and links are extracted`),
      ];
      return json({
        extracted: false,
        reason: "unsafe archive",
        archive: archive.rel,
        detail:
          refusals.length > 0
            ? "one or more members would be written outside the destination; nothing was extracted"
            : "one or more members are FIFOs, devices or sockets, which are never extracted; nothing was extracted",
        refused: all.slice(0, 50),
        refusedCount: all.length,
      });
    }
    if (totalBytes > maxBytes) {
      return json({
        extracted: false,
        reason: "too large",
        archive: archive.rel,
        totalBytes,
        maxBytes,
        detail: `the archive declares ${formatBytes(totalBytes)} of content, over the ${formatBytes(maxBytes)} limit; pass a larger maxBytes to extract it`,
      });
    }

    // Top-level names from normalized components: a tar made with
    // `tar -C dir .` names its members `./a`, and taking the text before the
    // first `/` gave "." — no top-level names at all, so no conflicts were
    // reported and existing entries were replaced without `overwrite`.
    const topLevel = [...new Set(entries.map((entry) => memberComponents(entry.name)[0] ?? ""))]
      .filter((name) => name !== "")
      .sort(compareStrings);
    const conflicts = topLevel.filter(
      (name) => peek(path.join(destination.real, name)) !== undefined,
    );
    // Each top-level member is promoted onto `<destination>/<name>`, merged
    // or (with overwrite) replacing what is there: one that is, or holds, a
    // runtime-state root would write into the run's own record or remove it.
    const roots = protectedRootsOf(ctx);
    if (roots.length > 0) {
      const kept = keptPlaces(roots);
      const into = destination.rel === "" ? "." : destination.rel;
      const members = topLevel.map((name) => ({
        name,
        at: kept.placed(path.join(destination.abs, name)),
      }));
      const lost = members.find(({ at }) => !at.known);
      if (lost !== undefined) {
        const what = `extracting ${archive.rel} (its ${lost.name}) into ${into}`;
        return unplacedRefusal("ArchiveExtract", what, lost.at.abs);
      }
      const heldWhole = kept.holding(destination.abs);
      const reached = members.flatMap(({ name, at }) => {
        const root = kept.beneath(at);
        return root === undefined ? [] : [{ name, root }];
      });
      const reaching = [
        ...(heldWhole !== undefined ? ["."] : []),
        ...reached.map(({ name }) => name),
      ];
      if (reaching.length > 0) {
        return protectedWriteRefusal(
          "ArchiveExtract",
          `extracting ${archive.rel} (its ${reaching.join(", ")}) into ${destination.rel === "" ? "." : destination.rel}`,
          heldWhole ?? reached[0]?.root,
          roots,
        );
      }
      // A repository's git directory may lie at any depth, so every member is
      // read, with the destination in front: `config` extracted to `.git` has
      // no such name of its own. Refused in every mode, as the floor cannot see
      // a member's name.
      const member = landsInGitDirectory(destination.abs)
        ? (entries[0]?.name ?? ".")
        : entries.find((entry) => namesGitDirectory(path.posix.join(destination.rel, entry.name)))
            ?.name;
      if (member !== undefined) {
        return gitDirectoryWriteRefusal(
          "ArchiveExtract",
          `extracting ${archive.rel} (its ${member}) into ${destination.rel === "" ? "." : destination.rel}`,
        );
      }
    }

    const summary = {
      archive: archive.rel,
      destination: destination.rel,
      format,
      members: entries.length,
      totalBytes,
      topLevel,
    };
    if (input.dryRun === true) {
      return json({ ...summary, dryRun: true, extracted: false, wouldOverwrite: conflicts });
    }
    if (conflicts.length > 0 && input.overwrite !== true) {
      return json({
        ...summary,
        extracted: false,
        reason: "destination entries exist",
        conflicts,
        hint: "pass overwrite: true to replace them",
      });
    }

    const made = ensureDirContained(workspaceRoot(), relArg(destination));
    if (!made.ok) return json({ extracted: false, code: made.code, reason: made.reason });
    const staging = path.join(destination.real, STAGING_NAME);
    if (peek(staging) !== undefined) {
      return `${path.posix.join(destination.rel === "" ? "." : destination.rel, STAGING_NAME)} already exists — remove it, it is left over from an interrupted extraction`;
    }
    mkdirSync(staging);

    const argv =
      format === "zip"
        ? ["unzip", "-qq", "-o", archive.abs, "-d", staging]
        : format === "tar.gz"
          ? ["tar", "-x", "-z", "-f", archive.abs, "-C", staging]
          : ["tar", "-x", "-f", archive.abs, "-C", staging];
    const command = extractCommandForTest?.(argv, staging) ?? argv;
    // A zip's declared sizes are not what unzip writes, so the staging tree
    // is watched while it grows and the extractor is killed once it passes
    // the cap, rather than being left to fill the disk until its timeout.
    const watch = watchTreeSize(staging, maxBytes);
    const signal =
      ctx?.signal !== undefined ? AbortSignal.any([ctx.signal, watch.signal]) : watch.signal;
    let result: Awaited<ReturnType<typeof runProcess>>;
    try {
      result = await runProcess(command, {
        agentTool: "ArchiveExtract",
        cwd: workspaceRoot(),
        timeoutMs: input.timeout ?? DEFAULT_PROCESS_TIMEOUT_MS,
        signal,
      });
    } finally {
      watch.stop();
    }
    const tooLarge = (written: string): string =>
      json({
        extracted: false,
        reason: "too large",
        archive: archive.rel,
        totalBytes,
        maxBytes,
        detail: `${written}; the extracted tree was discarded`,
      });
    if (watch.exceeded()) {
      rmSync(staging, { recursive: true, force: true });
      return tooLarge(
        `the extractor wrote more than ${formatBytes(maxBytes)} and was stopped (the archive declares ${formatBytes(totalBytes)})`,
      );
    }
    if (result.code !== 0 || result.missing) {
      rmSync(staging, { recursive: true, force: true });
      return `could not extract ${archive.rel}: ${describeFailure(argv, result)}`;
    }

    // Second gate, after the extractor has had its say: the staged tree is
    // what gets promoted, so it is what is checked. A link that leads out of
    // it, a file hard-linked from outside it, content beyond the cap or
    // beyond what the index declared, a top-level name the index did not list,
    // or a name inside a repository's git directory means something got past
    // the first gate, and nothing is accepted.
    // An INCOMPLETE scan is refused on the same terms — a gate that could not
    // read part of the tree has not cleared it.
    const scan = scanStagedTree(staging);
    // A set, not a scan of the list per name: an archive of n top-level names
    // made n² comparisons here, 2e10 at the 200,000-member cap.
    const listed = new Set(topLevel);
    const unlisted = readdirSorted(staging).filter((name) => !listed.has(name));
    const understated = format === "zip" && scan.bytes > totalBytes;
    if (
      scan.escaping.length > 0 ||
      scan.linkedOut.length > 0 ||
      scan.special.length > 0 ||
      scan.incomplete ||
      unlisted.length > 0
    ) {
      rmSync(staging, { recursive: true, force: true });
      return json({
        extracted: false,
        reason: "unsafe archive",
        archive: archive.rel,
        detail:
          scan.escaping.length > 0
            ? "the extracted tree contains symlinks pointing outside it; it was discarded"
            : scan.linkedOut.length > 0
              ? "the extracted tree contains files hard-linked to something outside it; it was discarded"
              : scan.special.length > 0
                ? "the extracted tree contains FIFOs, devices or sockets, which are never extracted; it was discarded"
                : unlisted.length > 0
                  ? "the extractor produced top-level entries the archive's index does not list; it was discarded"
                  : "the extracted tree could not be fully checked; it was discarded",
        refused: [...scan.escaping, ...scan.linkedOut, ...scan.special, ...unlisted].slice(0, 50),
      });
    }
    // The index was read for these names at the first gate, with the destination
    // in front, and a destination with such a name stopped there. What the
    // extractor wrote is read here, at any depth.
    const gitNamed = roots.length > 0 ? scan.gitNamed[0] : undefined;
    if (gitNamed !== undefined) {
      rmSync(staging, { recursive: true, force: true });
      return gitDirectoryWriteRefusal(
        "ArchiveExtract",
        `extracting ${archive.rel} (its ${gitNamed}) into ${destination.rel === "" ? "." : destination.rel}`,
      );
    }
    if (scan.bytes > maxBytes || understated) {
      rmSync(staging, { recursive: true, force: true });
      return tooLarge(
        understated
          ? `the archive declares ${formatBytes(totalBytes)} but extracted to ${formatBytes(scan.bytes)}, so its index understates its content`
          : `the extraction wrote ${formatBytes(scan.bytes)}, over the ${formatBytes(maxBytes)} limit`,
      );
    }

    const moved: string[] = [];
    try {
      for (const name of readdirSorted(staging)) {
        const from = path.join(staging, name);
        const to = path.join(destination.real, name);
        if (peek(to) !== undefined) rmSync(to, { recursive: true, force: true });
        renameSync(from, to);
        moved.push(name);
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return json({ ...summary, dryRun: false, extracted: true, bytes: scan.bytes, entries: moved });
  },
});

/**
 * A directory's children, sorted with plain string comparison.
 *
 * A plain readdir, not `walkTree`: the walker omits `.git`, so promoting a
 * staged extraction with it would silently drop a `.git` directory the
 * archive contained — reporting `extracted: true` while deleting the member
 * along with the staging directory.
 */
function readdirSorted(dir: string): string[] {
  return readdirSync(dir).sort(compareStrings);
}

// ---------------------------------------------------------------------------
// markdown front matter
// ---------------------------------------------------------------------------

const FRONTMATTER_SUBSET =
  "The YAML subset is deliberate: top-level keys only, whose values are strings, numbers, booleans, null or a flat list of those. Anything else (nested maps, block scalars, anchors) is refused rather than guessed at.";

export const frontmatterRead: RegisteredTool = buildTool({
  name: "FrontmatterRead",
  description: `Read the YAML front matter from a markdown file and return it as structured data. Use it to get a document's tags, title or status without reading the document. ${FRONTMATTER_SUBSET}`,
  inputSchema: z.object({
    path: z.string().min(1),
    includeBody: z.boolean().optional().describe("also return the document body"),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("FrontmatterRead", input.path);
    const info = peek(entryOf(target));
    if (info === undefined) return `no such file: ${target.rel}`;
    if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not a regular file`;
    let text: string;
    try {
      text = readWholeFile("FrontmatterRead", target, MAX_WHOLE_FILE_BYTES).toString("utf8");
    } catch (err) {
      return (err as Error).message;
    }
    const split = splitFrontmatter(text);
    if (!split.found) {
      return json({ path: target.rel, hasFrontmatter: false, bodyChars: text.length });
    }
    let data: FrontmatterData;
    try {
      data = parseFrontmatter(split.yaml);
    } catch (err) {
      if (err instanceof FrontmatterError) return `${target.rel}: ${err.message}`;
      throw err;
    }
    return json({
      path: target.rel,
      hasFrontmatter: true,
      keys: Object.keys(data).sort(),
      data,
      bodyChars: split.body.length,
      ...(input.includeBody === true ? { body: split.body } : {}),
    });
  },
});

const frontmatterScalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/**
 * A key FrontmatterWrite may set: one the subset can read back. A key with a
 * space or a colon was written verbatim and left a block FrontmatterRead then
 * refused. `__proto__` is refused by name: the input parser builds a plain
 * object, where that key sets the prototype and silently disappears, so the
 * call reported `written: true` without it. Removing one (`removeKeys`)
 * still works.
 */
const frontmatterKey = z
  .string()
  .regex(
    FRONTMATTER_KEY,
    "a front matter key is letters, digits and _ . - (starting with a letter, digit or _)",
  )
  .refine((key) => key !== "__proto__", {
    message: 'the key "__proto__" cannot be set through this tool',
  });

export const frontmatterWrite: RegisteredTool = buildTool({
  name: "FrontmatterWrite",
  operativeArgs: [{ field: "path", kind: "path" }],
  description: `Set or remove keys in a markdown file's YAML front matter, leaving the body untouched. Use it to update a document's status or tags without rewriting the file by hand; existing keys keep their position and new ones are appended in sorted order. ${FRONTMATTER_SUBSET}`,
  inputSchema: z.object({
    path: z.string().min(1),
    data: z
      .record(frontmatterKey, z.union([frontmatterScalar, z.array(frontmatterScalar).max(1000)]))
      .describe("keys to set"),
    removeKeys: z.array(z.string().min(1)).max(200).optional(),
    merge: z
      .boolean()
      .optional()
      .describe("keep existing keys (default true); false replaces the block"),
    dryRun: z.boolean().optional(),
  }),
  destructive: true,
  execute: async (input) => {
    const target = resolveSafe("FrontmatterWrite", input.path);
    const info = peek(entryOf(target));
    if (info !== undefined && info.kind !== "file") {
      return `${target.rel} is a ${info.kind}, not a regular file`;
    }
    let text = "";
    if (info !== undefined) {
      try {
        text = readWholeFile("FrontmatterWrite", target, MAX_WHOLE_FILE_BYTES).toString("utf8");
      } catch (err) {
        return (err as Error).message;
      }
    }
    const split = splitFrontmatter(text);
    let existing: FrontmatterData = {};
    let keyOrder: string[] = [];
    if (split.found) {
      try {
        existing = parseFrontmatter(split.yaml);
      } catch (err) {
        if (err instanceof FrontmatterError) {
          return `${target.rel}: ${err.message} — fix or remove the front matter before writing to it`;
        }
        throw err;
      }
      keyOrder = Object.keys(existing);
    }
    const merged: FrontmatterData =
      input.merge === false ? {} : ({ ...existing } as FrontmatterData);
    for (const [key, value] of Object.entries(input.data)) {
      merged[key] = value as FrontmatterValue;
    }
    for (const key of input.removeKeys ?? []) delete merged[key];

    let yaml: string;
    try {
      yaml = serializeFrontmatter(merged, keyOrder);
    } catch (err) {
      if (err instanceof FrontmatterError) return `${target.rel}: ${err.message}`;
      throw err;
    }
    const next = renderDocument(yaml, split.body, split.eol);
    const summary = {
      path: target.rel,
      keys: Object.keys(merged).sort(),
      frontmatter: yaml,
      changed: next !== text,
    };
    if (input.dryRun === true) return json({ ...summary, dryRun: true, written: false });
    if (next === text) return json({ ...summary, dryRun: false, written: false });
    const refused = writeAtomic(target, next, { createParents: true });
    if (refused !== undefined) return refused;
    return json({ ...summary, dryRun: false, written: true });
  },
});

// ---------------------------------------------------------------------------
// Jupyter notebooks
// ---------------------------------------------------------------------------

export const notebookRead: RegisteredTool = buildTool({
  name: "NotebookRead",
  description:
    "Read a Jupyter .ipynb file as a list of cells with their sources and, optionally, their outputs. Use it instead of reading the raw JSON: images and other binary outputs are reported by type and size rather than pasted in as base64.",
  inputSchema: z.object({
    path: z.string().min(1),
    startCell: z.number().int().min(0).optional(),
    maxCells: z.number().int().min(1).max(1000).optional().describe("default 50"),
    cellType: z
      .enum(["code", "markdown", "raw"])
      .optional()
      .describe("return only cells of this type"),
    includeOutputs: z.boolean().optional().describe("default true"),
    maxOutputChars: z
      .number()
      .int()
      .min(0)
      .max(100_000)
      .optional()
      .describe("per output (default 2000)"),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const target = resolveSafe("NotebookRead", input.path);
    const info = peek(entryOf(target));
    if (info === undefined) return `no such file: ${target.rel}`;
    if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not a regular file`;
    let notebook: ReturnType<typeof parseNotebook>;
    try {
      const text = readWholeFile("NotebookRead", target, MAX_WHOLE_FILE_BYTES).toString("utf8");
      notebook = parseNotebook(text);
    } catch (err) {
      if (err instanceof NotebookError) return `${target.rel}: ${err.message}`;
      return (err as Error).message;
    }
    const start = input.startCell ?? 0;
    const maxCells = input.maxCells ?? 50;
    const maxOutputChars = input.maxOutputChars ?? 2000;
    const selected = notebook.cells
      .map((cell, index) => ({ cell, index }))
      .filter(
        ({ cell, index }) =>
          index >= start && (input.cellType === undefined || cell.cell_type === input.cellType),
      )
      .slice(0, maxCells);
    return json({
      path: target.rel,
      nbformat: notebook.nbformat ?? null,
      totalCells: notebook.cells.length,
      returned: selected.length,
      truncated: start + selected.length < notebook.cells.length,
      cells: selected.map(({ cell, index }) => ({
        index,
        type: cell.cell_type,
        source: cellSource(cell),
        ...(input.includeOutputs !== false && Array.isArray(cell.outputs) && cell.outputs.length > 0
          ? { outputs: summarizeOutputs(cell.outputs, maxOutputChars) }
          : {}),
      })),
    });
  },
});

export const notebookEdit: RegisteredTool = buildTool({
  name: "NotebookEdit",
  operativeArgs: [{ field: "path", kind: "path" }],
  description:
    "Replace, insert or delete one cell in a Jupyter .ipynb file, rewriting it the way Jupyter would. Use it rather than editing the JSON by hand; replacing a code cell's source also clears its stale outputs and execution count.",
  inputSchema: z.object({
    path: z.string().min(1),
    mode: z.enum(["replace", "insert", "delete"]),
    index: z
      .number()
      .int()
      .min(0)
      .describe("0-based cell index; for insert, the position to insert at"),
    source: z.string().optional().describe("new cell source; required for replace and insert"),
    cellType: z
      .enum(["code", "markdown", "raw"])
      .optional()
      .describe("for insert (default 'code')"),
    dryRun: z.boolean().optional(),
  }),
  destructive: true,
  execute: async (input) => {
    const target = resolveSafe("NotebookEdit", input.path);
    const info = peek(entryOf(target));
    if (info === undefined) return `no such file: ${target.rel}`;
    if (info.kind !== "file") return `${target.rel} is a ${info.kind}, not a regular file`;
    if (input.mode !== "delete" && input.source === undefined) {
      return `mode "${input.mode}" needs a source`;
    }
    let notebook: ReturnType<typeof parseNotebook>;
    let original: string;
    try {
      original = readWholeFile("NotebookEdit", target, MAX_WHOLE_FILE_BYTES).toString("utf8");
      notebook = parseNotebook(original);
    } catch (err) {
      if (err instanceof NotebookError) return `${target.rel}: ${err.message}`;
      return (err as Error).message;
    }
    let updated: ReturnType<typeof applyNotebookEdit>;
    try {
      updated = applyNotebookEdit(
        notebook,
        input.mode === "delete"
          ? { mode: "delete", index: input.index }
          : input.mode === "replace"
            ? { mode: "replace", index: input.index, source: input.source as string }
            : {
                mode: "insert",
                index: input.index,
                cellType: input.cellType ?? "code",
                source: input.source as string,
              },
      );
    } catch (err) {
      if (err instanceof NotebookError) return `${target.rel}: ${err.message}`;
      throw err;
    }
    const next = serializeNotebook(updated);
    const summary = {
      path: target.rel,
      mode: input.mode,
      index: input.index,
      totalCells: updated.cells.length,
      changed: next !== original,
    };
    if (input.dryRun === true) return json({ ...summary, dryRun: true, written: false });
    const refused = writeAtomic(target, next, { createParents: false });
    if (refused !== undefined) return refused;
    return json({ ...summary, dryRun: false, written: true });
  },
});

/**
 * Every tool this package registers, in the order a catalog should list them.
 */
export const FSX_TOOLS: ReadonlyArray<RegisteredTool> = Object.freeze([
  archiveCreate,
  archiveExtract,
  archiveList,
  concatFiles,
  copyPath,
  diskUsage,
  fileHash,
  findFiles,
  frontmatterRead,
  frontmatterWrite,
  makeDirectory,
  movePath,
  notebookEdit,
  notebookRead,
  readLines,
  removePath,
  splitFile,
  stat,
  tailFile,
  tempDir,
  tree,
  touchFile,
]);

export { ToolPermissionError } from "./paths";
/**
 * The package's glob matcher, for other tool packages that match paths:
 * segment-aware and linear, where a pattern compiled to a RegExp backtracks.
 */
export { compileGlob, matchGlob } from "./lib/glob";
