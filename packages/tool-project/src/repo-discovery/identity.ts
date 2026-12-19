/**
 * Whether what a person connected is still what is there: a folder bound to a harness, or a
 * usage file. Each is recorded by its real path, so it is the same one only while that path
 * is itself no link and nothing above it leads elsewhere.
 */
import { lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { withinSignal } from "./deadline";

function same(recorded: string, kind: "directory" | "file"): boolean {
  try {
    const st = lstatSync(recorded);
    if (st.isSymbolicLink()) return false;
    if (kind === "directory" ? !st.isDirectory() : !st.isFile()) return false;
    return realpathSync(recorded) === recorded;
  } catch {
    return false;
  }
}

/** Whether `recorded` is still the folder that was added. */
export function sameFolder(recorded: string): boolean {
  return same(recorded, "directory");
}

/** Whether `recorded` is still the file that was connected. */
export function sameFile(recorded: string): boolean {
  return same(recorded, "file");
}

/**
 * `same(recorded)`, or `undefined` when nothing there answers before `signal` ends: the first
 * question is asked without holding the event loop, so a disk that hangs leaves Home free.
 */
export function askedWithin(
  signal: AbortSignal | undefined,
  recorded: string,
  same: (recorded: string) => boolean,
): Promise<boolean | undefined> {
  return withinSignal(
    signal,
    async () => {
      try {
        await lstat(recorded);
      } catch {
        return false;
      }
      return same(recorded);
    },
    () => undefined,
  );
}
