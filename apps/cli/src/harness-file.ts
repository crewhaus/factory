/**
 * The one way the commands that keep what a harness learned (its lessons, its few-shot
 * pool, its advice, its priors) read and write a file of that harness.
 *
 * A file is named by the folder it has to stay in and its place below that folder
 * ({@link harnessFile}). What is read or written there is a regular file inside that
 * folder: a link at its name, a special file, and a folder on the way that leads out are
 * refused with the reason, and nothing is waited for. A link to a folder that stays
 * inside is followed.
 */
import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CrewhausError } from "@crewhaus/errors";
import {
  type WriteResult,
  ensureDirContained,
  openForReadSync,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";

export type HarnessFile = {
  /** The folder the file stays in. */
  readonly root: string;
  /** Its place below `root`. */
  readonly rel: string;
  /** Its path as a message shows it. */
  readonly shown: string;
};

/** Most bytes read of such a file, unless its command says otherwise. */
export const HARNESS_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** The same for the logs a harness keeps of its runs. */
export const HARNESS_LOG_MAX_BYTES = 64 * 1024 * 1024;

/** The mode of a new file that Home reads, also where it runs as another user of the computer. */
export const SHARED_FILE_MODE = 0o666;

/** What {@link readHarnessFile} found: no file, its whole text, or why it is not read. */
export type HarnessFileRead = "absent" | { readonly text: string } | { readonly refused: string };

/** A file of the harness that is not read or written, with the reason. */
export class HarnessFileError extends CrewhausError {
  override readonly name = "HarnessFileError";
  constructor(message: string) {
    super("config", message);
  }
}

/** `child` as a place below `folder`, or `undefined` when it is the folder itself or outside it. */
function below(folder: string, child: string): string | undefined {
  const rel = relative(resolve(folder), resolve(child));
  const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  return inside ? rel : undefined;
}

/** The folder `path` names, links resolved, or `undefined` when nothing is there. */
function realOf(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/**
 * The place below the harness of a file that a person named, whichever way they wrote the
 * harness's own folder (a link to it, `/tmp` on macOS), or `undefined` when it is elsewhere.
 * Only the way to the harness is resolved: a link behind it stays in the place, for the read
 * or the write to judge.
 */
function placeIn(harnessDir: string, named: string): string | undefined {
  const written = below(harnessDir, named);
  const harness = realOf(harnessDir);
  if (written !== undefined || harness === undefined) return written;
  const path = resolve(named);
  const folders: string[] = [];
  for (let at = dirname(path); ; at = dirname(at)) {
    folders.push(at);
    if (at === dirname(at)) break;
  }
  // From the top: the first folder on the way that is the harness, or one in it.
  for (const folder of folders.reverse()) {
    const real = realOf(folder);
    if (real === undefined) return undefined;
    const rest = relative(folder, path);
    if (real === harness) return rest;
    const inside = below(harness, real);
    if (inside !== undefined) return join(inside, rest);
  }
  return undefined;
}

/**
 * The file at `rel` of the harness in `harnessDir`, or the one a person named with `-o`:
 * `out` is that file, or `{ folder }` the folder it goes into under its own name. Where
 * what was named lies inside the harness, by whatever name of its folder, the harness is
 * the root. Elsewhere the folder that holds the file is, so `-o` writes where a person says.
 */
export function harnessFile(
  harnessDir: string,
  rel: string,
  out?: string | { readonly folder: string },
): HarnessFile {
  if (out === undefined) return { root: harnessDir, rel, shown: join(harnessDir, rel) };
  const shown = typeof out === "string" ? out : join(out.folder, basename(rel));
  const inside = placeIn(harnessDir, shown);
  return inside !== undefined
    ? { root: harnessDir, rel: inside, shown }
    : { root: dirname(resolve(shown)), rel: basename(resolve(shown)), shown };
}

/** The whole text of `at`. Only a name that is not there is `"absent"`. */
export function readHarnessFile(
  at: HarnessFile,
  maxBytes: number = HARNESS_FILE_MAX_BYTES,
): HarnessFileRead {
  const read = openForReadSync(at.root, at.rel, { maxBytes, followLeafSymlink: false });
  if (!read.ok) return read.code === "not-found" ? "absent" : { refused: read.reason };
  // A part of a file is never taken for the file: what is written back would lose the rest.
  if (read.truncated) {
    const limit = `${maxBytes / (1024 * 1024)} MiB`;
    return { refused: `${JSON.stringify(at.rel)} is larger than ${limit}` };
  }
  return { text: read.text };
}

/** Make the root when it isn't there yet: what lies below it is made by the write. */
function makeRoot(at: HarnessFile, mode?: number): string | undefined {
  try {
    mkdirSync(at.root, { recursive: true, ...(mode === undefined ? {} : { mode }) });
    return undefined;
  } catch (err) {
    return `could not create ${JSON.stringify(at.root)}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Make the folder that holds `at`, each missing one with `mode`. Answers why it could not. */
export function makeHarnessFolder(at: HarnessFile, mode: number): string | undefined {
  const failed = makeRoot(at, mode);
  if (failed !== undefined) return failed;
  const folder = dirname(at.rel);
  if (folder === ".") return undefined;
  const made = ensureDirContained(at.root, folder, { mode });
  return made.ok ? undefined : made.reason;
}

/**
 * Put `text` at `at`, whole or not at all. A new file gets `mode`; one that is there
 * keeps its own permissions. Answers why it was not written, `undefined` when it was.
 */
export function writeHarnessFile(at: HarnessFile, text: string, mode = 0o600): string | undefined {
  const written = put(at, text, mode);
  return typeof written === "string" ? written : undefined;
}

/**
 * {@link writeHarnessFile} for a file that is its owner's alone (the facts a harness
 * remembers, its learned history): one that is there ends at `0600` too.
 */
export function rewritePrivateFile(at: HarnessFile, text: string): string | undefined {
  const written = put(at, text, 0o600);
  if (typeof written === "string") return written;
  if ((written.mode & 0o777) === 0o600 || process.platform === "win32") return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(written.real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (fstatSync(fd).isFile()) fchmodSync(fd, 0o600);
    return undefined;
  } catch (err) {
    return `${JSON.stringify(at.rel)} is written, but not made private: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function put(
  at: HarnessFile,
  text: string,
  mode: number,
): Extract<WriteResult, { ok: true }> | string {
  const failed = makeRoot(at);
  if (failed !== undefined) return failed;
  const written = writeFileSafe(at.root, at.rel, text, {
    overwrite: true,
    mode,
    createParents: true,
  });
  return written.ok ? written : written.reason;
}

/** {@link readHarnessFile} for a command that cannot go on without an answer. */
export function requireHarnessFile(at: HarnessFile, maxBytes?: number): string | undefined {
  const read = readHarnessFile(at, maxBytes);
  if (read === "absent") return undefined;
  if ("refused" in read) throw new HarnessFileError(read.refused);
  return read.text;
}

/** {@link writeHarnessFile} that throws. `folderMode` is for the folders it has to make. */
export function keepHarnessFile(
  at: HarnessFile,
  text: string,
  { mode, folderMode }: { readonly mode?: number; readonly folderMode?: number } = {},
): void {
  const refused =
    (folderMode === undefined ? undefined : makeHarnessFolder(at, folderMode)) ??
    writeHarnessFile(at, text, mode);
  if (refused !== undefined) throw new HarnessFileError(refused);
}
