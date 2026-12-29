/**
 * The machine-wide harness registry — one JSON document
 * (`<registryRoot>/harnesses.json`, format v2) listing every harness the
 * user has registered on this machine, plus scan roots and group
 * definitions.
 *
 * Roots and switches:
 *   - registry root: `CREWHAUS_REGISTRY_ROOT` (the DIRECTORY containing
 *     `harnesses.json`), default `~/.crewhaus`; an explicit `root` option
 *     wins over the env var.
 *   - `CREWHAUS_NO_REGISTRY=1` — global opt-out: every write becomes a
 *     no-op while reads keep working.
 *
 * Write discipline (the watchme-store registry posture, promoted):
 *   - atomic tmp+rename with a per-writer-unique tmp name, file mode 0600,
 *     directory mode 0700;
 *   - read-merge-write with a small fingerprint-checked retry loop so two
 *     same-machine writers do not lose each other's rows;
 *   - vanished directories are NEVER silently pruned — `list()` stamps
 *     `missingSince` (and clears it when the dir is back), and only an
 *     explicit `remove()` deletes a row.
 *
 * watchme interop: `seedFromWatchme()` merges the legacy watchme registry
 * in once (idempotent, safe every boot), and `upsert`/`relocate` MIRROR
 * freshness (dir/specName/target) onto a watchme row that ALREADY exists,
 * best-effort. Hangar-side writes never create a watchme row, never delete
 * one, and never touch `share`/`agentId` — watchme membership means
 * "explicitly watched" and belongs to the watchme verbs (`watchme start`,
 * `watchme stop --forget`) alone. The mirror uses `@crewhaus/watchme-store`'s
 * own API — this package never touches the watchme file format directly.
 */
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { openHarnessRegistry as openWatchmeRegistry } from "@crewhaus/watchme-store";
import type { HarnessEntry as WatchmeHarnessEntry } from "@crewhaus/watchme-store";
import {
  EMPTY_DOC,
  HARNESS_ID_RE,
  REGISTRY_FILENAME,
  asRecord,
  fingerprintPath,
  isWellFormedHome,
  mintHarnessId,
  normalizeDoc,
  sleepSync,
  sortDoc,
} from "./doc.js";
import {
  HOME_ACCESS_REL,
  type RecordedAccess,
  readRecordedAccess,
  unbindCommand,
} from "./github-access.js";
import { readHarnessIdentityFile } from "./identity.js";
import type {
  GroupDef,
  HangarHarnessEntry,
  HangarRegistryDoc,
  HarnessKind,
  HarnessOrigin,
  ScanRoot,
} from "./types.js";

export type OpenHangarRegistryOptions = {
  /** Directory containing `harnesses.json`. Wins over the env var. */
  readonly root?: string;
  /** Root of the legacy watchme registry (for seed + write-through).
   *  Default: `CREWHAUS_WATCHME_ROOT` or `~/.crewhaus/watchme`. */
  readonly watchmeRoot?: string;
  /** Clock (epoch ms); injected so tests are deterministic. */
  readonly now?: () => number;
  /** Environment to consult; defaults to `process.env`. When supplied it is
   *  used EXCLUSIVELY, so tests are isolated from the real environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Receives one line per best-effort failure (watchme write-through).
   *  Default: silent — hooks run on every CLI command and must stay quiet. */
  readonly onWarn?: (message: string) => void;
  /** Internal test seam: invoked after every document read inside the
   *  read-merge-write loop (used to exercise the concurrent-writer retry). */
  readonly hooks?: { readonly afterRead?: () => void };
  /** Home's root, for the id map a re-keyed row is recorded in and the GitHub access Home
   *  records for a row's id. Default: `CREWHAUS_HANGAR_ROOT`, else `<registry root>/hangar`. */
  readonly hangarRoot?: string;
};

/**
 * Whether a row counts as adopted on this machine for a group start: it carries a
 * well-formed `home` ({@link isWellFormedHome}); or, never moved to another directory
 * (`relocatedAt`), it was registered strictly before `adoptionSince`, or `adoptionSince` is
 * absent (no write from a registry that knows adoption has happened, so every row predates
 * it).
 */
export function isAdopted(entry: HangarHarnessEntry, adoptionSince: string | undefined): boolean {
  if (isWellFormedHome(entry.home)) return true;
  if (typeof entry.relocatedAt === "string") return false;
  if (adoptionSince === undefined) return true;
  const registered = Date.parse(entry.registeredAt);
  const since = Date.parse(adoptionSince);
  if (!Number.isFinite(registered) || !Number.isFinite(since)) return false;
  return registered < since;
}

/**
 * Whether Home runs this harness's own code for it (its `node_modules/.bin/crewhaus` for
 * Home's jobs, its spec library for Home's spec checks): only when the row carries a
 * well-formed `home` ({@link isWellFormedHome}), which only `crewhaus harness adopt` writes
 * and a relocation removes. A row counted as
 * adopted for a group start because it predates adoption does not.
 *
 * First consumers: Home's job runner and its spec checks.
 */
export function runsOwnCode(entry: HangarHarnessEntry): boolean {
  return isWellFormedHome(entry.home);
}

/**
 * A row stays as it is while Home records GitHub access for its id. The message names the
 * bindings and the command that ends them. `forAnyone` says it without the folder of another
 * Home, for a caller who does not manage this one.
 */
export class HarnessHeldError extends Error {
  override readonly name = "HarnessHeldError";
  constructor(
    message: string,
    readonly forAnyone: string = message,
  ) {
    super(message);
  }
}

/**
 * The list of harnesses is there and does not say which ones it holds: it could not be read,
 * or it is not a list. Thrown to a reader that asked to be told
 * ({@link ReadOptions.unreadable}), and by every write but `upsert` that would put a new list
 * in its place: a person may be able to repair it.
 */
export class RegistryUnreadableError extends Error {
  override readonly name = "RegistryUnreadableError";
  constructor(readonly path: string) {
    super(`harness-registry: ${path} cannot be read as a list of harnesses`);
  }
}

/**
 * The row of the harness at `dir`: the one under that spelling, else the one whose folder is
 * the same place, so a link to a harness's folder is not a second harness.
 */
function rowAt(rows: readonly HangarHarnessEntry[], dir: string): HangarHarnessEntry | undefined {
  const real = (path: string): string | undefined => {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  };
  const exact = rows.find((e) => e.dir === dir);
  const place = exact === undefined ? real(dir) : undefined;
  return exact ?? (place !== undefined ? rows.find((e) => real(e.dir) === place) : undefined);
}

/** A spec name as a slug: lower-kebab, letters and digits. */
export function slugOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "harness" : slug;
}

/** A slug no other row holds: `name`, then `name-2`, `name-3`… */
function uniqueSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Fields accepted by {@link HangarRegistry.upsert}. Only `dir` is
 *  required; callers supply `specName`/`target` (no spec parsing here). */
export type UpsertFields = {
  readonly dir: string;
  readonly specName?: string;
  readonly target?: string;
  /** Recorded on first registration only; refreshes never rewrite it. */
  readonly origin?: HarnessOrigin;
  readonly originDetail?: string;
  readonly kind?: HarnessKind;
  readonly watchme?: { readonly share: boolean };
  readonly remotes?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** Initial value for new entries; ignored on refresh (use `setGroups`). */
  readonly groups?: readonly string[];
  /** Initial value for new entries; ignored on refresh (use `setTags`). */
  readonly tags?: readonly string[];
  /** Initial value for new entries; ignored on refresh (use `setPinned`). */
  readonly pinned?: boolean;
  /** Initial value for new entries; ignored on refresh (use `setNotes`). */
  readonly notes?: string;
};

export type ReadOptions = {
  /**
   * What a list that is there and cannot be read answers: nothing registered (the default),
   * or a thrown {@link RegistryUnreadableError}, for a reader whose next step must tell the
   * two apart. No file at all is an empty list either way.
   */
  readonly unreadable?: "empty" | "throw";
};

export type ListOptions = ReadOptions & {
  /** Include entries whose dir is currently missing (default true — a
   *  vanished harness is surfaced with `missingSince`, never hidden). */
  readonly includeMissing?: boolean;
};

export type RegisterHookFields = {
  readonly dir: string;
  readonly specName?: string;
  readonly target?: string;
  /** Which command touched the harness, e.g. `run|compile|eval|dev`. */
  readonly originDetail: string;
};

export type RegisterHookResult = {
  readonly ok: boolean;
  readonly id?: string;
  readonly error?: string;
};

/**
 * A group's members in BOOT order.
 *
 * Two tiers, because a fleet is rarely fully ordered: everything with a
 * declared `groupOrder[group]` first, ascending, then everything without
 * one. Inside a tier the sort is by spec name — an arbitrary but STABLE
 * choice, so the same fleet walks the same way on every machine and a
 * `--group` start is reproducible rather than registry-insertion-ordered.
 */
export function sortGroupMembers(
  group: string,
  entries: readonly HangarHarnessEntry[],
): HangarHarnessEntry[] {
  return entries
    .filter((e) => e.groups.includes(group))
    .sort((a, b) => {
      const ao = a.groupOrder?.[group];
      const bo = b.groupOrder?.[group];
      if (ao !== bo) {
        if (ao === undefined) return 1;
        if (bo === undefined) return -1;
        return ao - bo;
      }
      return a.specName.localeCompare(b.specName) || a.dir.localeCompare(b.dir);
    });
}

export type HangarRegistry = {
  /** Absolute path of the registry file. */
  readonly path: string;
  /** True when `CREWHAUS_NO_REGISTRY` disabled all writes. */
  readonly disabled: boolean;
  /** All entries, missing-dir state freshly stamped (and persisted, along
   *  with any pending v1 lift, unless writes are disabled). An unwritable
   *  registry root degrades to the computed, un-persisted view (reported
   *  via `onWarn`) — a read surface never fails on a persist error. */
  list(opts?: ListOptions): HangarHarnessEntry[];
  /** Look up by absolute dir (or a link to it) or `hrn_` id; liveness is recomputed for
   *  the returned entry but nothing is persisted. */
  get(dirOrId: string, opts?: ReadOptions): HangarHarnessEntry | undefined;
  /** Upsert keyed by absolute dir; a link to a listed directory refreshes its row. New
   *  entries mint a stable id; refreshes keep `registeredAt`/`origin` and the user-managed
   *  fields (groups/tags/pinned/notes), refresh `lastSeen` and any descriptive fields
   *  provided, and clear `missingSince`. A row takes the id its harness's own file names,
   *  when no row holds it and Home records GitHub access under neither id; otherwise it
   *  keeps its own, and `onWarn` says why when that access is the reason. */
  upsert(fields: UpsertFields): HangarHarnessEntry;
  /** Remove the registry row only — the directory is never touched. Throws
   *  {@link HarnessHeldError} while Home records GitHub access for the row's id. */
  remove(dirOrId: string): boolean;
  /** Why this harness keeps its id and its place on the list, in words: the GitHub access
   *  Home records for it, and the command that ends it. `undefined` when there is none. A
   *  directory no row lists is asked about by the id its own file names, unless that is
   *  another row's. With `forAnyone`, in the words without another Home's folder
   *  ({@link HarnessHeldError}). Reads only. */
  heldBy(dirOrId: string, opts?: { readonly forAnyone?: boolean }): string | undefined;
  /** The Home roots whose records count for this list: this handle's own first, then the
   *  registry's default place and each one {@link noteHome} was told of. Reads only. */
  homes(): readonly string[];
  /** The list's file, when it is there and cannot be read whole: it is no list, or a row of
   *  it names no folder or has an id that is none. A harness it does not answer may be on it
   *  then. Reads only. */
  unreadable(): string | undefined;
  /** Remember a Home root that serves this list, so the GitHub access it records holds a
   *  row for every reader. Best-effort: a list that cannot be written warns, and one that
   *  cannot be read whole is left as it is, with a warning. */
  noteHome(hangarRoot: string): void;
  /** Point an entry at a new dir (same id), clearing `missingSince`.
   *  Throws if `newDir` is already registered to a different entry. */
  relocate(id: string, newDir: string): HangarHarnessEntry | undefined;
  setGroups(dirOrId: string, groups: readonly string[]): HangarHarnessEntry | undefined;
  /** Set (or, with `undefined`, clear) this member's boot order INSIDE one
   *  group. Independent of membership: an order for a group the entry does
   *  not belong to is simply never consulted. */
  setGroupOrder(
    dirOrId: string,
    group: string,
    order: number | undefined,
  ): HangarHarnessEntry | undefined;
  /** The members of a group in BOOT order: declared orders ascending first,
   *  then the undeclared ones, each tier by spec name so the walk is stable
   *  across machines. `stop` is this list reversed. An archived (retired) row is
   *  not a member. */
  groupMembers(group: string, opts?: ListOptions): HangarHarnessEntry[];
  setTags(dirOrId: string, tags: readonly string[]): HangarHarnessEntry | undefined;
  setPinned(dirOrId: string, pinned: boolean): HangarHarnessEntry | undefined;
  /** Hide from (or return to) the manager's default Library view. The entry
   *  stays registered with all its state — hiding is curation, not removal. */
  setHidden(dirOrId: string, hidden: boolean): HangarHarnessEntry | undefined;
  setNotes(dirOrId: string, notes: string): HangarHarnessEntry | undefined;
  /** Mark a row retired: `archived: {at, by, cmd}`. The row stays registered and listed;
   *  refreshes keep the mark; `remove` still deletes it. `undefined` when no row matches. */
  archive(
    dirOrId: string,
    stamp: { readonly at: string; readonly by: string; readonly cmd: string },
  ): HangarHarnessEntry | undefined;
  listGroups(): GroupDef[];
  /** Idempotent by name; new groups append at the end of the order. Throws
   *  {@link RegistryUnreadableError}, as {@link addScanRoot} does, rather than replace a list
   *  that cannot be read. */
  addGroup(def: { readonly name: string; readonly color?: string }): GroupDef;
  /** Rename and/or recolor; a rename rewrites entry membership too.
   *  Throws when renaming onto an existing group. */
  updateGroup(
    name: string,
    patch: { readonly name?: string; readonly color?: string },
  ): GroupDef | undefined;
  /** Drops the definition AND strips the name from every entry. */
  removeGroup(name: string): boolean;
  /** Groups listed first in the given order, unlisted ones keep their
   *  relative order after; all orders renumbered 1..n. */
  reorderGroups(names: readonly string[]): GroupDef[];
  listScanRoots(): ScanRoot[];
  /** Upsert keyed by absolute dir. Defaults: depth 6, auto true,
   *  rescanIntervalMin 15, lastScanAt null. */
  addScanRoot(fields: {
    readonly dir: string;
    readonly depth?: number;
    readonly auto?: boolean;
    readonly rescanIntervalMin?: number;
  }): ScanRoot;
  updateScanRoot(
    dir: string,
    patch: Partial<Pick<ScanRoot, "depth" | "auto" | "rescanIntervalMin" | "lastScanAt">>,
  ): ScanRoot | undefined;
  removeScanRoot(dir: string): boolean;
  /** The best-effort self-registration entry point for CLI hooks: never
   *  throws, respects `CREWHAUS_NO_REGISTRY`, registers with origin
   *  `run-hook`. */
  registerHook(fields: RegisterHookFields): RegisterHookResult;
  /** Adopt a harness on this machine: record `home` on its row (and a `slug`, when
   *  given). `by` is a stored actor ref. `undefined` when no row matches. */
  adopt(
    dirOrId: string,
    by: string,
    opts?: { readonly slug?: string },
  ): HangarHarnessEntry | undefined;
  /** When the first write from a registry that knows adoption landed; `undefined` before. */
  adoptionSince(): string | undefined;
  /** One-time merge of the legacy watchme registry (idempotent — safe to
   *  call every boot; already-registered dirs are left untouched). Imported
   *  entries get origin `import` / originDetail `watchme`. A list that cannot be read whole
   *  is left as it is, with a warning. */
  seedFromWatchme(): { imported: number };
};

/** Resolve the registry ROOT directory (the one containing
 *  `harnesses.json`): `CREWHAUS_REGISTRY_ROOT` or `~/.crewhaus`. */
export function resolveRegistryRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const fromEnv = env["CREWHAUS_REGISTRY_ROOT"];
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  return join(homedir(), ".crewhaus");
}

const MAX_WRITE_ATTEMPTS = 5;

/** Whether a link stands at `path` and what it leads to is not there. */
function leadsNowhere(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() && !existsSync(path);
  } catch {
    return false;
  }
}

type ReadState = {
  readonly doc: HangarRegistryDoc;
  /** File existed on disk. */
  readonly existed: boolean;
  /** File parsed to a JSON object (a heal can preserve its content). */
  readonly healable: boolean;
  /** The document says which harnesses are registered: no file, or an object holding a
   *  `harnesses` array. Anything else is there and cannot be read as a list, and a person may
   *  be able to repair it. */
  readonly listed: boolean;
  /** Every row of the list was made something of, so writing it back loses none. */
  readonly whole: boolean;
  /** Persisting the normalized doc would change the schema (v1 lift or
   *  minted ids). */
  readonly lifted: boolean;
  readonly fp: string;
};

type MutationOutcome<T> = {
  readonly doc: HangarRegistryDoc;
  readonly result: T;
  readonly write: boolean;
};
type Mutation<T> = (state: ReadState) => MutationOutcome<T>;

/** Open the registry (file created lazily on first write). */
export function openHangarRegistry(opts: OpenHangarRegistryOptions = {}): HangarRegistry {
  const env = opts.env ?? process.env;
  const root = opts.root !== undefined ? resolve(opts.root) : resolveRegistryRoot(env);
  const watchmeEnv = env["CREWHAUS_WATCHME_ROOT"];
  const watchmeRoot =
    opts.watchmeRoot ??
    (watchmeEnv !== undefined && watchmeEnv.length > 0
      ? resolve(watchmeEnv)
      : join(homedir(), ".crewhaus", "watchme"));
  const noRegistry = env["CREWHAUS_NO_REGISTRY"];
  const disabled = noRegistry === "1" || noRegistry === "true";
  const path = join(root, REGISTRY_FILENAME);
  const now = opts.now ?? Date.now;
  const onWarn = opts.onWarn ?? (() => {});
  const afterRead = opts.hooks?.afterRead;

  const explicitHome = env["CREWHAUS_HANGAR_ROOT"];
  const homeRoot =
    opts.hangarRoot ??
    (explicitHome !== undefined && explicitHome !== ""
      ? resolve(explicitHome)
      : join(root, "hangar"));
  const defaultHome = join(root, "hangar");

  /**
   * Every Home root whose record counts for this list: this handle's, the registry's own
   * default place, and each one the list was told of ({@link HangarRegistry.noteHome}). A
   * variable the environment of one command names adds a root, and never takes one away.
   */
  const homesOf = (doc: HangarRegistryDoc): readonly string[] => {
    const noted = Array.isArray(doc.homeRoots) ? doc.homeRoots : [];
    return [
      ...new Set([
        homeRoot,
        defaultHome,
        ...noted.filter((at): at is string => typeof at === "string" && isAbsolute(at)),
      ]),
    ];
  };

  /** The GitHub access Home records for `id`, and the first root that says anything but none. */
  const accessOf = (
    doc: HangarRegistryDoc,
    id: string,
  ): RecordedAccess & { readonly at?: string } => {
    for (const at of homesOf(doc)) {
      const access = readRecordedAccess(at, id);
      if (access.state !== "none") return { ...access, at };
    }
    return { state: "none" };
  };

  /**
   * Why the harness `id` keeps its id and its row, or `undefined`. Without `paths`, another
   * Home's folder is in no word of it, and neither is a command that needs it.
   */
  const holdOn = (doc: HangarRegistryDoc, id: string, paths = true): string | undefined => {
    const access = accessOf(doc, id);
    if (access.state === "none") return undefined;
    const elsewhere = access.at !== undefined && access.at !== homeRoot ? access.at : undefined;
    const keeps = `Harness ${id} keeps its id and its place on Home's list`;
    if (elsewhere !== undefined && !paths) {
      const holder = "another Home that serves this list";
      return access.state === "unreadable"
        ? `${keeps}: the record of GitHub access of ${holder} cannot be read. Someone who manages that Home can repair it.`
        : `${keeps}: ${holder} has GitHub access on record for it (${access.names.join(", ")}). Someone who manages that Home can end it.`;
    }
    if (access.state === "unreadable") {
      const file = elsewhere !== undefined ? join(elsewhere, HOME_ACCESS_REL) : HOME_ACCESS_REL;
      return `${keeps}: Home's record of GitHub access (${file}) cannot be read. Repair it first.`;
    }
    const commands = access.names.map((name) => unbindCommand(name, id, elsewhere));
    return `${keeps}: Home has GitHub access on record for it (${access.names.join(", ")}). End ${
      commands.length === 1 ? "it" : "each"
    } first: ${commands.join("; ")}`;
  };

  const nowIso = (): string => new Date(now()).toISOString();

  // Ids minted for a dir stay stable within this handle even before they
  // are persisted (e.g. repeated reads of a v1 doc under NO_REGISTRY).
  const mintCache = new Map<string, string>();
  const mint = (dir: string, taken: Set<string>): string => {
    const cached = mintCache.get(dir);
    if (cached !== undefined && !taken.has(cached)) {
      taken.add(cached);
      return cached;
    }
    const id = mintHarnessId(taken);
    taken.add(id);
    mintCache.set(dir, id);
    return id;
  };

  const read = (): ReadState => {
    const fp = fingerprintPath(path);
    let existed = false;
    let absent = false;
    let healable = false;
    let parsed: unknown;
    try {
      const text = readFileSync(path, "utf8");
      existed = true;
      parsed = JSON.parse(text) as unknown;
      healable = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    } catch (err) {
      // A link whose target is away is a list that is there and cannot be read now.
      absent =
        !existed &&
        (err as { code?: unknown }).code === "ENOENT" &&
        !leadsNowhere(path) &&
        !leadsNowhere(root);
      // Missing file → empty registry; unreadable/garbage file → empty view,
      // healed wholesale by the next write (watchme posture — never healed
      // by a read, in case the content is hand-recoverable).
      parsed = undefined;
    }
    const { doc, lifted, damaged } = healable
      ? normalizeDoc(parsed, { nowIso: nowIso(), mint })
      : { doc: EMPTY_DOC, lifted: false, damaged: 0 };
    afterRead?.();
    const listed = absent || (healable && Array.isArray(asRecord(parsed)?.["harnesses"]));
    return { doc, existed, healable, listed, whole: listed && damaged === 0, lifted, fp };
  };

  const writeDoc = (doc: HangarRegistryDoc): void => {
    if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
    // Per-writer-unique tmp name: two concurrent writers must never share a
    // staging file, or one could rename the other's half-written content.
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(sortDoc(doc), null, 2)}\n`, { mode: 0o600 });
    try {
      renameSync(tmp, path);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // Best-effort tmp cleanup; the original error is what matters.
      }
      throw err;
    }
  };

  /** Read-merge-write with a fingerprint-checked retry loop: if another
   *  writer landed between our read and our rename, re-read and re-apply
   *  rather than clobbering their rows. Disabled mode computes the result
   *  against the current file but never writes. `degradeOnWriteError` is for
   *  read-triggered persists (list()'s stamp/lift heals): a failing write
   *  (EROFS, EACCES, ENOSPC) warns and returns the computed view un-persisted
   *  — mirroring the disabled path — instead of failing a semantic read. */
  const mutate = <T>(
    fn: Mutation<T>,
    mutateOpts: {
      readonly degradeOnWriteError?: boolean;
      readonly stampIso?: string;
      /** This write may put a new list in the place of one that cannot be read. */
      readonly replacesUnreadable?: boolean;
    } = {},
  ): { result: T; wrote: boolean } => {
    if (disabled) {
      const out = fn(read());
      return { result: out.result, wrote: false };
    }
    const tryWrite = (written: HangarRegistryDoc): boolean => {
      // The first write from a registry that knows adoption stamps when that began, with
      // the write's own timestamp, so a row this write registers is not "before" it.
      const doc =
        written.adoptionSince === undefined
          ? { ...written, adoptionSince: mutateOpts.stampIso ?? nowIso() }
          : written;
      try {
        writeDoc(doc);
        return true;
      } catch (err) {
        if (mutateOpts.degradeOnWriteError !== true) throw err;
        onWarn(
          `harness-registry: could not persist to ${path} (continuing with the un-persisted view): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return false;
      }
    };
    const applied = (state: ReadState): MutationOutcome<T> => {
      const out = fn(state);
      if (out.write && !state.listed && mutateOpts.replacesUnreadable !== true) {
        throw new RegistryUnreadableError(path);
      }
      return out;
    };
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const state = read();
      const out = applied(state);
      if (!out.write) return { result: out.result, wrote: false };
      if (fingerprintPath(path) !== state.fp) {
        sleepSync(1 + attempt * 2);
        continue;
      }
      return { result: out.result, wrote: tryWrite(out.doc) };
    }
    // Contention exhausted the retries: land last-writer-wins on a final
    // fresh read (still merge-based, so only same-instant races can lose).
    const state = read();
    const out = applied(state);
    if (!out.write) return { result: out.result, wrote: false };
    return { result: out.result, wrote: tryWrite(out.doc) };
  };

  const findEntry = (doc: HangarRegistryDoc, dirOrId: string): HangarHarnessEntry | undefined =>
    HARNESS_ID_RE.test(dirOrId)
      ? doc.harnesses.find((e) => e.id === dirOrId)
      : rowAt(doc.harnesses, resolve(dirOrId));

  const replaceEntry = (doc: HangarRegistryDoc, entry: HangarHarnessEntry): HangarRegistryDoc => ({
    ...doc,
    harnesses: [...doc.harnesses.filter((e) => e.id !== entry.id), entry],
  });

  // ---- watchme mirror (best-effort, never fails the primary write) --------

  const watchme = (): ReturnType<typeof openWatchmeRegistry> =>
    openWatchmeRegistry(watchmeRoot, { now, onWarn: () => {} });

  const warnInterop = (op: string, err: unknown): void =>
    onWarn(
      `harness-registry: watchme ${op} write-through failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );

  /**
   * Freshness-only mirror: refresh the dir/specName/target of a watchme row
   * that ALREADY exists, and nothing else. A hangar-side write never CREATES
   * a watchme row (membership means "explicitly watched" — only the watchme
   * verbs enroll, so `watchme stop --forget` stays durable) and never
   * touches `share`/`agentId` (those belong to the watchme verbs too — a
   * fresh hangar row defaulting share:false must not clobber an enrolled
   * share:true). `previousDir` handles relocate: the pre-existing row is
   * looked up at the OLD dir and moved.
   */
  const watchmeRefresh = (entry: HangarHarnessEntry, previousDir?: string): void => {
    try {
      const reg = watchme();
      const fromDir = previousDir ?? entry.dir;
      const prev = reg.list().find((e) => e.dir === fromDir);
      if (prev === undefined) return; // never explicitly watched — never create
      if (previousDir !== undefined && previousDir !== entry.dir) reg.deregister(previousDir);
      reg.register({
        dir: entry.dir,
        specName: entry.specName,
        target: entry.target,
        ...(prev.share !== undefined ? { share: prev.share } : {}),
        ...(prev.agentId !== undefined ? { agentId: prev.agentId } : {}),
      });
    } catch (err) {
      warnInterop("register", err);
    }
  };

  // ---- API ----------------------------------------------------------------

  const refuseUnlisted = (state: ReadState, readOpts: ReadOptions): void => {
    if (readOpts.unreadable === "throw" && !state.listed) throw new RegistryUnreadableError(path);
  };

  const list = (listOpts: ListOptions = {}): HangarHarnessEntry[] => {
    const includeMissing = listOpts.includeMissing !== false;
    const stampIso = nowIso();
    const { result } = mutate<HangarHarnessEntry[]>(
      (state) => {
        refuseUnlisted(state, listOpts);
        let stampsChanged = false;
        const entries = state.doc.harnesses.map((entry) => {
          const alive = existsSync(entry.dir);
          if (!alive && entry.missingSince === null) {
            stampsChanged = true;
            return { ...entry, missingSince: stampIso };
          }
          if (alive && entry.missingSince !== null) {
            stampsChanged = true;
            return { ...entry, missingSince: null };
          }
          return entry;
        });
        // Persist when stamps moved, or to heal a pre-v2 / id-less document. A registry that
        // has never been written is NOT created by a read, and a list that is not read whole
        // is left as it is: a person may be able to repair what this write would lose.
        const write =
          state.whole && (stampsChanged || (state.existed && state.healable && state.lifted));
        return { doc: { ...state.doc, harnesses: entries }, result: entries, write };
        // degrade: list() is semantically a READ — an unwritable registry root
        // (root-owned ~/.crewhaus, read-only home fs, disk full) must not take
        // down every read surface just because a stamp/lift wanted persisting.
      },
      { degradeOnWriteError: true },
    );
    const sorted = [...result].sort((a, b) => a.dir.localeCompare(b.dir));
    return includeMissing ? sorted : sorted.filter((e) => e.missingSince === null);
  };

  const get = (dirOrId: string, readOpts: ReadOptions = {}): HangarHarnessEntry | undefined => {
    const state = read();
    refuseUnlisted(state, readOpts);
    const entry = findEntry(state.doc, dirOrId);
    if (entry === undefined) return undefined;
    const alive = existsSync(entry.dir);
    if (!alive && entry.missingSince === null) return { ...entry, missingSince: nowIso() };
    if (alive && entry.missingSince !== null) return { ...entry, missingSince: null };
    return entry;
  };

  /** `asked`: a person asked for this row, so it may take the place of a damaged list. */
  const enter = (fields: UpsertFields, asked: boolean): HangarHarnessEntry => {
    const dir = resolve(fields.dir);
    const stampIso = nowIso();
    // The harness's own id, when it carries one: read once, never written here.
    const own = readHarnessIdentityFile(dir);
    let rekeyed: { readonly from: string; readonly to: string } | undefined;
    let kept: string | undefined;
    const { result, wrote } = mutate<HangarHarnessEntry>(
      (state) => {
        if (!asked && !state.whole) throw new RegistryUnreadableError(path);
        rekeyed = undefined;
        kept = undefined;
        const existing = rowAt(state.doc.harnesses, dir);
        const holder =
          own === undefined ? undefined : state.doc.harnesses.find((e) => e.id === own.id);
        let entry: HangarHarnessEntry;
        if (existing !== undefined) {
          // A row whose harness names an id no row holds takes that id. What Home records
          // for a harness is under its id, and the harness writes its own file: while there
          // is GitHub access under either id, the row keeps the one it has.
          let { id } = existing;
          if (own !== undefined && own.id !== existing.id && holder === undefined) {
            kept = holdOn(state.doc, existing.id);
            if (kept === undefined && accessOf(state.doc, own.id).state !== "none") {
              kept = `Harness ${existing.id} keeps its id: Home has GitHub access on record for ${own.id}, the id its own file names. To give it an id of its own, run crewhaus harness fork on its folder.`;
            }
            if (kept === undefined) id = own.id;
          }
          if (id !== existing.id) rekeyed = { from: existing.id, to: id };
          entry = {
            ...existing,
            id,
            specName: fields.specName ?? existing.specName,
            target: fields.target ?? existing.target,
            kind: fields.kind ?? existing.kind,
            watchme:
              fields.watchme !== undefined
                ? { ...existing.watchme, share: fields.watchme.share }
                : existing.watchme,
            remotes: fields.remotes !== undefined ? [...fields.remotes] : existing.remotes,
            lastSeen: stampIso,
            missingSince: null,
          };
        } else {
          const taken = new Set(state.doc.harnesses.map((e) => e.id));
          // A new row takes its harness's own id when no row holds it; a copy of a
          // registered harness mints its own and records where it came from.
          const forkOf = own !== undefined && holder !== undefined ? own.id : undefined;
          const id = own !== undefined && holder === undefined ? own.id : mint(dir, taken);
          const specName = fields.specName ?? basename(dir);
          const slugs = new Set(
            state.doc.harnesses
              .map((e) => e.slug)
              .filter((slug): slug is string => typeof slug === "string"),
          );
          entry = {
            id,
            ...(forkOf !== undefined ? { identity: `fork-of ${forkOf}` } : {}),
            slug: uniqueSlug(slugOf(specName), slugs),
            dir,
            specName,
            target: fields.target ?? "unknown",
            origin: fields.origin ?? "manual",
            originDetail: fields.originDetail ?? "",
            registeredAt: stampIso,
            lastSeen: stampIso,
            groups: [...(fields.groups ?? [])],
            tags: [...(fields.tags ?? [])],
            pinned: fields.pinned ?? false,
            hidden: false,
            notes: fields.notes ?? "",
            kind: fields.kind ?? "local",
            watchme: { share: fields.watchme?.share ?? false },
            remotes: fields.remotes !== undefined ? [...fields.remotes] : [],
            missingSince: null,
          };
        }
        return {
          doc: {
            ...state.doc,
            harnesses: [...state.doc.harnesses.filter((e) => e.dir !== entry.dir), entry],
          },
          result: entry,
          write: true,
        };
      },
      { stampIso, replacesUnreadable: asked },
    );
    if (wrote && rekeyed !== undefined) {
      recordIdMap({ at: stampIso, from: rekeyed.from, to: rekeyed.to, dir: result.dir });
    }
    if (kept !== undefined) onWarn(`harness-registry: ${kept}`);
    if (wrote) watchmeRefresh(result);
    return result;
  };

  const upsert = (fields: UpsertFields): HangarHarnessEntry => enter(fields, true);

  /** Append one re-key to `<hangarRoot>/control/id-map.jsonl`. Best-effort. */
  const recordIdMap = (row: {
    readonly at: string;
    readonly from: string;
    readonly to: string;
    readonly dir: string;
  }): void => {
    const controlDir = join(homeRoot, "control");
    try {
      mkdirSync(controlDir, { recursive: true, mode: 0o700 });
      if (lstatSync(controlDir).isSymbolicLink()) throw new Error(`${controlDir} is a link`);
      // Appended through a descriptor that refuses a link at the file itself.
      const fd = openSync(
        join(controlDir, "id-map.jsonl"),
        fsConstants.O_WRONLY |
          fsConstants.O_APPEND |
          fsConstants.O_CREAT |
          (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        writeSync(fd, `${JSON.stringify(row)}\n`);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      onWarn(
        `harness-registry: could not record the re-key of ${row.from}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  const adopt = (
    dirOrId: string,
    by: string,
    adoptOpts: { readonly slug?: string } = {},
  ): HangarHarnessEntry | undefined => {
    const stampIso = nowIso();
    const { result } = mutate<HangarHarnessEntry | undefined>(
      (state) => {
        const entry = findEntry(state.doc, dirOrId);
        if (entry === undefined) return { doc: state.doc, result: undefined, write: false };
        const slugs = new Set(
          state.doc.harnesses
            .filter((e) => e.id !== entry.id)
            .map((e) => e.slug)
            .filter((slug): slug is string => typeof slug === "string"),
        );
        const slug =
          adoptOpts.slug !== undefined ? uniqueSlug(slugOf(adoptOpts.slug), slugs) : entry.slug;
        const next: HangarHarnessEntry = {
          ...entry,
          ...(slug !== undefined ? { slug } : {}),
          home: { adoptedAt: stampIso, by },
        };
        return { doc: replaceEntry(state.doc, next), result: next, write: true };
      },
      { stampIso },
    );
    return result;
  };

  const adoptionSince = (): string | undefined => {
    const value = read().doc.adoptionSince;
    return typeof value === "string" ? value : undefined;
  };

  const remove = (dirOrId: string): boolean => {
    const { result, wrote } = mutate<HangarHarnessEntry | undefined>((state) => {
      const entry = findEntry(state.doc, dirOrId);
      if (entry === undefined) return { doc: state.doc, result: undefined, write: false };
      const held = holdOn(state.doc, entry.id);
      if (held !== undefined) {
        throw new HarnessHeldError(held, holdOn(state.doc, entry.id, false));
      }
      return {
        doc: { ...state.doc, harnesses: state.doc.harnesses.filter((e) => e.id !== entry.id) },
        result: entry,
        write: true,
      };
    });
    // Deliberately NO watchme mirror: removing a hangar row never
    // un-watches a harness the user explicitly enrolled.
    return wrote && result !== undefined;
  };

  const heldBy = (
    dirOrId: string,
    { forAnyone = false }: { readonly forAnyone?: boolean } = {},
  ): string | undefined => {
    const { doc } = read();
    const entry = findEntry(doc, dirOrId);
    if (entry !== undefined) return holdOn(doc, entry.id, !forAnyone);
    if (HARNESS_ID_RE.test(dirOrId)) return holdOn(doc, dirOrId, !forAnyone);
    const own = readHarnessIdentityFile(resolve(dirOrId));
    return own === undefined || doc.harnesses.some((e) => e.id === own.id)
      ? undefined
      : holdOn(doc, own.id, !forAnyone);
  };

  const homes = (): readonly string[] => homesOf(read().doc);

  const unreadable = (): string | undefined => (read().whole ? undefined : path);

  const noteHome = (hangarRoot: string): void => {
    const at = resolve(hangarRoot);
    if (at === defaultHome) return;
    let unlisted = false;
    mutate<undefined>(
      (state) => {
        // Nobody asked for this write, so it never replaces a list a person could repair.
        unlisted = !state.whole;
        if (unlisted) return { doc: state.doc, result: undefined, write: false };
        const noted = Array.isArray(state.doc.homeRoots) ? state.doc.homeRoots : [];
        return noted.includes(at)
          ? { doc: state.doc, result: undefined, write: false }
          : { doc: { ...state.doc, homeRoots: [...noted, at] }, result: undefined, write: true };
      },
      { degradeOnWriteError: true },
    );
    if (unlisted) warnLeft();
  };

  const warnLeft = (): void =>
    onWarn(
      `harness-registry: ${path} cannot be read, so it was left as it is. Repair it, or move it away to start a new list.`,
    );

  const relocate = (id: string, newDir: string): HangarHarnessEntry | undefined => {
    const dir = resolve(newDir);
    const stampIso = nowIso();
    let oldDir: string | undefined;
    const { result, wrote } = mutate<HangarHarnessEntry | undefined>((state) => {
      const entry = state.doc.harnesses.find((e) => e.id === id);
      if (entry === undefined) return { doc: state.doc, result: undefined, write: false };
      const conflict = rowAt(
        state.doc.harnesses.filter((e) => e.id !== id),
        dir,
      );
      if (conflict !== undefined) {
        throw new Error(
          `harness-registry: cannot relocate ${id} to ${dir} — already registered as ${conflict.id}`,
        );
      }
      oldDir = entry.dir;
      // Adoption does not travel: a row moved to a new directory is adopted again there.
      const { home: _home, ...rest } = entry;
      const next: HangarHarnessEntry =
        dir === entry.dir
          ? { ...entry, missingSince: null, lastSeen: stampIso }
          : { ...rest, dir, missingSince: null, lastSeen: stampIso, relocatedAt: stampIso };
      return { doc: replaceEntry(state.doc, next), result: next, write: true };
    });
    if (wrote && result !== undefined && oldDir !== undefined && oldDir !== result.dir) {
      // Move a PRE-EXISTING watchme row along with the relocate (a dir
      // refresh of an explicitly-watched harness); never creates one.
      watchmeRefresh(result, oldDir);
    }
    return result;
  };

  const patchEntry = (
    dirOrId: string,
    patch: (entry: HangarHarnessEntry) => HangarHarnessEntry,
  ): HangarHarnessEntry | undefined => {
    const { result } = mutate<HangarHarnessEntry | undefined>((state) => {
      const entry = findEntry(state.doc, dirOrId);
      if (entry === undefined) return { doc: state.doc, result: undefined, write: false };
      const next = patch(entry);
      return { doc: replaceEntry(state.doc, next), result: next, write: true };
    });
    return result;
  };

  const mutateGroups = <T>(
    fn: (
      groups: readonly GroupDef[],
      state: ReadState,
    ) => {
      readonly groups: readonly GroupDef[];
      readonly harnesses?: readonly HangarHarnessEntry[];
      readonly result: T;
      readonly write: boolean;
    },
  ): T => {
    const { result } = mutate<T>((state) => {
      const out = fn(state.doc.groups, state);
      return {
        doc: {
          ...state.doc,
          groups: [...out.groups],
          harnesses: out.harnesses !== undefined ? [...out.harnesses] : state.doc.harnesses,
        },
        result: out.result,
        write: out.write,
      };
    });
    return result;
  };

  const addGroup = (def: { readonly name: string; readonly color?: string }): GroupDef =>
    mutateGroups<GroupDef>((groups) => {
      const existing = groups.find((g) => g.name === def.name);
      if (existing !== undefined) {
        if (def.color !== undefined && def.color !== existing.color) {
          const next = { ...existing, color: def.color };
          return {
            groups: groups.map((g) => (g.name === def.name ? next : g)),
            result: next,
            write: true,
          };
        }
        return { groups, result: existing, write: false };
      }
      const order = groups.reduce((max, g) => Math.max(max, g.order), 0) + 1;
      const next: GroupDef = { name: def.name, order, color: def.color ?? "" };
      return { groups: [...groups, next], result: next, write: true };
    });

  const updateGroup = (
    name: string,
    patch: { readonly name?: string; readonly color?: string },
  ): GroupDef | undefined =>
    mutateGroups<GroupDef | undefined>((groups, state) => {
      const existing = groups.find((g) => g.name === name);
      if (existing === undefined) return { groups, result: undefined, write: false };
      const nextName = patch.name ?? existing.name;
      if (nextName !== name && groups.some((g) => g.name === nextName)) {
        throw new Error(`harness-registry: group "${nextName}" already exists`);
      }
      const next: GroupDef = { ...existing, name: nextName, color: patch.color ?? existing.color };
      const harnesses =
        nextName === name
          ? undefined
          : state.doc.harnesses.map((e) =>
              e.groups.includes(name)
                ? { ...e, groups: e.groups.map((g) => (g === name ? nextName : g)) }
                : e,
            );
      return {
        groups: groups.map((g) => (g.name === name ? next : g)),
        ...(harnesses !== undefined ? { harnesses } : {}),
        result: next,
        write: true,
      };
    });

  const removeGroup = (name: string): boolean =>
    mutateGroups<boolean>((groups, state) => {
      if (!groups.some((g) => g.name === name)) return { groups, result: false, write: false };
      const harnesses = state.doc.harnesses.map((e) =>
        e.groups.includes(name) ? { ...e, groups: e.groups.filter((g) => g !== name) } : e,
      );
      return {
        groups: groups.filter((g) => g.name !== name),
        harnesses,
        result: true,
        write: true,
      };
    });

  const reorderGroups = (names: readonly string[]): GroupDef[] =>
    mutateGroups<GroupDef[]>((groups) => {
      const byOrder = [...groups].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
      const listed = names
        .map((name) => byOrder.find((g) => g.name === name))
        .filter((g): g is GroupDef => g !== undefined);
      const rest = byOrder.filter((g) => !names.includes(g.name));
      const next = [...listed, ...rest].map((g, index) => ({ ...g, order: index + 1 }));
      return { groups: next, result: next, write: next.length > 0 };
    });

  const listGroups = (): GroupDef[] =>
    [...read().doc.groups].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

  const addScanRoot = (fields: {
    readonly dir: string;
    readonly depth?: number;
    readonly auto?: boolean;
    readonly rescanIntervalMin?: number;
  }): ScanRoot => {
    const dir = resolve(fields.dir);
    const { result } = mutate<ScanRoot>((state) => {
      const existing = state.doc.scanRoots.find((r) => r.dir === dir);
      const next: ScanRoot =
        existing !== undefined
          ? {
              ...existing,
              depth: fields.depth ?? existing.depth,
              auto: fields.auto ?? existing.auto,
              rescanIntervalMin: fields.rescanIntervalMin ?? existing.rescanIntervalMin,
            }
          : {
              dir,
              depth: fields.depth ?? 6,
              auto: fields.auto ?? true,
              rescanIntervalMin: fields.rescanIntervalMin ?? 15,
              lastScanAt: null,
            };
      return {
        doc: {
          ...state.doc,
          scanRoots: [...state.doc.scanRoots.filter((r) => r.dir !== dir), next],
        },
        result: next,
        write: true,
      };
    });
    return result;
  };

  const updateScanRoot = (
    dirRaw: string,
    patch: Partial<Pick<ScanRoot, "depth" | "auto" | "rescanIntervalMin" | "lastScanAt">>,
  ): ScanRoot | undefined => {
    const dir = resolve(dirRaw);
    const { result } = mutate<ScanRoot | undefined>((state) => {
      const existing = state.doc.scanRoots.find((r) => r.dir === dir);
      if (existing === undefined) return { doc: state.doc, result: undefined, write: false };
      const next: ScanRoot = {
        ...existing,
        depth: patch.depth ?? existing.depth,
        auto: patch.auto ?? existing.auto,
        rescanIntervalMin: patch.rescanIntervalMin ?? existing.rescanIntervalMin,
        lastScanAt: patch.lastScanAt !== undefined ? patch.lastScanAt : existing.lastScanAt,
      };
      return {
        doc: {
          ...state.doc,
          scanRoots: state.doc.scanRoots.map((r) => (r.dir === dir ? next : r)),
        },
        result: next,
        write: true,
      };
    });
    return result;
  };

  const removeScanRoot = (dirRaw: string): boolean => {
    const dir = resolve(dirRaw);
    const { result } = mutate<boolean>((state) => {
      if (!state.doc.scanRoots.some((r) => r.dir === dir)) {
        return { doc: state.doc, result: false, write: false };
      }
      return {
        doc: { ...state.doc, scanRoots: state.doc.scanRoots.filter((r) => r.dir !== dir) },
        result: true,
        write: true,
      };
    });
    return result;
  };

  const listScanRoots = (): ScanRoot[] =>
    [...read().doc.scanRoots].sort((a, b) => a.dir.localeCompare(b.dir));

  const registerHook = (fields: RegisterHookFields): RegisterHookResult => {
    try {
      if (disabled) return { ok: false, error: "registry disabled (CREWHAUS_NO_REGISTRY)" };
      const entry = enter(
        {
          dir: fields.dir,
          specName: fields.specName,
          target: fields.target,
          origin: "run-hook",
          originDetail: fields.originDetail,
        },
        false,
      );
      return { ok: true, id: entry.id };
    } catch (err) {
      if (err instanceof RegistryUnreadableError) warnLeft();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const seedFromWatchme = (): { imported: number } => {
    if (disabled) return { imported: 0 };
    let source: WatchmeHarnessEntry[];
    try {
      source = watchme().list();
    } catch (err) {
      warnInterop("seed", err);
      return { imported: 0 };
    }
    if (source.length === 0) return { imported: 0 };
    let unlisted = false;
    const { result } = mutate<number>((state) => {
      unlisted = !state.whole;
      if (unlisted) return { doc: state.doc, result: 0, write: false };
      const have = new Set(state.doc.harnesses.map((e) => e.dir));
      const taken = new Set(state.doc.harnesses.map((e) => e.id));
      const added: HangarHarnessEntry[] = [];
      for (const src of source) {
        const dir = resolve(src.dir);
        if (have.has(dir)) continue;
        have.add(dir);
        added.push({
          id: mint(dir, taken),
          dir,
          specName: src.specName,
          target: src.target,
          origin: "import",
          originDetail: "watchme",
          registeredAt: new Date(src.registeredAt).toISOString(),
          lastSeen: new Date(src.lastSeen).toISOString(),
          groups: [],
          tags: [],
          pinned: false,
          hidden: false,
          notes: "",
          kind: "local",
          watchme: { share: src.share === true },
          remotes: [],
          missingSince: null,
          // Kept as a pass-through field so a later delegation round-trips it.
          ...(src.agentId !== undefined ? { agentId: src.agentId } : {}),
        });
      }
      if (added.length === 0) return { doc: state.doc, result: 0, write: false };
      return {
        doc: { ...state.doc, harnesses: [...state.doc.harnesses, ...added] },
        result: added.length,
        write: true,
      };
    });
    if (unlisted) warnLeft();
    return { imported: result };
  };

  return {
    path,
    disabled,
    list,
    get,
    upsert,
    remove,
    heldBy,
    homes,
    unreadable,
    noteHome,
    relocate,
    setGroups: (dirOrId, groups) => patchEntry(dirOrId, (e) => ({ ...e, groups: [...groups] })),
    setGroupOrder: (dirOrId, group, order) =>
      patchEntry(dirOrId, (e) => {
        const next: Record<string, number> = { ...(e.groupOrder ?? {}) };
        // An absent key, not a key holding undefined: this object is written
        // to JSON, where the two are the same thing on read and different on
        // write.
        if (order === undefined) delete next[group];
        else next[group] = order;
        if (Object.keys(next).length === 0) {
          const { groupOrder: _dropped, ...rest } = e;
          return rest as HangarHarnessEntry;
        }
        return { ...e, groupOrder: next };
      }),
    groupMembers: (group, opts) =>
      sortGroupMembers(
        group,
        list(opts).filter((entry) => entry.archived === undefined),
      ),
    setTags: (dirOrId, tags) => patchEntry(dirOrId, (e) => ({ ...e, tags: [...tags] })),
    setPinned: (dirOrId, pinned) => patchEntry(dirOrId, (e) => ({ ...e, pinned })),
    setHidden: (dirOrId, hidden) => patchEntry(dirOrId, (e) => ({ ...e, hidden })),
    setNotes: (dirOrId, notes) => patchEntry(dirOrId, (e) => ({ ...e, notes })),
    archive: (dirOrId, stamp) =>
      patchEntry(dirOrId, (e) => ({
        ...e,
        archived: { at: stamp.at, by: stamp.by, cmd: stamp.cmd },
      })),
    listGroups,
    addGroup,
    updateGroup,
    removeGroup,
    reorderGroups,
    listScanRoots,
    addScanRoot,
    updateScanRoot,
    removeScanRoot,
    registerHook,
    seedFromWatchme,
    adopt,
    adoptionSince,
  };
}

/**
 * The ~10-line CLI-hook entry point: open the default registry and record
 * that a command touched `dir`. Never throws — any failure (including a
 * broken registry root) is swallowed into `{ ok: false }`, because a
 * registry write must never fail the command that triggered it. Respects
 * `CREWHAUS_NO_REGISTRY`.
 */
export function registerHarnessHook(
  fields: RegisterHookFields,
  opts: OpenHangarRegistryOptions = {},
): RegisterHookResult {
  try {
    return openHangarRegistry(opts).registerHook(fields);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
