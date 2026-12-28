/** Fixtures for this package's tests. Not compiled, not published. */
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

/** Every module a file loads when it is imported, by its path; type-only imports are none. */
export function loadedBy(entry: string): Set<string> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const queue = [entry];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (seen.has(at) || !at.endsWith(".ts")) continue;
    seen.add(at);
    for (const found of transpiler.scan(readFileSync(at, "utf8")).imports) {
      if (found.kind !== "import-statement" || found.path.startsWith("node:")) continue;
      if (!found.path.startsWith(".") && !found.path.startsWith("@crewhaus/")) continue;
      queue.push(Bun.resolveSync(found.path, dirname(at)));
    }
  }
  return seen;
}

/** The folder of the package a source file is in. */
export const packageOf = (path: string): string =>
  basename(path.split(/[\\/]src[\\/]/)[0] as string);
