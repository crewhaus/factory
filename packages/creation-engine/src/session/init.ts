/**
 * What `crewhaus init` records: a session already generated, with the spec it wrote (and its
 * digest) as a resource, and the folder too when init made it, so a later cleanup removes
 * those and nothing that was there before. It writes no registry entry: init registers
 * nothing, and the first run or compile does.
 *
 * Synchronous, because init is. It never fails init: a record that cannot be written is a
 * warning, and the spec's bytes are untouched either way.
 */
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { CreationOutcome } from "@crewhaus/control-contract";
import { mintId } from "@crewhaus/control-contract";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { digestOf, moveSession, openSession, recordResource, transition } from "./store";

/** The temp roots a default root never records: the suite's own scaffolds live there. */
function inTempRoot(dir: string): boolean {
  const roots = new Set<string>([
    tmpdir(),
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
  ]);
  try {
    roots.add(realpathSync(tmpdir()));
  } catch {
    // the literal spellings still guard
  }
  return [...roots].some((t) => dir === t || dir.startsWith(`${t}${sep}`));
}

export type InitRecord =
  | { readonly recorded: true; readonly crs: string }
  | {
      readonly recorded: false;
      readonly why: "opted-out" | "temporary" | "failed";
      readonly reason?: string;
    };

/**
 * Record an init as a generated session under `resolveHangarRoot(env)`: nothing when
 * `CREWHAUS_NO_REGISTRY` is set, nothing for a folder in a temp root unless a Home or
 * registry root is named explicitly.
 */
export function recordInitSession(fields: {
  readonly dir: string;
  readonly specFile: string;
  /** The exact text init wrote: what a cleanup compares the file with. */
  readonly specText: string;
  /** Whether init made the folder. A folder that was already there is never the session's. */
  readonly madeDir: boolean;
  readonly outcome?: CreationOutcome | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}): InitRecord {
  const env = fields.env ?? process.env;
  const flag = env["CREWHAUS_NO_REGISTRY"];
  if (flag !== undefined && flag !== "" && flag !== "0")
    return { recorded: false, why: "opted-out" };
  let dir = fields.dir;
  try {
    dir = realpathSync(dir);
  } catch {
    // the given spelling stands
  }
  const explicit =
    (env["CREWHAUS_HANGAR_ROOT"] ?? "") !== "" || (env["CREWHAUS_REGISTRY_ROOT"] ?? "") !== "";
  if (!explicit && inTempRoot(dir)) return { recorded: false, why: "temporary" };
  try {
    const root = join(resolveHangarRoot(env), "creation");
    const crs = mintId("crs");
    openSession({
      root,
      crs,
      outcome: fields.outcome ?? null,
      createdBy: null,
      from: "init",
      ...(fields.now !== undefined ? { now: fields.now } : {}),
    });
    if (fields.madeDir) {
      recordResource(root, crs, { kind: "harness-dir", path: dir, state: "finished" });
    }
    recordResource(root, crs, {
      kind: "spec-file",
      path: join(dir, fields.specFile),
      sha256: digestOf(fields.specText),
      state: "finished",
    });
    transition(root, crs, "generate", "working");
    transition(root, crs, "generate", "succeeded");
    moveSession(root, crs, "generated", { harness: { id: null, dir } });
    return { recorded: true, crs };
  } catch (err) {
    return { recorded: false, why: "failed", reason: (err as Error).message.slice(0, 200) };
  }
}
