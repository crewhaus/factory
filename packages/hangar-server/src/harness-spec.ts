/**
 * A harness's own `@crewhaus/spec`: its entry file and its version, from the manifest in the
 * harness's `node_modules`.
 *
 * Home reads that one file itself, bounded and without waiting, and only names the entry: the
 * child that checks a spec is what loads it.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { RECORD_MAX_BYTES } from "@crewhaus/tool-safety/regular-file";
import { readJsonCapped } from "./jsonl";
import { resolveContained } from "./safety";

export type HarnessSpec =
  /** `entry` is absolute and inside the harness. Whether a file is there is not looked at. */
  | { readonly at: "inside"; readonly entry: string; readonly version: string | null }
  /** The harness gets it from elsewhere: a linked checkout, or a folder above it. */
  | { readonly at: "outside" }
  | { readonly at: "nowhere" };

const PACKAGE = join("node_modules", "@crewhaus", "spec");
const MANIFEST = join(PACKAGE, "package.json");

/** Where `harnessDir`'s own `@crewhaus/spec` is. Never waits, never throws. */
export function harnessSpec(harnessDir: string): HarnessSpec {
  if (!existsSync(join(harnessDir, MANIFEST))) {
    return { at: foundAbove(harnessDir) ? "outside" : "nowhere" };
  }
  const file = resolveContained(harnessDir, MANIFEST);
  if (file === undefined) return { at: "outside" };
  const manifest = readJsonCapped(file, RECORD_MAX_BYTES);
  if (!isRecord(manifest)) return { at: "nowhere" };
  const named = entryFile(manifest);
  if (named === undefined) return { at: "nowhere" };
  const entry = resolveContained(harnessDir, join(PACKAGE, named));
  if (entry === undefined) return { at: "outside" };
  const { version } = manifest;
  return { at: "inside", entry, version: typeof version === "string" ? version : null };
}

function foundAbove(dir: string): boolean {
  const above = dirname(dir);
  return above !== dir && (existsSync(join(above, MANIFEST)) || foundAbove(above));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The file a manifest names for `import`, as the runtime reads one: `exports`, else `main`. */
function entryFile(manifest: Readonly<Record<string, unknown>>): string | undefined {
  const { exports, main } = manifest;
  if (exports === undefined || exports === null) {
    return typeof main === "string" && main !== "" ? main : "index.js";
  }
  const byPath = isRecord(exports) && Object.keys(exports).some((key) => key.startsWith("."));
  return importTarget(byPath ? exports["."] : exports, MAX_NESTING);
}

/** The conditions the runtime takes for an `import`. */
const CONDITIONS: ReadonlySet<string> = new Set(["bun", "node", "import", "default"]);
const MAX_NESTING = 8;

/** The first file a target of `exports` leads to: a path, a list, or paths by condition. */
function importTarget(target: unknown, nesting: number): string | undefined {
  if (typeof target === "string") return target.startsWith("./") ? target : undefined;
  if (nesting === 0 || typeof target !== "object" || target === null) return undefined;
  const choices = Array.isArray(target)
    ? target
    : Object.entries(target).flatMap(([name, choice]) => (CONDITIONS.has(name) ? [choice] : []));
  for (const choice of choices) {
    const file = importTarget(choice, nesting - 1);
    if (file !== undefined) return file;
  }
  return undefined;
}
