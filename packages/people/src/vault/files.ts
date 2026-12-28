/**
 * The vault's file layer. Every read is contained to the vault root, per file, and
 * opens without following a link at the leaf; every write goes through a random temp
 * and a rename, or an in-place append that never follows a link; directories are made
 * one component at a time and refuse a link. Directories are 0700 and files 0600.
 */
import {
  type Stats,
  closeSync,
  lstatSync,
  readSync,
  readdirSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { withFileLock } from "@crewhaus/infra-utils";
import {
  type SafeFsFailure,
  appendContained,
  ensureDirContained,
  openForReadFd,
  openForReadSync,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

/** Why a vault operation stopped. A `reason` names the fix where there is one. */
export type VaultErrorCode =
  | "not-set-up"
  | "locked"
  | "unreadable"
  | "not-found"
  | "unsafe-path"
  | "tampered"
  | "invalid"
  | "exists";

export class VaultError extends Error {
  override readonly name = "VaultError";
  constructor(
    readonly code: VaultErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Whether `child` is `parent` or inside it, by `relative()`, never by a string prefix. */
export function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function failed(failure: SafeFsFailure): VaultError {
  const code =
    failure.code === "is-symlink" || failure.code === "escapes-root"
      ? "unsafe-path"
      : failure.code === "not-found"
        ? "not-found"
        : failure.code === "exists"
          ? "exists"
          : "unreadable";
  return new VaultError(code, failure.reason);
}

export type TextRead =
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly text: string };

/** A contained regular file's text, or `absent`. A link at the leaf or any other refusal throws. */
export function readText(root: string, rel: string, maxBytes: number): TextRead {
  const read = openForReadSync(root, rel, { maxBytes, followLeafSymlink: false });
  if (!read.ok) {
    if (read.code === "not-found") return { state: "absent" };
    throw failed(read);
  }
  if (read.truncated)
    throw new VaultError("unreadable", `${rel} is larger than a vault file can be`);
  return { state: "present", text: read.text };
}

/** A small contained file and its mode bits, or `absent`. */
export function readWithMode(
  root: string,
  rel: string,
  maxBytes: number,
):
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly text: string; readonly mode: number } {
  const opened = openForReadFd(root, rel, { maxBytes: "in-parts", followLeafSymlink: false });
  if (!opened.ok) {
    if (opened.code === "not-found") return { state: "absent" };
    throw failed(opened);
  }
  try {
    const buffer = new Uint8Array(maxBytes + 1);
    let total = 0;
    for (;;) {
      const n = readSync(opened.fd, buffer, total, buffer.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw new VaultError("unreadable", `${rel} is not a key file`);
    }
    return {
      state: "present",
      text: new TextDecoder().decode(buffer.subarray(0, total)),
      mode: opened.stats.mode,
    };
  } finally {
    closeSync(opened.fd);
  }
}

/** Parse a JSON record, or throw `unreadable` naming the file. */
export function parseJson(rel: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new VaultError("unreadable", `${rel} is not valid JSON`);
  }
}

/** Every complete JSON line of a JSONL text. A torn last line (no newline yet) is skipped. */
export function jsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  const lines = text.split("\n");
  // The last element is what follows the last newline: empty, or a line still being written.
  for (const line of lines.slice(0, -1)) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A damaged line is skipped, never repaired by a read.
    }
  }
  return out;
}

/** Make `rel` (a directory) inside the root, each missing component 0700, refusing a link. */
export function ensureDir(root: string, rel: string): void {
  const made = ensureDirContained(root, rel, { mode: DIR_MODE, symlinks: "refuse" });
  if (!made.ok) throw failed(made);
}

function parentOf(rel: string): string | undefined {
  const at = rel.lastIndexOf("/");
  return at === -1 ? undefined : rel.slice(0, at);
}

/** Replace `rel` with `text` atomically, never through a link; a new file is 0600. */
export function writeText(root: string, rel: string, text: string, overwrite = true): void {
  const parent = parentOf(rel);
  if (parent !== undefined) ensureDir(root, parent);
  const written = writeFileSafe(root, rel, text, { overwrite, mode: FILE_MODE });
  if (!written.ok) throw failed(written);
}

/** What ends a line that was never finished: with it, the line is no JSON, whatever it held. */
const UNFINISHED = "#\n";

/** Whether a contained file ends in the middle of a line. An absent or empty one does not. */
function endsMidLine(root: string, rel: string): boolean {
  const opened = openForReadFd(root, rel, { maxBytes: "in-parts", followLeafSymlink: false });
  if (!opened.ok) {
    if (opened.code === "not-found") return false;
    throw failed(opened);
  }
  try {
    const { size } = opened.stats;
    if (size === 0) return false;
    const last = new Uint8Array(1);
    return readSync(opened.fd, last, 0, 1, size - 1) !== 1 || last[0] !== 0x0a;
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * Append one line in place, never through a link or into a file with another name. A line
 * an earlier append left unfinished stays one no reader uses, and this one stands by itself.
 */
export function appendLine(root: string, rel: string, line: string): number {
  const parent = parentOf(rel);
  if (parent !== undefined) ensureDir(root, parent);
  const before = endsMidLine(root, rel) ? UNFINISHED : "";
  const appended = appendContained(root, rel, `${before}${line}\n`, {
    create: true,
    mode: FILE_MODE,
    hardLinks: "refuse",
  });
  if (!appended.ok) throw failed(appended);
  return appended.size;
}

const errnoOf = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown error";
};

/**
 * What is at `rel`, no link followed, or `undefined` when nothing is there. Only the system
 * saying so means nothing is there: any other failure throws, so what could not be looked
 * at is never taken for absent, by a read or by a delete.
 */
function entryAt(root: string, rel: string): Stats | undefined {
  try {
    return lstatSync(join(root, rel));
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new VaultError("unreadable", `${rel} can't be looked at (${code})`);
  }
}

/** Run one delete of `rel`. Already gone is done; any other failure is the vault's own error. */
function deleting(rel: string, run: () => void): void {
  try {
    run();
  } catch (err) {
    const code = errnoOf(err);
    if (code !== "ENOENT") throw new VaultError("unreadable", `${rel} can't be deleted (${code})`);
  }
}

/**
 * Whether every component of `rel` below the root is a real directory: absent answers
 * `false`, a link or a file on the way throws, and so does one that can't be looked at.
 * Deletes and directory listings go through it, so neither ever acts through a link.
 */
export function realDir(root: string, rel: string): boolean {
  let at = "";
  for (const part of rel.split("/").filter((p) => p !== "")) {
    at = at === "" ? part : `${at}/${part}`;
    const entry = entryAt(root, at);
    if (entry === undefined) return false;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new VaultError("unsafe-path", `${rel} is not a plain directory inside the vault`);
    }
  }
  return true;
}

/** The names in a contained directory that match `pattern`, sorted. Absent is empty. */
export function listNames(root: string, rel: string, pattern: RegExp): string[] {
  if (!realDir(root, rel)) return [];
  let names: string[];
  try {
    names = readdirSync(join(root, rel));
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") return [];
    throw new VaultError("unreadable", `${rel} can't be listed (${code})`);
  }
  return names.filter((name) => pattern.test(name)).sort();
}

/** The size of a contained file, or `undefined` when it is absent. A link throws. */
export function sizeOf(root: string, rel: string): number | undefined {
  const parent = parentOf(rel);
  if (parent !== undefined && !realDir(root, parent)) return undefined;
  const entry = entryAt(root, rel);
  if (entry === undefined) return undefined;
  if (!entry.isFile()) throw new VaultError("unsafe-path", `${rel} is not a plain file`);
  return entry.size;
}

/**
 * Delete a contained file, and every copy of it that {@link writeText} began beside it and
 * never put in place; absent is done. Never through a link on the way. It returns only
 * when nothing of the file is left: one that can't be looked at or deleted throws.
 */
export function removeFile(root: string, rel: string): void {
  const parent = parentOf(rel) ?? "";
  if (!realDir(root, parent)) return;
  const entry = entryAt(root, rel);
  if (entry?.isDirectory()) throw new VaultError("unsafe-path", `${rel} is a directory`);
  if (entry !== undefined) deleting(rel, () => unlinkSync(join(root, rel)));
  removeUnplaced(root, rel);
}

/** Delete every copy of `rel` that {@link writeText} began beside it and never put in place. */
export function removeUnplaced(root: string, rel: string): void {
  const parent = parentOf(rel) ?? "";
  const at = parent === "" ? "" : `${parent}/`;
  const unplaced = `.${rel.slice(at.length)}.`;
  for (const name of listNames(root, parent, /\.tmp$/)) {
    if (name.startsWith(unplaced)) removeTree(root, `${at}${name}`);
  }
}

/**
 * Delete a contained directory and everything in it; absent is done. A link is removed,
 * never followed. Like {@link removeFile}, it returns only when nothing is left.
 */
export function removeTree(root: string, rel: string): void {
  const parent = parentOf(rel);
  if (parent !== undefined && !realDir(root, parent)) return;
  const entry = entryAt(root, rel);
  if (entry === undefined) return;
  const path = join(root, rel);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    deleting(rel, () => unlinkSync(path));
    return;
  }
  deleting(rel, () => rmSync(path, { recursive: true, force: true }));
  if (entryAt(root, rel) !== undefined) {
    throw new VaultError("unreadable", `${rel} can't be deleted`);
  }
}

/**
 * Run `fn` holding the vault's write lock, `<root>/lock`. Anything but a regular file at
 * the lock's name is refused before the lock is created: the exclusive create that takes
 * it follows a dangling link on some systems.
 */
export async function withVaultLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = join(root, "lock");
  let entry: ReturnType<typeof lstatSync> | undefined;
  try {
    entry = lstatSync(lockPath);
  } catch {
    // Nothing there: the exclusive create decides.
  }
  if (entry !== undefined && !entry.isFile()) {
    throw new VaultError(
      "unsafe-path",
      `${lockPath} is not a lock file — refusing to wait on it, remove it or read it. If nothing should be there, delete it and retry.`,
    );
  }
  return withFileLock(lockPath, fn, {
    label: "people vault",
    createError: (message) => new VaultError("unreadable", message),
  });
}
