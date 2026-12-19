/**
 * What `crewhaus init` records: a session already generated, with the spec it wrote (and its
 * digest) as a resource, and the folder too when init made it, so a later cleanup removes
 * those and nothing that was there before. It writes no registry entry: init registers
 * nothing, and the first run or compile does.
 *
 * Synchronous, because init is. It never fails init: a record that cannot be written is a
 * warning, and the spec's bytes are untouched either way.
 */
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { CreationOutcome } from "@crewhaus/control-contract";
import { mintId } from "@crewhaus/control-contract";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { isUnder } from "../contained";
import {
  type SessionFrom,
  digestOf,
  moveSession,
  openSession,
  recordResource,
  transition,
} from "./store";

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

/** A harness something else already wrote, as the session that lists it. */
export type MadeHarness = {
  readonly from: SessionFrom;
  readonly createdBy: string | null;
  readonly credential?: string;
  readonly cmd?: string;
  readonly outcome?: CreationOutcome | null;
  /** `id` is its registry entry's, when it has one. */
  readonly harness: { readonly id: string | null; readonly dir: string };
  /** Whether that entry was made with it. One that was there before is never the session's. */
  readonly newEntry: boolean;
  /** Whether the folder was made too. One that was already there is never the session's. */
  readonly madeDir: boolean;
  readonly files: readonly {
    readonly kind: "spec-file" | "eval-file" | "knowledge-file";
    readonly path: string;
    readonly sha256: string;
  }[];
  readonly now?: () => Date;
};

/**
 * Record a harness that is already on disk as a generated session, so it is listed and can be
 * cleaned up like one a session made. Writes nothing in the harness.
 *
 * First consumers: {@link recordInitSession}, and Home's demo install.
 */
export function recordMadeHarness(root: string, made: MadeHarness): string {
  const { dir: given, id } = made.harness;
  // Named by its real path, as a generated one is: a cleanup goes through no link.
  const dir = existsSync(given) ? realpathSync(given) : given;
  const files = made.files.map((file) => ({
    ...file,
    path: isUnder(given, file.path) ? join(dir, relative(given, file.path)) : file.path,
  }));
  const crs = mintId("crs");
  openSession({
    root,
    crs,
    outcome: made.outcome ?? null,
    createdBy: made.createdBy,
    ...(made.credential !== undefined ? { credential: made.credential } : {}),
    from: made.from,
    ...(made.cmd !== undefined ? { cmd: made.cmd } : {}),
    ...(made.now !== undefined ? { now: made.now } : {}),
  });
  const finished = { state: "finished" } as const;
  if (made.madeDir) recordResource(root, crs, { kind: "harness-dir", path: dir, ...finished });
  for (const file of files) recordResource(root, crs, { ...file, ...finished });
  if (made.newEntry) recordResource(root, crs, { kind: "registry-entry", path: dir, ...finished });
  const move = made.cmd !== undefined ? { cmd: made.cmd } : {};
  transition(root, crs, "generate", "working", move);
  transition(root, crs, "generate", "succeeded", move);
  moveSession(root, crs, "generated", { harness: { id, dir } });
  return crs;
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
    const crs = recordMadeHarness(join(resolveHangarRoot(env), "creation"), {
      from: "init",
      createdBy: null,
      outcome: fields.outcome ?? null,
      harness: { id: null, dir },
      newEntry: false,
      madeDir: fields.madeDir,
      files: [
        { kind: "spec-file", path: join(dir, fields.specFile), sha256: digestOf(fields.specText) },
      ],
      ...(fields.now !== undefined ? { now: fields.now } : {}),
    });
    return { recorded: true, crs };
  } catch (err) {
    return { recorded: false, why: "failed", reason: (err as Error).message.slice(0, 200) };
  }
}
