import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Whether two paths are one folder: the same path, or two that lead to the same place. The
 * same path is one folder whatever is there, so a folder that is gone or shut still is itself.
 */
export function sameFolder(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
