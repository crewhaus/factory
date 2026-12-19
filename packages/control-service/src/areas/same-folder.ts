import { realpathSync } from "node:fs";

/** Whether two paths are one folder, by where each really is. */
export function sameFolder(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
