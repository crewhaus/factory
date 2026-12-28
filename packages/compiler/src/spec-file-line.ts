/**
 * The line of a compiled bundle that names the file its spec was read from, for the
 * runtime-state floor: `runtimeStateRoots` in `@crewhaus/runtime-core` reads it from the
 * entry a harness runs from, so the harness's own files are protected whatever the spec is
 * called. It holds the file's name and never its directory, and a spec under a default name
 * has no such line.
 */
import { sep } from "node:path";
import type { Bundle } from "@crewhaus/ir";

/** The names a spec goes by when nobody chose another. */
const DEFAULT_SPEC_NAMES: ReadonlySet<string> = new Set(["crewhaus.yaml", "crewhaus.yml"]);

/** The header every emitter that runs an agent writes at the top of a file. */
const SOURCE_HEADER = "// Source spec: ";

/** What separates a directory from a name here: a backslash does on Windows alone. */
const SEPARATORS = sep === "\\" ? /[\\/]/ : /\//;

/**
 * The name of the file `specFile` is, without its directory, when it is neither
 * `crewhaus.yaml` nor `crewhaus.yml`; `undefined` for those two, for no file and for a path
 * that ends at a directory.
 */
export function specFileName(specFile: string | undefined): string | undefined {
  const base = specFile?.split(SEPARATORS).pop() ?? "";
  if (base === "" || base === "." || base === "..") return undefined;
  return DEFAULT_SPEC_NAMES.has(base) ? undefined : base;
}

/**
 * `name` as JSON on one line. `JSON.stringify` leaves U+2028 and U+2029 as they are, and
 * both end a `//` comment, so they are written as escapes; `JSON.parse` reads all of it back.
 */
function onOneLine(name: string): string {
  return JSON.stringify(name)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * `bundle` with `// Spec file: "<name>"` directly below the source header of each `.ts`
 * file that has one. The same bundle, untouched, when {@link specFileName} gives no name; a
 * file without the header is left as it is.
 */
export function withSpecFileLine(bundle: Bundle, specFile: string | undefined): Bundle {
  const name = specFileName(specFile);
  if (name === undefined) return bundle;
  const line = `// Spec file: ${onOneLine(name)}`;
  return {
    ...bundle,
    files: bundle.files.map((file) => {
      if (!file.path.endsWith(".ts")) return file;
      const lines = file.content.split("\n");
      const at = lines.findIndex((text) => text.startsWith(SOURCE_HEADER));
      if (at === -1) return file;
      lines.splice(at + 1, 0, line);
      return { ...file, content: lines.join("\n") };
    }),
  };
}
