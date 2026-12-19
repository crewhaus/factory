/**
 * Picking a session up again, and cleaning up after one.
 *
 * Resume takes the session's lease, so it is answered `busy` while the command it would pick
 * up is still running. A step whose command died is `unknown` by then. Each resource the
 * session started making and never finished is looked at: one that is there is reused
 * (recorded finished), one that is not is left for its step to make again. Then it names the
 * first step that is not done, for the caller to retry.
 *
 * Cleanup removes only what the session's resource ledger names, and a file only while its
 * bytes are the ones the session wrote: a file a person has edited stays. A harness folder is
 * removed only when a person types its name, and only once it is empty.
 */
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { CreationResourceKind } from "@crewhaus/control-contract";
import { REFLECTION_RELEASED } from "../release";
import { unread } from "./sources";
import {
  type LeaseOptions,
  type ResourceRow,
  SessionError,
  type SessionHead,
  digestOf,
  readResources,
  readSession,
  readSources,
  recordResource,
  sessionPaths,
  underLease,
} from "./store";

/** What a reconciler finds for one resource. */
export type Observed = "present" | "absent" | "partial";

/** Looks for one kind of resource where the session made it. */
export type Reconciler = {
  readonly kind: CreationResourceKind;
  readonly observe: (resource: ResourceRow) => Observed | Promise<Observed>;
};

/** The digest of a plain file's bytes, or `undefined` when it is not one this can read. */
export function fileDigest(path: string): string | undefined {
  try {
    return lstatSync(path).isFile() ? digestOf(readFileSync(path)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The default reconcilers: a folder is there or not, and a file is the session's own only
 * while its bytes are the ones the session set out to write. A registry entry needs the
 * registry.
 */
export function pathReconcilers(): Reconciler[] {
  const byPath = (kind: CreationResourceKind): Reconciler => ({
    kind,
    observe: (r) => (r.path !== undefined && existsSync(r.path) ? "present" : "absent"),
  });
  const byDigest = (kind: CreationResourceKind): Reconciler => ({
    kind,
    observe: (r) => {
      if (r.path === undefined || !existsSync(r.path)) return "absent";
      return r.sha256 !== undefined && fileDigest(r.path) === r.sha256 ? "present" : "partial";
    },
  });
  return [
    byPath("harness-dir"),
    byPath("clone"),
    byDigest("spec-file"),
    byDigest("eval-file"),
    byDigest("knowledge-file"),
    byDigest("upload"),
  ];
}

/** A registry entry is there when the registry holds the session's harness folder. */
export function registryReconciler(registry: {
  readonly get: (dirOrId: string) => unknown;
}): Reconciler {
  return {
    kind: "registry-entry",
    observe: (r) => {
      const key = r.path ?? r.id;
      if (key === undefined) return "absent";
      try {
        return registry.get(key) === undefined ? "absent" : "present";
      } catch {
        return "absent";
      }
    },
  };
}

/** The steps a session runs, in order: the first not done is the one to retry. */
const ORDER = ["context", "discover", "reflect", "agreement", "generate"] as const;

const done = (state: string | undefined): boolean =>
  state === "succeeded" || state === "skipped" || state === "cancelled";

export type ResumePlan = {
  readonly head: SessionHead;
  readonly reused: readonly ResourceRow[];
  readonly absent: readonly ResourceRow[];
  /** The first step that is not done, or `null` when every one is. */
  readonly retry: (typeof ORDER)[number] | null;
};

/** The first step of an open session that is not done, or `null` when every one is. */
export function nextStep(root: string, crs: string, head: SessionHead): ResumePlan["retry"] {
  if (head.state !== "open") return null;
  const sources = readSources(root, crs).filter((s) => s.included);
  return (
    ORDER.find((step) => {
      if (done(head.steps[step])) return false;
      // Giving it things to read is a choice: once the person has agreed, what is left is to
      // make the harness. With nothing to read, the questions carry the session.
      if (step === "context") return !done(head.steps["agreement"]);
      if (step === "discover") return sources.some((s) => unread(s));
      if (step === "reflect") return REFLECTION_RELEASED && sources.length > 0;
      return true;
    }) ?? null
  );
}

/**
 * Reconcile the session's unfinished resources, then name the step to retry. A resource
 * that is there is recorded finished (reused); one that is absent is left to its step.
 * Refused `busy` while the command that was changing the session still runs.
 */
export async function resume(
  root: string,
  crs: string,
  reconcilers: readonly Reconciler[],
  opts: Pick<LeaseOptions, "probe" | "now"> = {},
): Promise<ResumePlan> {
  return underLease(
    root,
    crs,
    { what: "picking it up again", state: "live", ...opts },
    async () => {
      const reused: ResourceRow[] = [];
      const absent: ResourceRow[] = [];
      for (const resource of readResources(root, crs)) {
        if (resource.state !== "created") continue;
        const reconciler = reconcilers.find((r) => r.kind === resource.kind);
        const seen = reconciler === undefined ? "absent" : await reconciler.observe(resource);
        if (seen === "present") {
          const { at: _at, ...row } = resource;
          recordResource(root, crs, { ...row, state: "finished" });
          reused.push(resource);
        } else {
          absent.push(resource);
        }
      }
      const { head } = readSession(root, crs);
      return { head, reused, absent, retry: nextStep(root, crs, head) };
    },
  );
}

/** One thing a cleanup would remove. */
export type CleanupItem = {
  readonly kind: CreationResourceKind;
  readonly id?: string;
  readonly path?: string;
  /** A harness folder: the name a person types to remove it. */
  readonly confirmName?: string;
};

/** What a cleanup would remove: only what the ledger names, newest first. Pure. */
export function cleanupPlan(root: string, crs: string): readonly CleanupItem[] {
  return readResources(root, crs)
    .filter((r) => r.state !== "removed")
    .reverse()
    .map((r) => ({
      kind: r.kind,
      ...(r.id !== undefined ? { id: r.id } : {}),
      ...(r.path !== undefined ? { path: r.path } : {}),
      ...(r.kind === "harness-dir" && r.path !== undefined
        ? { confirmName: basename(r.path) }
        : {}),
    }));
}

export type CleanupOptions = {
  /** `true` removes; anything else answers what would be removed. */
  readonly confirm?: boolean;
  /** A harness folder's name, typed: the folder is removed only when it matches. */
  readonly confirmName?: string;
  /** Removes a registry entry by its harness folder or id. */
  readonly unregister?: (key: string) => void | Promise<void>;
};

export type CleanupAnswer = {
  readonly dryRun: boolean;
  readonly removed: readonly CleanupItem[];
  readonly kept: readonly { readonly item: CleanupItem; readonly why: string }[];
};

const within = (root: string, path: string): boolean => {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** Remove the empty folders between a removed file and the harness folder, never the folder itself. */
function removeEmptyParents(path: string, harnessDirs: readonly string[]): void {
  const top = harnessDirs.find((dir) => within(dir, path));
  if (top === undefined) return;
  for (let dir = dirname(path); within(top, dir); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

/**
 * Remove what `plan` lists. A dry run unless `confirm` is `true`. A file goes only while its
 * bytes are the ones the session wrote. A harness folder needs its name typed, and is removed
 * only once it is empty: what the session did not make stays.
 */
export async function cleanup(
  root: string,
  crs: string,
  plan: readonly CleanupItem[],
  opts: CleanupOptions = {},
): Promise<CleanupAnswer> {
  return underLease(root, crs, { what: "cleaning up", state: "any" }, () =>
    cleanupUnderLease(root, crs, plan, opts),
  );
}

async function cleanupUnderLease(
  root: string,
  crs: string,
  plan: readonly CleanupItem[],
  opts: CleanupOptions,
): Promise<CleanupAnswer> {
  const rows = readResources(root, crs);
  const harnessDirs = [
    ...rows.filter((r) => r.kind === "harness-dir").map((r) => r.path as string),
    ...rows.filter((r) => r.kind === "spec-file").map((r) => dirname(r.path as string)),
  ];
  const ledgered = cleanupPlan(root, crs);
  const known = (item: CleanupItem) =>
    ledgered.some((l) => l.kind === item.kind && l.id === item.id && l.path === item.path);
  const unknown = plan.find((item) => !known(item));
  if (unknown !== undefined) {
    throw new SessionError("invalid", "A cleanup removes only what the session made.");
  }
  // A dry run removes nothing, so it lists a folder before anyone types its name.
  if (opts.confirm !== true) return { dryRun: true, removed: [...plan], kept: [] };
  const folder = plan.find((item) => item.kind === "harness-dir");
  if (folder !== undefined && opts.confirmName !== folder.confirmName) {
    throw new SessionError(
      "invalid",
      `Type the folder's name (${folder.confirmName}) to remove it.`,
    );
  }
  const removed: CleanupItem[] = [];
  const kept: { item: CleanupItem; why: string }[] = [];
  const sessionFolder = sessionPaths(root, crs).dir;
  for (const item of plan) {
    const mark = () => {
      recordResource(root, crs, {
        kind: item.kind,
        ...(item.id !== undefined ? { id: item.id } : { path: item.path as string }),
        state: "removed",
      });
      removed.push(item);
    };
    try {
      switch (item.kind) {
        case "registry-entry": {
          if (opts.unregister === undefined) {
            kept.push({ item, why: "the registry is not reachable here" });
            break;
          }
          await opts.unregister((item.path ?? item.id) as string);
          mark();
          break;
        }
        case "spec-file":
        case "eval-file":
        case "knowledge-file":
        case "upload": {
          const path = item.path as string;
          if (existsSync(path)) {
            const wrote = rows.find((r) => r.kind === item.kind && r.path === path)?.sha256;
            if (wrote === undefined || fileDigest(path) !== wrote) {
              kept.push({ item, why: "it was edited after the session wrote it" });
              break;
            }
            unlinkSync(path);
            if (item.kind !== "upload") removeEmptyParents(path, harnessDirs);
          }
          mark();
          break;
        }
        case "clone": {
          // A clone lives in the session's own work folder; anything else is not removed.
          if (item.path === undefined || !within(sessionFolder, item.path)) {
            kept.push({ item, why: "it is not in the session's folder" });
            break;
          }
          rmSync(item.path, { recursive: true, force: true });
          mark();
          break;
        }
        case "harness-dir": {
          if (item.path === undefined || !existsSync(item.path)) {
            mark();
            break;
          }
          if (readdirSync(item.path).length > 0) {
            kept.push({ item, why: "it holds files this session did not make" });
            break;
          }
          rmdirSync(item.path);
          mark();
          break;
        }
        case "connection":
          kept.push({ item, why: "a connection is removed from its own screen" });
          break;
      }
    } catch {
      kept.push({ item, why: "it could not be removed" });
    }
  }
  return { dryRun: false, removed, kept };
}
