/**
 * Picking a session up again, and cleaning up after one.
 *
 * Resume reconciles each resource the session started making and never finished: one that
 * is there is reused (recorded finished), one that is not is left for its step to make
 * again. Then it names the first step that is not done, for the caller to retry.
 *
 * Cleanup removes only what the session's resource ledger names. A harness folder is
 * removed only when a person types its name, and only once it is empty: a file the session
 * did not make stays.
 */
import { existsSync, readdirSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { CreationResourceKind } from "@crewhaus/control-contract";
import {
  type ResourceRow,
  SessionError,
  type SessionHead,
  readResources,
  readSession,
  recordResource,
  sessionPaths,
} from "./store";

/** What a reconciler finds for one resource. */
export type Observed = "present" | "absent" | "partial";

/** Looks for one kind of resource where the session made it. */
export type Reconciler = {
  readonly kind: CreationResourceKind;
  readonly observe: (resource: ResourceRow) => Observed | Promise<Observed>;
};

/** The default reconcilers: a path is there or not. A registry entry needs the registry. */
export function pathReconcilers(): Reconciler[] {
  const byPath = (kind: CreationResourceKind): Reconciler => ({
    kind,
    observe: (r) => (r.path !== undefined && existsSync(r.path) ? "present" : "absent"),
  });
  return [byPath("harness-dir"), byPath("spec-file"), byPath("clone"), byPath("upload")];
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

/**
 * Reconcile the session's unfinished resources, then name the step to retry. A resource
 * that is there is recorded finished (reused); one that is absent is left to its step.
 */
export async function resume(
  root: string,
  crs: string,
  reconcilers: readonly Reconciler[],
): Promise<ResumePlan> {
  const { head } = readSession(root, crs);
  if (head.state === "cancelled") throw new SessionError("illegal", "The session was cancelled.");
  const reused: ResourceRow[] = [];
  const absent: ResourceRow[] = [];
  for (const resource of readResources(root, crs)) {
    if (resource.state !== "created") continue;
    const reconciler = reconcilers.find((r) => r.kind === resource.kind);
    const seen = reconciler === undefined ? "absent" : await reconciler.observe(resource);
    if (seen === "present") {
      recordResource(root, crs, {
        kind: resource.kind,
        ...(resource.id !== undefined ? { id: resource.id } : { path: resource.path as string }),
        state: "finished",
      });
      reused.push(resource);
    } else {
      absent.push(resource);
    }
  }
  const retry =
    head.state === "open" ? (ORDER.find((step) => !done(head.steps[step])) ?? null) : null;
  return { head, reused, absent, retry };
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

/**
 * Remove what `plan` lists. A dry run unless `confirm` is `true`. A harness folder needs its
 * name typed, and is removed only once it is empty: what the session did not make stays.
 */
export async function cleanup(
  root: string,
  crs: string,
  plan: readonly CleanupItem[],
  opts: CleanupOptions = {},
): Promise<CleanupAnswer> {
  const ledgered = cleanupPlan(root, crs);
  const known = (item: CleanupItem) =>
    ledgered.some((l) => l.kind === item.kind && l.id === item.id && l.path === item.path);
  const unknown = plan.find((item) => !known(item));
  if (unknown !== undefined) {
    throw new SessionError("invalid", "A cleanup removes only what the session made.");
  }
  const folder = plan.find((item) => item.kind === "harness-dir");
  if (folder !== undefined && opts.confirmName !== folder.confirmName) {
    throw new SessionError(
      "invalid",
      `Type the folder's name (${folder.confirmName}) to remove it.`,
    );
  }
  if (opts.confirm !== true) return { dryRun: true, removed: [...plan], kept: [] };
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
        case "upload": {
          if (item.path !== undefined && existsSync(item.path)) unlinkSync(item.path);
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
    } catch (err) {
      kept.push({ item, why: (err as Error).message.slice(0, 200) });
    }
  }
  return { dryRun: false, removed, kept };
}
