/**
 * Whether one path is inside another: the one test every containment check in this package
 * asks. It compares the paths as written, so a caller that follows links resolves them first.
 */
import { isAbsolute, relative, sep } from "node:path";

/** Whether `child` is `parent` itself or anywhere under it. A name like `..notes` is inside. */
export function isUnder(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether `child` is somewhere under `parent`, and not `parent` itself. */
export function isBelow(parent: string, child: string): boolean {
  return relative(parent, child) !== "" && isUnder(parent, child);
}
