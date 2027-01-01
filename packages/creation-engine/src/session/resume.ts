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
 * bytes are the ones the session wrote: a file a person has edited stays, and so does the
 * registry entry of the harness it is the spec of. It takes the files first, then the folder,
 * then the entry. Anything that is the harness's needs the folder's name typed and, once the
 * harness was registered, someone who may remove it; and it is never removed once a build of it
 * was activated, while it runs or something on it is at work, while its records cannot say so,
 * or while something keeps it as it is, such as GitHub access on record for it. Then nothing
 * goes at all, and the plan says so before anyone confirms.
 * The folder goes only when nothing but this setup's own records is left in it, and a folder
 * that was the person's before loses those records alone. What has to stay of the harness is
 * let go: the session still names it, and makes its harness in another folder next.
 */
import { existsSync, rmSync, unlinkSync } from "node:fs";
import { basename } from "node:path";
import type { CreationResourceKind } from "@crewhaus/control-contract";
import { HarnessHeldError } from "@crewhaus/harness-registry";
import { isBelow } from "../contained";
import { REFLECTION_RELEASED } from "../release";
import {
  KEPT,
  RETIRE_INSTEAD,
  cannotRead,
  clearOwnFolder,
  fileDigest,
  folderKept,
  harnessFolders,
  heldByRecords,
  isFileError,
  isOwnPath,
  isRealFolder,
  isShut,
  isThere,
  linkBetween,
  mayBeThere,
  notKnownMade,
  ownFolders,
  partWritten,
  removeEmptyParents,
  removeHarnessFolder,
  whileUnheld,
} from "./harness-folder";
import { type MadeStep, followMade, nextMade } from "./making";
import { unread } from "./sources";
import {
  type LeaseOptions,
  type ResourceRow,
  SessionError,
  type SessionHead,
  isHeld,
  ownsBytes,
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

/**
 * The default reconcilers: a clone is there or not, and a file is the session's own only
 * while its bytes are the ones the session set out to write, or the ones it was putting them
 * in place of. A harness folder the session was only about to make is left to its step, which
 * looks at what is there. A registry entry needs the registry.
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
      return ownsBytes(r, fileDigest(r.path)) ? "present" : "partial";
    },
  });
  return [
    { kind: "harness-dir", observe: () => "absent" },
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

/** The steps an open session runs, in order: the first not done is the one to retry. */
const ORDER = ["context", "discover", "reflect", "agreement", "generate"] as const;

const done = (state: string | undefined): boolean =>
  state === "succeeded" || state === "skipped" || state === "cancelled";

/** A step that was started and did not end well. */
const UNFINISHED: ReadonlySet<string | undefined> = new Set([
  "working",
  "unknown",
  "failed",
  "needs-user-action",
]);

export type ResumePlan = {
  readonly head: SessionHead;
  readonly reused: readonly ResourceRow[];
  readonly absent: readonly ResourceRow[];
  /** The first step that is not done, or `null` when every one is. */
  readonly retry: (typeof ORDER)[number] | MadeStep | null;
};

/**
 * The first step of a session that is not done, or `null` when every one is. Once it made its
 * harness, that is what the harness as it is now still needs before it runs.
 */
export function nextStep(root: string, crs: string, head: SessionHead): ResumePlan["retry"] {
  if (head.state !== "open") return nextMade(root, head);
  // One that was asked to make the harness and did not finish goes on there.
  if (UNFINISHED.has(head.steps["generate"])) return "generate";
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
 * Reconcile the session's unfinished resources, and the steps on its harness that a stop left
 * open, then name the step to retry. A resource that is there is recorded finished (reused);
 * one that is absent is left to its step. A build or a rehearsal that ended is read back from
 * the harness's own records and never started a second time.
 * Refused `busy` while the command that was changing the session still runs.
 */
export async function resume(
  root: string,
  crs: string,
  reconcilers: readonly Reconciler[],
  opts: Pick<LeaseOptions, "probe" | "now"> & { readonly cmd?: string } = {},
): Promise<ResumePlan> {
  const { cmd, ...lease } = opts;
  const command = { kind: "creation.resume", cmd } as const;
  return underLease(
    root,
    crs,
    { what: "picking it up again", state: "live", ...lease, command },
    async () => {
      const reused: ResourceRow[] = [];
      const absent: ResourceRow[] = [];
      for (const resource of readResources(root, crs)) {
        if (resource.state !== "created") continue;
        const reconciler = reconcilers.find((r) => r.kind === resource.kind);
        const seen = reconciler === undefined ? "absent" : await reconciler.observe(resource);
        if (seen === "present") {
          const { at: _at, replaces, ...row } = resource;
          // A stop before the new bytes were written: the file still holds the ones before.
          const held = replaces !== undefined ? fileDigest(resource.path ?? "") : undefined;
          const sha256 = held ?? row.sha256;
          recordResource(root, crs, {
            ...row,
            ...(sha256 !== undefined ? { sha256 } : {}),
            state: "finished",
          });
          reused.push(resource);
        } else {
          absent.push(resource);
        }
      }
      followMade(root, crs, {
        ...(cmd !== undefined ? { cmd } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
      });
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
  /** The harness, its folder or a file in it: the folder's name, which a person types. */
  readonly confirmName?: string;
};

type Kept = { readonly item: CleanupItem; readonly why: string };

/** Files first, then the folder they are in, then the registry entry that shows it. */
const TURN: Partial<Record<CreationResourceKind, number>> = {
  "harness-dir": 1,
  "registry-entry": 2,
};

const HARNESS_FILES: ReadonlySet<CreationResourceKind> = new Set([
  "spec-file",
  "eval-file",
  "knowledge-file",
]);

const HARNESS_KINDS: ReadonlySet<CreationResourceKind> = new Set([
  ...HARNESS_FILES,
  "harness-dir",
  "registry-entry",
]);

/** The harness folder an item is, names or is in; `undefined` for a thing of the session's. */
function folderOf(item: CleanupItem, folders: readonly string[]): string | undefined {
  const { kind, path } = item;
  if (path === undefined) return undefined;
  if (kind === "harness-dir" || kind === "registry-entry") return path;
  return HARNESS_FILES.has(kind) ? folders.find((dir) => isBelow(dir, path)) : undefined;
}

/**
 * Everything the session made and has not removed, in the order a cleanup takes it. Pure:
 * some of it may have to stay, and {@link cleanupPlan} says what can go.
 */
export function madeItems(root: string, crs: string): readonly CleanupItem[] {
  const rows = readResources(root, crs);
  const folders = harnessFolders(rows);
  return rows
    .filter((r) => r.state !== "removed" && r.own !== true && !notKnownMade(r))
    .reverse()
    .sort((a, b) => (TURN[a.kind] ?? 0) - (TURN[b.kind] ?? 0))
    .map((r) => {
      const item = {
        kind: r.kind,
        ...(r.id !== undefined ? { id: r.id } : {}),
        ...(r.path !== undefined ? { path: r.path } : {}),
      };
      const folder = folderOf(item, folders);
      return { ...item, ...(folder !== undefined ? { confirmName: basename(folder) } : {}) };
    });
}

/**
 * What a whole cleanup takes: everything, less what an earlier one left behind while the
 * harness is in another folder now. With no harness there, that can go as well.
 */
function cleanable(root: string, crs: string): readonly CleanupItem[] {
  const rows = readResources(root, crs).filter((r) => HARNESS_KINDS.has(r.kind));
  const made = madeItems(root, crs);
  // One it was only about to make is no harness it has.
  if (!rows.some((r) => isHeld(r) && !notKnownMade(r))) return made;
  const left = rows.filter((r) => r.state === "released");
  return made.filter((item) => !left.some((r) => r.kind === item.kind && r.path === item.path));
}

/** Why a harness folder is kept as it is, by folder, in the words of the head that asked. */
type Holds = ReadonlyMap<string, string>;

/** A file of a harness that has to stay; its registry entry says why, and what ends that. */
const WITH_HARNESS = "it stays as long as the harness keeps its place on Home's list";
/** Anything else a cleanup that cannot remove the harness leaves for later. */
const LATER = "it goes when the harness can be removed";

const UNREADABLE = "it cannot be read now";
const LINKED = "a folder on the way to it is a link";
const EDITED = "it was edited after the session wrote it";

/**
 * Why one thing stays, once the paths in `gone` are removed; `undefined` when it can go. One
 * that cannot be looked at now stays for that reason, and says nothing about the rest.
 */
function keptFor(
  root: string,
  crs: string,
  item: CleanupItem,
  gone: ReadonlySet<string>,
): string | undefined {
  try {
    return whyKept(root, crs, item, gone);
  } catch (err) {
    if (!isFileError(err)) throw err;
    return UNREADABLE;
  }
}

function whyKept(
  root: string,
  crs: string,
  item: CleanupItem,
  gone: ReadonlySet<string>,
): string | undefined {
  const rows = readResources(root, crs);
  const { kind, path } = item;
  switch (kind) {
    case "connection":
      return "a connection is removed from its own screen";
    case "clone":
      // A clone lives in the session's own work folder; anything else is not removed.
      return path !== undefined && isBelow(sessionPaths(root, crs).dir, path)
        ? undefined
        : "it is not in the session's folder";
    case "upload":
    case "spec-file":
    case "eval-file":
    case "knowledge-file": {
      if (path === undefined) return "it is not in the session's folder";
      const top =
        kind === "upload" ? sessionPaths(root, crs).dir : folderOf(item, harnessFolders(rows));
      if (top === undefined) return "it is not in the session's folder";
      if (kind !== "upload" && isThere(top) && !isOwnPath(top)) return LINKED;
      if (linkBetween(top, path)) return LINKED;
      if (!isThere(path)) return undefined;
      const row = rows.find((r) => r.kind === kind && r.path === path);
      if (ownsBytes(row, fileDigest(path))) return undefined;
      return cannotRead(path) ? UNREADABLE : EDITED;
    }
    case "harness-dir":
      if (path === undefined || !isThere(path)) return undefined;
      return isOwnPath(path) ? folderKept(path, crs, rows, gone) : LINKED;
    case "registry-entry": {
      const spec = rows.find(
        (r) =>
          r.kind === "spec-file" &&
          r.state !== "removed" &&
          r.path !== undefined &&
          path !== undefined &&
          isBelow(path, r.path),
      );
      const at = spec?.path;
      if (at === undefined) return undefined;
      if (gone.has(at) || !isThere(at)) return undefined;
      return ownsBytes(spec, fileDigest(at))
        ? "its spec is still there"
        : "its spec was changed and kept";
    }
  }
}

/** A folder that is, or may be, a person's own, as a cleanup names it when something stays. */
const ownFolderItem = (dir: string): CleanupItem => ({
  kind: "harness-dir",
  path: dir,
  confirmName: basename(dir),
});

/**
 * Why a person's own folder is not left as it was before, or `undefined`: this setup's records
 * stay in it, or something this setup did not make is there. Never an error.
 */
function ownFolderKept(
  dir: string,
  crs: string,
  rows: readonly ResourceRow[],
  gone: ReadonlySet<string>,
): string | undefined {
  if (isShut(dir)) return UNREADABLE;
  try {
    const why = isRealFolder(dir) ? folderKept(dir, crs, rows, gone) : undefined;
    // The file itself is named as kept, and its folder was never the session's.
    return why === KEPT.ours ? undefined : why;
  } catch (err) {
    if (!isFileError(err)) throw err;
    return UNREADABLE;
  }
}

/**
 * What a stop left that nothing can say is the session's: a folder it was about to make, less
 * the ones in `named`, and a file it was part way through writing. Pure.
 */
function leftByAStop(rows: readonly ResourceRow[], named: ReadonlySet<string>): readonly Kept[] {
  const folders = rows
    .filter((r) => notKnownMade(r) && !named.has(r.path as string) && mayBeThere(r.path as string))
    .map((r) => ({ item: ownFolderItem(r.path as string), why: KEPT.unsure }));
  const all = harnessFolders(rows);
  const files = partWritten(rows).map(({ kind, path }) => {
    const folder = folderOf({ kind, path }, all);
    const confirmName = folder !== undefined ? { confirmName: basename(folder) } : {};
    return { item: { kind, path, ...confirmName }, why: KEPT.partWritten };
  });
  return [...files, ...folders];
}

/**
 * What would go, in order, and what would stay and why, with only `items` asked for. A
 * `whole` cleanup also names what stays that is not the session's to remove. Nothing of a
 * harness in `holds` goes; its registry entry, or each thing when that is not asked for,
 * says why. Pure.
 */
function judged(
  root: string,
  crs: string,
  items: readonly CleanupItem[],
  whole = true,
  holds: Holds = new Map(),
): { readonly go: readonly CleanupItem[]; readonly kept: readonly Kept[] } {
  const gone = new Set<string>();
  const go: CleanupItem[] = [];
  const kept: Kept[] = [];
  const rows = readResources(root, crs);
  const folders = harnessFolders(rows);
  const listed = new Set(items.flatMap((i) => (i.kind === "registry-entry" ? [i.path] : [])));
  const heldFor = (item: CleanupItem): string | undefined => {
    const dir = folderOf(item, folders);
    const hold = dir !== undefined ? holds.get(dir) : undefined;
    if (hold === undefined) return undefined;
    return item.kind === "registry-entry" || !listed.has(dir) ? hold : WITH_HARNESS;
  };
  for (const item of items) {
    const why = heldFor(item) ?? keptFor(root, crs, item, gone);
    if (why !== undefined) {
      kept.push({ item, why });
      continue;
    }
    if (item.path !== undefined && item.kind !== "registry-entry") gone.add(item.path);
    go.push(item);
  }
  for (const dir of whole ? ownFolders(rows) : []) {
    const why = ownFolderKept(dir, crs, rows, gone);
    if (why !== undefined) kept.push({ item: ownFolderItem(dir), why });
  }
  if (whole) kept.push(...leftByAStop(rows, keptFolders(kept)));
  return { go, kept };
}

const keptFolders = (kept: readonly Kept[]): ReadonlySet<string> =>
  new Set(kept.flatMap(({ item }) => (item.kind === "harness-dir" ? [item.path as string] : [])));

/** What a cleanup would remove now: only what the ledger names and can go, in order. Pure. */
export function cleanupPlan(root: string, crs: string): readonly CleanupItem[] {
  return judged(root, crs, cleanable(root, crs)).go;
}

/** What a cleanup would leave now, and why each thing stays. Pure. */
export function cleanupKept(root: string, crs: string): readonly Kept[] {
  return judged(root, crs, madeItems(root, crs)).kept;
}

/** What an earlier cleanup had to leave and still is there, and why. Pure. */
export function leftBehind(root: string, crs: string): readonly Kept[] {
  const left = new Set(
    readResources(root, crs)
      .filter((r) => r.state === "released")
      .map((r) => `${r.kind}:${r.path}`),
  );
  if (left.size === 0) return [];
  return cleanupKept(root, crs).filter(({ item }) => left.has(`${item.kind}:${item.path}`));
}

/**
 * Whether a cleanup took the harness: its spec or its registry entry went, and the harness
 * is in no folder now. Pure.
 */
export function harnessRemoved(root: string, crs: string): boolean {
  const rows = readResources(root, crs);
  const specs = rows.filter((r) => r.kind === "spec-file" && r.state !== "removed");
  if (specs.some(isHeld)) return false;
  const dir = specs.length > 0 ? readSession(root, crs).head.harness?.dir : undefined;
  // A spec that a cleanup left is the harness still, unless it was made elsewhere since.
  if (specs.some((r) => dir === undefined || isBelow(dir, r.path as string))) return false;
  return rows.some(
    (r) => (r.kind === "spec-file" || r.kind === "registry-entry") && r.state === "removed",
  );
}

/** What the head that asks knows of the harness a cleanup would remove. */
export type HarnessChecks = {
  /** Whether the folder's harness is in the registry now. */
  readonly registered: (dir: string) => boolean;
  /** Whether the caller may remove that harness: what removing it from Home asks for. */
  readonly mayRemove: (harness: {
    readonly dir: string;
    readonly id: string | null;
  }) => boolean | Promise<boolean>;
  readonly running: (dir: string) => boolean | Promise<boolean>;
  /**
   * Why Home keeps the folder's harness as it is, and what ends that, in words anyone who may
   * see the session can be told; `undefined` when nothing does.
   */
  readonly held?: (dir: string) => string | undefined;
};

export type CleanupOptions = {
  /** `true` removes; anything else answers what would be removed. */
  readonly confirm?: boolean;
  /** The harness folder's name, typed: what is the harness's goes only when it matches. */
  readonly confirmName?: string;
  /** Removes a registry entry by its harness folder or id. */
  readonly unregister?: (key: string) => void | Promise<void>;
  /** Without it, nothing of a harness that was ever registered is removed. */
  readonly harness?: HarnessChecks;
  /** The receipt it runs under. */
  readonly cmd?: string;
};

export type CleanupAnswer = {
  readonly dryRun: boolean;
  readonly removed: readonly CleanupItem[];
  readonly kept: readonly Kept[];
  /** A dry run whose cleanup would be refused: the harness is kept, so nothing goes. */
  readonly blocked?: true;
};

/** Who may remove a harness this session made, in the words both heads answer. */
export const ONLY_OWNER_REMOVES = "Only this harness's owner can remove it.";

/**
 * Remove what `plan` lists. A dry run unless `confirm` is `true`. A file goes only while its
 * bytes are the ones the session wrote, the folder only when nothing but this setup's own
 * records is left in it, and the registry entry only once the spec is gone. A plan that
 * leaves out nothing that can go is answered with everything that stays, too.
 */
export async function cleanup(
  root: string,
  crs: string,
  plan: readonly CleanupItem[],
  opts: CleanupOptions = {},
): Promise<CleanupAnswer> {
  const command = { kind: "creation.cleanup", cmd: opts.cmd } as const;
  return underLease(root, crs, { what: "cleaning up", state: "any", command }, () =>
    cleanupUnderLease(root, crs, plan, opts),
  );
}

/** Refuse a cleanup of the harness that this caller, this moment or this name does not allow. */
async function checkHarness(
  root: string,
  crs: string,
  asked: readonly CleanupItem[],
  named: readonly CleanupItem[],
  hold: string | undefined,
  opts: CleanupOptions,
): Promise<void> {
  const rows = readResources(root, crs);
  const folders = harnessFolders(rows);
  const touched = new Set(
    asked.map((item) => folderOf(item, folders)).filter((dir) => dir !== undefined),
  );
  const { harness } = readSession(root, crs).head;
  for (const dir of touched) {
    const id = harness?.dir === dir ? harness.id : null;
    const registered =
      id !== null ||
      rows.some((r) => r.kind === "registry-entry" && r.path === dir && r.state !== "created") ||
      (opts.harness?.registered(dir) ?? rows.some((r) => r.kind === "registry-entry"));
    if (registered && (await opts.harness?.mayRemove({ dir, id })) !== true) {
      throw new SessionError("forbidden", ONLY_OWNER_REMOVES);
    }
  }
  const unnamed = named.find(
    (item) => item.confirmName !== undefined && item.confirmName !== opts.confirmName,
  );
  if (unnamed !== undefined) {
    throw new SessionError(
      "invalid",
      `Type the folder's name (${unnamed.confirmName}) to remove it.`,
    );
  }
  if (hold !== undefined) throw new SessionError("conflict", hold);
  for (const dir of touched) {
    if (existsSync(dir) && (await opts.harness?.running(dir)) === true) {
      throw new SessionError("conflict", "It is running. Stop it first.");
    }
  }
}

async function cleanupUnderLease(
  root: string,
  crs: string,
  plan: readonly CleanupItem[],
  opts: CleanupOptions,
): Promise<CleanupAnswer> {
  const made = madeItems(root, crs);
  const asks = (item: CleanupItem) =>
    plan.some((p) => p.kind === item.kind && p.id === item.id && p.path === item.path);
  if (plan.length > made.filter(asks).length) {
    throw new SessionError("invalid", "A cleanup removes only what the session made.");
  }
  const all = cleanable(root, crs);
  const whole = judged(root, crs, all).go.every(asks);
  const items = whole ? all : made.filter(asks);
  const folders = harnessFolders(readResources(root, crs));
  const isActivated = readSession(root, crs).head.state === "activated";
  const holds = new Map<string, string>();
  for (const dir of new Set(items.map((item) => folderOf(item, folders)))) {
    const hold =
      dir === undefined
        ? undefined
        : isActivated
          ? RETIRE_INSTEAD
          : (heldByRecords(dir) ?? opts.harness?.held?.(dir));
    if (dir !== undefined && hold !== undefined) holds.set(dir, hold);
  }
  const { go, kept: stays } = judged(root, crs, items, whole, holds);
  if (opts.confirm !== true) {
    // Another harness of this setup can still go, by its own name.
    if (holds.size > 0 && !go.some((item) => item.confirmName !== undefined)) {
      const later = go.map((item) => ({ item, why: LATER }));
      return { dryRun: true, removed: [], kept: [...later, ...stays], blocked: true };
    }
    // A dry run removes nothing, so it lists the harness before anyone types its name.
    return { dryRun: true, removed: go, kept: stays };
  }
  // Asked for by itself, a thing needs its name even when it would have to stay.
  const names = new Set([
    ...go.map((item) => item.confirmName).filter((name) => name !== undefined),
    ...[...holds.keys()].map((dir) => basename(dir)),
  ]);
  // Two folders an earlier cleanup left: the name that was typed says which one this is about.
  const about = (item: CleanupItem): boolean =>
    !whole ||
    item.confirmName === undefined ||
    item.confirmName === opts.confirmName ||
    !names.has(opts.confirmName ?? "");
  const hold = items
    .filter(about)
    .map((item) => holds.get(folderOf(item, folders) ?? ""))
    .find((why) => why !== undefined);
  await checkHarness(root, crs, items, (whole ? go : items).filter(about), hold, opts);
  const removed: CleanupItem[] = [];
  const kept: Kept[] = [];
  /** The harness is the person's now: the session names it and goes on in another folder. */
  const release = (item: CleanupItem): void => {
    if (!whole || item.path === undefined || !HARNESS_KINDS.has(item.kind)) return;
    const row = readResources(root, crs).find((r) => r.kind === item.kind && r.path === item.path);
    const { at: _, ...held } = row ?? { at: "", kind: item.kind, path: item.path, own: true };
    recordResource(root, crs, { ...held, state: "released" });
  };
  const own = ownFolders(readResources(root, crs));
  /** What was tried and how it went, so what is judged by its folder is tried once. */
  const tried = new Set<CleanupItem>();
  const wentOrStayed = (item: CleanupItem, why: string | undefined): void => {
    if (why !== undefined) {
      kept.push({ item, why });
      release(item);
      return;
    }
    recordResource(root, crs, {
      kind: item.kind,
      ...(item.id !== undefined ? { id: item.id } : { path: item.path as string }),
      state: "removed",
    });
    removed.push(item);
  };
  /**
   * Remove a harness's files in one go, with its records locked and looked at again: what was
   * activated or began since this cleanup looked keeps every one of them.
   */
  const removeFiles = async (dir: string): Promise<void> => {
    const files = items.filter(
      (item) => HARNESS_FILES.has(item.kind) && about(item) && folderOf(item, folders) === dir,
    );
    const held = await whileUnheld(dir, () => {
      for (const item of files) {
        tried.add(item);
        let why = keptFor(root, crs, item, new Set());
        try {
          if (why === undefined) removeFile(root, crs, item);
        } catch {
          why = "it could not be removed";
        }
        wentOrStayed(item, why);
      }
    });
    if (held !== undefined) throw new SessionError("conflict", held);
  };
  for (const item of items) {
    if (tried.has(item)) continue;
    if (!about(item)) {
      kept.push({ item, why: "it is in another folder, which has its own name to type" });
      continue;
    }
    const dir = HARNESS_FILES.has(item.kind) ? folderOf(item, folders) : undefined;
    if (dir !== undefined) {
      await removeFiles(dir);
      continue;
    }
    try {
      // Looked at again here: what came before it in this cleanup is gone by now.
      const why = keptFor(root, crs, item, new Set()) ?? (await remove(root, crs, item, opts));
      wentOrStayed(item, why);
    } catch (err) {
      // Access recorded since this cleanup looked: the entry stays, and the words say what ends it.
      const why = err instanceof HarnessHeldError ? err.forAnyone : "it could not be removed";
      kept.push({ item, why });
      release(item);
    }
  }
  for (const dir of whole ? own : []) {
    const item = ownFolderItem(dir);
    let why: string | undefined = "this setup's records in it could not be removed";
    try {
      why =
        (await clearOwnFolder(dir, crs, readResources(root, crs))) ??
        ownFolderKept(dir, crs, readResources(root, crs), new Set());
    } catch {}
    if (why === KEPT.ours) continue;
    if (why !== undefined) {
      kept.push({ item, why });
      release(item);
    } else if (readResources(root, crs).some((r) => r.own === true && r.path === dir)) {
      recordResource(root, crs, { kind: "harness-dir", path: dir, state: "removed" });
    }
  }
  if (whole) kept.push(...leftByAStop(readResources(root, crs), keptFolders(kept)));
  return { dryRun: false, removed, kept };
}

/** Remove one thing that can go. Answers why it stayed after all, or `undefined`. */
async function remove(
  root: string,
  crs: string,
  item: CleanupItem,
  opts: CleanupOptions,
): Promise<string | undefined> {
  const path = item.path as string;
  switch (item.kind) {
    case "registry-entry":
      if (opts.unregister === undefined) return "the registry is not reachable here";
      await opts.unregister(item.path ?? (item.id as string));
      return undefined;
    case "clone":
      rmSync(path, { recursive: true, force: true });
      return undefined;
    case "harness-dir":
      return isThere(path) ? removeHarnessFolder(path, crs, readResources(root, crs)) : undefined;
    case "connection":
      return undefined;
    default:
      removeFile(root, crs, item);
      return undefined;
  }
}

/** Remove one file that can go, and the empty folders it leaves in a harness. */
function removeFile(root: string, crs: string, { kind, path = "" }: CleanupItem): void {
  if (isThere(path)) unlinkSync(path);
  const top = folderOf({ kind, path }, harnessFolders(readResources(root, crs)));
  if (top !== undefined) removeEmptyParents(top, path);
}
