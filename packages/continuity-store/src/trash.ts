/**
 * Trash-and-undo clearing (design §2.6): user-facing "clear" NEVER
 * hard-deletes. Files move to `.crewhaus/trash/<timestamp>/…` preserving their
 * path relative to the `.crewhaus` directory, so `restore(<timestamp>)` can
 * put every file back exactly where it came from. Trash purge (7-day window
 * per the design) lives here as `purgeTrash` — SCHEDULING it is a
 * janitor/dream concern (the dream engine's phase-1 pass calls it), but the
 * layout knowledge stays in this one module.
 *
 * `moveToTrash` is exported as a reusable helper so other `.crewhaus` stores
 * (wiki-store, memory-store's clear verbs) can adopt the identical clearing
 * story later without re-deriving the layout.
 */
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CrewhausError } from "@crewhaus/errors";
import { appendContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { LOG_MAX_BYTES, readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { type AcquireLockOptions, withLock } from "./lock";
import { isWritersRecord, noteBroughtIn, stateScopeOf } from "./writers";

/**
 * Why the trash did not do what was asked: there is no such snapshot, something stands where
 * a file would go back, or it is not plain working memory kept in the trash's own folders.
 */
export type TrashErrorReason = "unknown" | "occupied" | "unsafe";

export class TrashError extends CrewhausError {
  override readonly name = "TrashError";
  readonly reason: TrashErrorReason;
  /**
   * What is in the way, relative to the `.crewhaus` dir and slash-separated; empty when no
   * one path is.
   */
  readonly paths: readonly string[];
  constructor(message: string, reason: TrashErrorReason = "unsafe", paths: readonly string[] = []) {
    super("config", message);
    this.reason = reason;
    this.paths = paths;
  }
}

export const TRASH_DIR_NAME = "trash";
/** Where working memory is kept, beside the trash: the one thing a snapshot holds. */
const STATE_DIR_NAME = "state";
/** Beside the snapshots: which command put one back, and when. It holds nothing of what it held. */
const RESTORED_REL = join(TRASH_DIR_NAME, "restored.jsonl");
/** What an operating system leaves in a folder it was shown: no snapshot's own. */
const DROPPING_REGEX = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;

/** The plan at `rel` by the folder it is in and its id, which is what a plan is known by. */
const PLAN_PLACE_REGEX = /^(.+\/plans)\/(plan-\d{4})-[^/]*\.md$/;

/** `2026-07-13T19-04-12` (+ optional `-N` collision suffix) — filesystem-safe
 *  ISO seconds, matching the design's clearing transcript. */
const TRASH_TS_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d+)?$/;

export type MoveToTrashResult = {
  /** The snapshot directory everything moved into. */
  readonly trashDir: string;
  /** The snapshot timestamp — the `restore()` handle. */
  readonly ts: string;
  /** Paths that were moved, relative to the `.crewhaus` dir, slash-separated. */
  readonly moved: readonly string[];
};

export type TrashSnapshot = {
  readonly ts: string;
  /**
   * Files inside the snapshot, relative to the `.crewhaus` dir, slash-separated. The record of
   * who wrote them (`writers.jsonl`) is none of them.
   */
  readonly files: readonly string[];
};

export type RestoreResult = {
  readonly ts: string;
  /** Restored file paths, relative to the `.crewhaus` dir, slash-separated. */
  readonly restored: readonly string[];
};

/** Where `path` is under `base`, as every answer here names it: slash-separated on every OS. */
function relOf(base: string, path: string): string {
  return relative(base, path).split(sep).join("/");
}

function trashTimestamp(now: () => Date): string {
  return now().toISOString().slice(0, 19).replace(/:/g, "-");
}

function assertUnder(absPath: string, root: string, what: string): void {
  // `relative()`, not a `${root}/` prefix: on Windows `resolve` produces
  // `C:\…\.crewhaus\state\focus.md`, which never startsWith `C:\…\.crewhaus/`,
  // so this refused every path that WAS under the root. It failed closed —
  // it refused to trash rather than trashing something outside — but that
  // made continuity clear/restore unusable on Windows entirely.
  const rel = relative(root, absPath);
  const outside = rel !== "" && (rel.startsWith("..") || isAbsolute(rel));
  if (outside) {
    throw new TrashError(
      `${what} "${absPath}" is outside the .crewhaus dir "${root}" — refusing to trash it`,
    );
  }
}

/** Whether a folder is there itself: a link to one is not it. */
async function isOwnFolder(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

/** Whether something is there, a link that leads nowhere included. */
export async function isThere(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

async function walkFiles(dir: string, base: string): Promise<string[]> {
  const out: string[] = [];
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw err;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const file of await walkFiles(full, base)) out.push(file);
    } else if (!DROPPING_REGEX.test(entry.name)) {
      out.push(relOf(base, full));
    }
  }
  return out;
}

/**
 * Refuse to move what {@link restoreFromTrash} would not put back: something reached through
 * a link, or that is, or holds, anything but folders and regular files.
 */
async function assertRestorable(abs: string, root: string): Promise<void> {
  const refuse = (path: string, what: string): never => {
    throw new TrashError(`"${path}" is not ${what} — nothing was cleared`, "unsafe", [
      relOf(root, path),
    ]);
  };
  for (let at = dirname(abs); relative(root, at) !== ""; at = dirname(at)) {
    if (!(await isOwnFolder(at))) refuse(at, "a folder of its own");
  }
  const files = (await isOwnFolder(abs))
    ? (await walkFiles(abs, abs)).map((rel) => join(abs, rel))
    : [abs];
  for (const file of files) {
    if (!(await lstat(file)).isFile()) refuse(file, "a regular file");
  }
}

/**
 * Move `paths` (files or whole directories) into a fresh trash snapshot under
 * `<crewhausDir>/trash/<ts>/`, preserving each path's location relative to
 * `crewhausDir`. Missing paths are skipped (clearing an empty store is a
 * no-op, not an error); paths outside `crewhausDir` — or inside the trash
 * itself — fail closed, and so does what a restore would refuse: a trash that
 * is a link, or a path that is one, holds one or is reached through one. Every
 * path is checked before the first one moves. The snapshot directory is only
 * created when at least one path actually moves. `beside` is one more file of the
 * snapshot, under the path it would have here, and is written before the first path moves.
 */
export async function moveToTrash(
  paths: readonly string[],
  crewhausDir: string,
  opts: {
    readonly now?: () => Date;
    readonly beside?: { readonly path: string; readonly text: string };
  } = {},
): Promise<MoveToTrashResult> {
  const now = opts.now ?? (() => new Date());
  const root = resolve(crewhausDir);
  const trashRoot = join(root, TRASH_DIR_NAME);
  if ((await isThere(trashRoot)) && !(await isOwnFolder(trashRoot))) {
    throw new TrashError(`"${trashRoot}" is not a folder of its own — refusing to trash into it`);
  }

  let ts = trashTimestamp(now);
  let trashDir = join(trashRoot, ts);
  for (let suffix = 2; existsSync(trashDir); suffix++) {
    ts = `${trashTimestamp(now)}-${suffix}`;
    trashDir = join(trashRoot, ts);
  }

  const going: string[] = [];
  for (const path of paths) {
    const abs = resolve(path);
    assertUnder(abs, root, "path");
    // Same separator bug as `assertUnder`, but this one fails OPEN: on
    // Windows `C:\…\trash\ts\f` never startsWith `C:\…\trash/`, so the guard
    // never fired and the trash could be moved into itself.
    const relToTrash = relative(trashRoot, abs);
    if (relToTrash === "" || !(relToTrash.startsWith("..") || isAbsolute(relToTrash))) {
      throw new TrashError(`path "${abs}" is inside the trash — refusing to trash the trash`);
    }
    if (!(await isThere(abs))) continue;
    await assertRestorable(abs, root);
    going.push(abs);
  }
  if (opts.beside !== undefined && going.length > 0) {
    const path = resolve(opts.beside.path);
    assertUnder(path, root, "path");
    await mkdir(trashDir, { recursive: true });
    const written = writeFileSafe(trashDir, relOf(root, path), opts.beside.text, {
      overwrite: false,
      createParents: true,
      mode: 0o600,
    });
    if (!written.ok) {
      await rm(trashDir, { recursive: true, force: true });
      throw new TrashError(`${written.reason} — nothing was cleared`, "unsafe", [
        relOf(root, path),
      ]);
    }
  }
  const moved: string[] = [];
  for (const abs of going) {
    const rel = relOf(root, abs);
    const dest = join(trashDir, rel);
    await mkdir(dirname(dest), { recursive: true });
    await rename(abs, dest);
    moved.push(rel);
  }
  return { trashDir, ts, moved };
}

/**
 * List every trash snapshot under `<crewhausDir>/trash/`, oldest first. A trash, or a
 * snapshot, that is a link is none.
 */
export async function listTrash(crewhausDir: string): Promise<readonly TrashSnapshot[]> {
  const trashRoot = join(resolve(crewhausDir), TRASH_DIR_NAME);
  if (!(await isOwnFolder(trashRoot))) return [];
  const entries = await readdir(trashRoot);
  const snapshots: TrashSnapshot[] = [];
  for (const entry of entries.filter((e) => TRASH_TS_REGEX.test(e)).sort()) {
    const snapshotDir = join(trashRoot, entry);
    if (!(await isOwnFolder(snapshotDir))) continue;
    const files = await walkFiles(snapshotDir, snapshotDir);
    snapshots.push({ ts: entry, files: files.filter((rel) => !isWritersRecord(rel)) });
  }
  return snapshots;
}

/** What stands where `rel` would go, relative to `root`: for a plan, any plan with its id. */
async function inPlaceOf(root: string, rel: string): Promise<string | undefined> {
  if (await isThere(join(root, rel))) return rel;
  const [, folder, id] = PLAN_PLACE_REGEX.exec(rel) ?? [];
  if (folder === undefined || !(await isOwnFolder(join(root, folder)))) return undefined;
  const names = (await readdir(join(root, folder))).sort();
  const same = names.find((name) => PLAN_PLACE_REGEX.exec(`${folder}/${name}`)?.[2] === id);
  return same === undefined ? undefined : `${folder}/${same}`;
}

/**
 * What {@link restoreFromTrash} would put back, or the {@link TrashError} it would refuse
 * with. Reads only. A snapshot goes back whole or not at all, and only when each of its
 * files is a regular one under `state/<spec>/`, every folder on the way to its place is a
 * folder and no link, and nothing is there already: for a plan, none with its id, whatever it
 * is called. What an operating system left in it
 * (`.DS_Store`) is no file of it: it neither goes back nor stands in the way. Nor is the
 * record of who wrote its files, which has to be a regular file too.
 */
export async function planRestore(ts: string, crewhausDir: string): Promise<readonly string[]> {
  if (!TRASH_TS_REGEX.test(ts)) {
    throw new TrashError(
      `invalid trash timestamp "${ts}" — expected YYYY-MM-DDTHH-MM-SS`,
      "unknown",
    );
  }
  const root = resolve(crewhausDir);
  const trashRoot = join(root, TRASH_DIR_NAME);
  const trashDir = join(trashRoot, ts);
  if (!(await isOwnFolder(trashRoot)) || !(await isOwnFolder(trashDir))) {
    throw new TrashError(`no trash snapshot "${ts}" under ${trashRoot}`, "unknown");
  }
  const files = await walkFiles(trashDir, trashDir);
  const folders = new Set<string>();
  for (const rel of files) {
    const parts = rel.split("/");
    if (parts[0] !== STATE_DIR_NAME || parts.length < 3) {
      throw new TrashError(
        `restore ${ts}: "${rel}" is not working memory — nothing was restored`,
        "unsafe",
        [rel],
      );
    }
    if (!(await lstat(join(trashDir, rel))).isFile()) {
      throw new TrashError(
        `restore ${ts}: "${rel}" is not a regular file — nothing was restored`,
        "unsafe",
        [rel],
      );
    }
    for (let at = dirname(rel); at !== "."; at = dirname(at)) folders.add(at);
  }
  for (const rel of folders) {
    const folder = join(root, rel);
    if ((await isThere(folder)) && !(await isOwnFolder(folder))) {
      throw new TrashError(
        `restore ${ts}: "${folder}" is not a folder of its own — nothing was restored`,
        "unsafe",
        [rel],
      );
    }
  }
  const restorable = files.filter((rel) => !isWritersRecord(rel));
  const occupied: string[] = [];
  for (const rel of restorable) {
    const there = await inPlaceOf(root, rel);
    if (there !== undefined && !occupied.includes(there)) occupied.push(there);
  }
  const first = occupied[0];
  if (first !== undefined) {
    const path = join(root, first);
    const what = restorable.includes(first)
      ? `would overwrite "${path}"`
      : `would bring back a plan with the id of "${path}"`;
    throw new TrashError(
      `restore ${ts} ${what} — move the current file aside first`,
      "occupied",
      occupied,
    );
  }
  return restorable;
}

/**
 * Why a snapshot can't go back now, or `undefined` when it can: {@link planRestore}'s own
 * answer, for a list that offers the restore. Reads only.
 */
export async function restoreBlockedBy(
  ts: string,
  crewhausDir: string,
): Promise<TrashError | undefined> {
  try {
    await planRestore(ts, crewhausDir);
    return undefined;
  } catch (err) {
    if (err instanceof TrashError) return err;
    throw err;
  }
}

/**
 * Move every file of snapshot `ts` back to its original location under
 * `crewhausDir`, as {@link planRestore} allows it: a refused restore moves
 * nothing (a clear made after the snapshot must not be silently clobbered). Who
 * wrote the files is said in their scope's record (`writers.jsonl`) before they move. All of it
 * is done under the lock of each scope the files go to, so a caller holds none of them.
 * The emptied snapshot directory is removed afterwards. With `cmd`, the command
 * that asked is recorded beside the snapshots, so {@link restoredBy} can say
 * later that it was this that took the snapshot out, and no purge.
 */
export async function restoreFromTrash(
  ts: string,
  crewhausDir: string,
  opts: {
    readonly cmd?: string;
    readonly now?: () => Date;
    readonly lock?: AcquireLockOptions;
  } = {},
): Promise<RestoreResult> {
  const root = resolve(crewhausDir);
  // Asked before a lock is made in any folder, and again once nobody else writes there.
  const planned = await planRestore(ts, crewhausDir);
  const restored = await withScopeLocks(
    root,
    planned,
    async () => putBack(root, ts, await planRestore(ts, crewhausDir)),
    opts.lock,
  );
  if (opts.cmd !== undefined) {
    const at = (opts.now?.() ?? new Date()).toISOString();
    const row = JSON.stringify({ v: 1, at, snapshot: ts, cmd: opts.cmd });
    // The files are back. If this can't be written, a link at its place for one, what is lost
    // is only the word that this command did it.
    appendContained(root, RESTORED_REL, `${row}\n`, { mode: 0o600, leafSymlink: "refuse" });
  }
  await rm(join(root, TRASH_DIR_NAME, ts), { recursive: true, force: true });
  return { ts, restored };
}

/** Move a snapshot's files back, once who wrote them is on record. */
async function putBack(root: string, ts: string, files: readonly string[]): Promise<string[]> {
  const trashDir = join(root, TRASH_DIR_NAME, ts);
  const refused = noteBroughtIn(root, trashDir, files);
  if (refused !== undefined) {
    throw new TrashError(`restore ${ts}: ${refused.reason} — nothing was restored`, "unsafe", [
      refused.record,
    ]);
  }
  const restored: string[] = [];
  for (const rel of files) {
    const dest = join(root, rel);
    await mkdir(dirname(dest), { recursive: true });
    await rename(join(trashDir, rel), dest);
    restored.push(rel);
  }
  return restored;
}

/**
 * Run `fn` under the lock of each live scope that `files` of the state directory `root` are
 * in, taken in one order, so that two callers never wait for each other. A scope in the trash
 * has none.
 *
 * First consumers: {@link restoreFromTrash}, and `crewhaus state restore --merge all`.
 */
export async function withScopeLocks<T>(
  root: string,
  files: readonly string[],
  fn: () => Promise<T>,
  lock: AcquireLockOptions = {},
): Promise<T> {
  const scopes = new Set<string>();
  for (const rel of files) {
    const at = stateScopeOf(rel);
    if (at !== undefined && !at.isTrash) scopes.add(at.scope);
  }
  const locked = [...scopes]
    .sort()
    .reduceRight<() => Promise<T>>(
      (inner, scope) => () => withLock(join(root, scope, ".lock"), inner, lock),
      fn,
    );
  return locked();
}

/** Whether command `cmd` put a snapshot back, as its restore recorded it. Reads only. */
export async function restoredBy(cmd: string, crewhausDir: string): Promise<boolean> {
  const root = resolve(crewhausDir);
  const file = join(root, RESTORED_REL);
  if (!(await isOwnFolder(join(root, TRASH_DIR_NAME)))) return false;
  if (!(await isThere(file))) return false;
  const rows = readRegularFile(file, LOG_MAX_BYTES, { followLinks: false });
  if (rows.kind !== "read") return false;
  return rows.text.split("\n").some((line) => {
    try {
      return (JSON.parse(line) as { cmd?: unknown } | null)?.cmd === cmd;
    } catch {
      return false; // a torn line
    }
  });
}

/** Default purge window (design §2.6: "trash is purged after 7 days"). */
export const TRASH_PURGE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type PurgeTrashResult = {
  /** Snapshot timestamps that were purged, oldest first. */
  readonly purged: readonly string[];
  /** Snapshots kept (younger than the window). */
  readonly kept: number;
};

/** Parse a trash snapshot timestamp (`YYYY-MM-DDTHH-MM-SS`, produced from
 *  `toISOString()`) back to epoch ms. Collision suffixes (`-N`) share the
 *  base timestamp. Returns null for a non-matching name. */
export function parseTrashTimestamp(ts: string): number | null {
  if (!TRASH_TS_REGEX.test(ts)) return null;
  const base = ts.slice(0, 19); // strip any -N collision suffix
  const iso = `${base.slice(0, 13)}:${base.slice(14, 16)}:${base.slice(17, 19)}Z`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Hard-delete every trash snapshot STRICTLY older than `olderThanMs`
 * (default {@link TRASH_PURGE_AFTER_MS} — the design's 7-day undo window).
 * A snapshot exactly at the boundary is KEPT: the undo window is inclusive,
 * so "purged after 7 days" never eats a restore attempted at 7 days sharp.
 * This is the one sanctioned hard delete in the clearing story — everything
 * in the trash already survived its undo window.
 */
export async function purgeTrash(
  crewhausDir: string,
  opts: { readonly olderThanMs?: number; readonly now?: () => Date } = {},
): Promise<PurgeTrashResult> {
  const olderThanMs = opts.olderThanMs ?? TRASH_PURGE_AFTER_MS;
  const now = opts.now ?? (() => new Date());
  const cutoff = now().getTime() - olderThanMs;
  const trashRoot = join(resolve(crewhausDir), TRASH_DIR_NAME);
  const snapshots = await listTrash(crewhausDir);
  const purged: string[] = [];
  let kept = 0;
  for (const snapshot of snapshots) {
    const ts = parseTrashTimestamp(snapshot.ts);
    if (ts === null) {
      kept += 1;
      continue; // unrecognized name — never delete what we can't date
    }
    if (ts < cutoff) {
      await rm(join(trashRoot, snapshot.ts), { recursive: true, force: true });
      purged.push(snapshot.ts);
    } else {
      kept += 1;
    }
  }
  return { purged, kept };
}
