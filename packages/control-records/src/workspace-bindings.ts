/**
 * The repository bindings a harness's running build wrote at its boot
 * (`.crewhaus/run/control/work/bindings.json`, written by `@crewhaus/tool-work` when the build
 * declares a `repositories` block). Home publishes and merges only through bindings of the
 * build that is running, so a start clears the file first: a build that declares the block
 * writes it again as it boots, and one that does not leaves none.
 */
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolveContained } from "@crewhaus/tool-safety/fs";

/**
 * Where the running build's bindings are, relative to the harness directory.
 *
 * First consumer: {@link clearWorkspaceBindings}.
 */
export const WORKSPACE_BINDINGS_FILE = join(".crewhaus", "run", "control", "work", "bindings.json");

/**
 * Remove the bindings an earlier boot wrote, contained and never through a link. Answers
 * whether a file was removed. Never throws.
 *
 * First consumer: the supervisor, before it starts a harness's daemon.
 */
export function clearWorkspaceBindings(
  harnessDir: string,
):
  | { readonly ok: true; readonly removed: boolean }
  | { readonly ok: false; readonly reason: string } {
  const at = resolveContained(harnessDir, WORKSPACE_BINDINGS_FILE, { followLeaf: false });
  if (!at.ok) {
    return at.code === "not-found"
      ? { ok: true, removed: false }
      : { ok: false, reason: at.reason };
  }
  try {
    try {
      lstatSync(at.real);
    } catch {
      return { ok: true, removed: false };
    }
    rmSync(at.real, { force: true });
    return { ok: true, removed: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}
