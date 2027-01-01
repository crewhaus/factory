/**
 * Looking at a state directory (a harness's `.crewhaus`, or a copy of one) without leaving
 * it: whether it is a directory of its own, and what is in it, with no link followed.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { lstatEntry } from "@crewhaus/tool-safety/fs";

/** Why a state directory is not one these functions act on. */
export type StateDirectoryCode = "linked" | "not-a-directory" | "unreadable";

/**
 * What is at a state directory's place is no directory of its own: nothing in it, or where
 * it leads, was read or removed.
 */
export class StateDirectoryError extends Error {
  override readonly name = "StateDirectoryError";
  constructor(
    readonly code: StateDirectoryCode,
    readonly stateDir: string,
  ) {
    const why = {
      linked: "is a link, so where it leads was left alone",
      "not-a-directory": "is not a directory",
      unreadable: "can't be looked at",
    }[code];
    super(`the state directory at ${stateDir} ${why}`);
  }
}

/** Whether a directory of its own is at `stateDir`; false when nothing is. Throws otherwise. */
export function stateDirectoryAt(stateDir: string): boolean {
  let st: ReturnType<typeof lstatEntry>;
  try {
    st = lstatEntry(stateDir);
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new StateDirectoryError("unreadable", stateDir);
  }
  if (st.isSymbolicLink()) throw new StateDirectoryError("linked", stateDir);
  if (!st.isDirectory()) throw new StateDirectoryError("not-a-directory", stateDir);
  return true;
}

/** Whether every component of `rel` under `root` is a real directory: a link is never one. */
export function realDirChain(root: string, rel: string): boolean {
  let at = root;
  for (const part of rel.split("/").filter((p) => p !== "")) {
    at = join(at, part);
    try {
      const st = lstatSync(at);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** What is at a path, a link itself; `undefined` for nothing, or what can't be looked at. */
export function entryAt(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** The names in a real directory under `root`, sorted; none when it is not one, or closed. */
export function namesIn(root: string, rel: string): string[] {
  if (!realDirChain(root, rel)) return [];
  try {
    return readdirSync(join(root, rel)).sort();
  } catch {
    return [];
  }
}

/**
 * Whether nothing is at `rel` under `root`, or what is expected there: a regular file, or a
 * folder that can be listed. Anything else says nothing about what it may hold: a link on the
 * way to it, another kind of entry, or one that can't be looked at.
 */
export function isOpenOrAbsent(root: string, rel: string, kind: "file" | "folder"): boolean {
  const parts = rel.split("/");
  try {
    for (const depth of parts.keys()) {
      const st = lstatSync(join(root, parts.slice(0, depth + 1).join("/")));
      const isLast = depth === parts.length - 1;
      if (isLast && kind === "file") return st.isFile();
      if (!st.isDirectory()) return false;
      if (isLast) readdirSync(join(root, rel));
    }
    return true;
  } catch (cause) {
    return (cause as { code?: unknown } | null)?.code === "ENOENT";
  }
}

/** `name` in the folder `rel`, both relative to the state directory (`""` is itself). */
export const within = (rel: string, name: string): string => (rel === "" ? name : `${rel}/${name}`);

/** Every file and link under a real directory, relative to `root`; a link is never descended. */
export function filesBelow(root: string, rel: string, out: string[]): void {
  for (const name of namesIn(root, rel)) addAll(root, within(rel, name), out);
}

/** Add what is at `rel`: a file, a link, or every file under a directory. */
export function addAll(root: string, rel: string, out: string[]): void {
  const st = entryAt(join(root, rel));
  if (st?.isDirectory()) filesBelow(root, rel, out);
  else if (st?.isFile() || st?.isSymbolicLink()) out.push(rel);
}

/** The path with every link followed, or as it was given when that can't be told. */
export function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
