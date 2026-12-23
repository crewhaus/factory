/**
 * Whether what a person connected can still be read where they connected it: a folder bound to
 * a harness, or a usage file. Each is recorded by its real path, and is read only at that path
 * and never through a link: the path is itself no link, and nothing above it leads elsewhere.
 * The path is all that is recorded, so a folder deleted and cloned again there is read.
 */
import { lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { withinSignal } from "./deadline";

/**
 * What is at a recorded path: `same`, what was recorded there; `other`, nothing, a link, a
 * thing of another kind, or a path that leads elsewhere; `closed`, something this process may
 * not look at, so nobody can say which.
 */
export type Place = "same" | "other" | "closed";

/** Whether an error says that nothing is there, and not that it could not be looked at. */
export function isGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

const unanswered = (err: unknown): Place =>
  isGone(err) || (err as { code?: unknown } | null)?.code === "ELOOP" ? "other" : "closed";

function at(recorded: string, kind: "directory" | "file"): Place {
  try {
    const st = lstatSync(recorded);
    if (kind === "directory" ? !st.isDirectory() : !st.isFile()) return "other";
    return realpathSync(recorded) === recorded ? "same" : "other";
  } catch (err) {
    return unanswered(err);
  }
}

/** Whether a folder, and no link, is at the path `recorded`, which nothing leads away from. */
export function folderAt(recorded: string): Place {
  return at(recorded, "directory");
}

/** Whether a file, and no link, is at the path `recorded`, which nothing leads away from. */
export function fileAt(recorded: string): Place {
  return at(recorded, "file");
}

/**
 * `ask(recorded)`, or `undefined` when nothing there answers before `signal` ends: the first
 * question is asked without holding the event loop, so a disk that hangs leaves Home free.
 */
export function askedWithin(
  signal: AbortSignal | undefined,
  recorded: string,
  ask: (recorded: string) => Place,
): Promise<Place | undefined> {
  return withinSignal(
    signal,
    async () => {
      try {
        await lstat(recorded);
      } catch (err) {
        return unanswered(err);
      }
      return ask(recorded);
    },
    () => undefined,
  );
}
