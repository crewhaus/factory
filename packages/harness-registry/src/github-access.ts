/**
 * Whether Home records GitHub access for a harness id, from the file Home keeps its
 * installation bindings in. The same file and format as `@crewhaus/control-records`' writer
 * (a test in the control service holds the two equal); this package only reads it, and stays
 * free of that dependency.
 */
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Where Home records which harness binds which repository, relative to its root. */
export const HOME_ACCESS_REL = join("connections", "installation-bindings.json");

const ACCESS_MAX_BYTES = 1024 * 1024;

/**
 * What Home's file says of one id: no access, the names it is bound under, or nothing that
 * can be relied on. Only a file that is not there says `none` of every id.
 */
export type RecordedAccess =
  | { readonly state: "none" }
  | { readonly state: "recorded"; readonly names: readonly string[] }
  | { readonly state: "unreadable" };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What stands at `path`, not followed: `undefined` when nothing does. Throws when unknown. */
function standsAt(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * The GitHub access recorded for `id` under `hangarRoot`. A file that cannot be read, or that
 * this version does not know, is `unreadable`: a caller treats that as access. Never writes.
 *
 * First consumer: `openHangarRegistry`, which keeps a row's id and place while there is any.
 */
export function readRecordedAccess(hangarRoot: string, id: string): RecordedAccess {
  const path = join(hangarRoot, HOME_ACCESS_REL);
  try {
    const at = standsAt(path);
    if (at === undefined) {
      const dir = standsAt(dirname(path));
      return dir === undefined || dir.isDirectory() ? { state: "none" } : { state: "unreadable" };
    }
    if (!at.isFile() || at.size > ACCESS_MAX_BYTES) return { state: "unreadable" };
    const body: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isObject(body) || body["v"] !== 1 || !isObject(body["bindings"])) {
      return { state: "unreadable" };
    }
    const bindings = body["bindings"];
    if (!Object.values(bindings).every(isObject)) return { state: "unreadable" };
    const names = Object.hasOwn(bindings, id) ? Object.keys(bindings[id] as object).sort() : [];
    return names.length === 0 ? { state: "none" } : { state: "recorded", names };
  } catch {
    return { state: "unreadable" };
  }
}
