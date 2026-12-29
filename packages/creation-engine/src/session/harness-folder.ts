/**
 * The folder a session made its harness in: where it is, which of its files are the
 * session's own, and what else is in it.
 *
 * A file is the session's while it holds the bytes the session recorded. Nothing here goes
 * through a link: a folder that was swapped for one is somewhere else.
 *
 * CrewHaus keeps a harness's history in the harness's own folder, and making a harness
 * already leaves some there: the receipt of the generate, the request to the owner, the builds
 * that were kept and the rehearsals of them. While that is all there is, it is about this
 * setup and goes with it. A build that was activated, a run, a granted request or a later
 * change is the harness's history, and stays.
 */
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { AGREEMENT_APPROVAL_KIND } from "@crewhaus/control-contract";
import {
  type FoldedObject,
  type LeaseProbe,
  type Ledger,
  type LedgerRecord,
  agreementRevisionsFileOf,
  attentionActionsLedger,
  commandsLedgerOf,
  controlPaths,
  decisionsLedger,
  deploymentsLedger,
  foldStanding,
  holderProvablyDead,
  rehearsalOf,
  rehearsalsLedger,
  runsLedger,
  standingRehearsal,
  systemLeaseProbe,
  withLedgerLock,
  withLedgerLockOrRefusal,
} from "@crewhaus/control-records";
import { specRevision } from "@crewhaus/ir/policy";
import {
  LOG_MAX_BYTES,
  readRegularFile,
  readRegularText,
} from "@crewhaus/tool-safety/regular-file";
import { isBelow, isUnder } from "../contained";
import { type ResourceRow, digestOf, isHeld, readResources, recordResource } from "./store";

/** The writers a generate replaces its own spec as. */
export const SETUP_WRITERS = ["home.creation", "cli.create"] as const;

/** The digest of a plain file's bytes, or `undefined` when it is not one this can read. */
export function fileDigest(path: string): string | undefined {
  const read = readRegularFile(path, LOG_MAX_BYTES, { followLinks: false });
  return read.kind === "read" ? digestOf(read.bytes) : undefined;
}

/** Whether anything has this name, a link that leads nowhere too. Nothing is below a file. */
export function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw err;
  }
}

/** {@link isThere}, where a place that cannot be looked at may hold something. */
export function mayBeThere(path: string): boolean {
  try {
    return isThere(path);
  } catch (err) {
    if (!isFileError(err)) throw err;
    return true;
  }
}

/** Whether the file system refused: a place that cannot be looked at, read or written. */
export function isFileError(err: unknown): err is NodeJS.ErrnoException {
  const code = (err as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code);
}

/** Said when the files of a session could not be read or written while a command ran on it. */
export const SESSION_FILES_REFUSED =
  "The files of this setup could not be read or written, so this was not finished. Check the disk and the folder's permissions, then try again.";

/** Whether a plain file is there and its bytes cannot be read now. */
export const cannotRead = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && fileDigest(path) === undefined;

/** Whether `dir` is a real folder at the path it was recorded with: no part of it is a link. */
export function isRealFolder(dir: string): boolean {
  try {
    return isOwnPath(dir);
  } catch {
    return false;
  }
}

/** {@link isRealFolder} for a folder that is there: one that cannot be looked at throws. */
export const isOwnPath = (dir: string): boolean =>
  lstatSync(dir).isDirectory() && realpathSync(dir) === dir;

/** Whether a folder between `top` and `path` is a link, or is no folder. */
export function linkBetween(top: string, path: string): boolean {
  let at = top;
  for (const part of relative(top, dirname(path)).split(sep)) {
    if (part === "") continue;
    at = join(at, part);
    const seen = lstatSync(at, { throwIfNoEntry: false });
    if (seen === undefined) return false;
    if (!seen.isDirectory()) return true;
  }
  return false;
}

/** Remove the empty folders between a removed file and `top`, never `top` itself. */
export function removeEmptyParents(top: string, path: string): void {
  if (!isRealFolder(top) || linkBetween(top, path)) return;
  for (let dir = dirname(path); isBelow(top, dir); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

/**
 * Whether the folder is there and may not be listed, or what is in it may not be looked at. What
 * it holds is not known then, its records included: never "nothing". The same on every system.
 */
export function isShut(dir: string): boolean {
  try {
    if (!isThere(dir)) return false;
    isThere(join(dir, CREWHAUS_DIR));
    if (lstatSync(dir).isDirectory()) readdirSync(dir);
    return false;
  } catch (err) {
    if (!isFileError(err)) throw err;
    return err.code === "EACCES" || err.code === "EPERM";
  }
}

const folderNamed = (row: ResourceRow): string | undefined =>
  row.path === undefined
    ? undefined
    : row.kind === "harness-dir" || row.kind === "registry-entry"
      ? row.path
      : row.kind === "spec-file"
        ? dirname(row.path)
        : undefined;

/**
 * Every folder a session's harness was in, the present one first. One it was only about to
 * make held nothing of it, so it never gives its name to a harness inside it.
 */
export function harnessFolders(given: readonly ResourceRow[]): string[] {
  const rows = given.filter((r) => !notKnownMade(r));
  const kept = [...rows.filter(isHeld), ...rows.filter((r) => r.state !== "removed"), ...rows];
  return [...new Set(kept.map(folderNamed).filter((dir) => dir !== undefined))];
}

/**
 * Whether a folder was only about to be made. One that is there all the same may be anybody's,
 * so nothing takes it for the session's.
 */
export const notKnownMade = (row: Pick<ResourceRow, "kind" | "state">): boolean =>
  row.kind === "harness-dir" && row.state === "created";

/**
 * The folder the session has started its harness in, or `undefined` while it has none. One
 * it was only about to make, and one a cleanup let go, is not it.
 *
 * First consumers: Home's `creation.generate` and `crewhaus create generate`, which name a
 * folder only for a session that has not started one.
 */
export function startedFolder(root: string, crs: string): string | undefined {
  const row = readResources(root, crs).find(
    (r) => (r.kind === "harness-dir" || r.kind === "spec-file") && isHeld(r) && !notKnownMade(r),
  );
  return row === undefined ? undefined : folderNamed(row);
}

/**
 * Let go of the folder the session started in, as a cleanup does with what stays: nothing in it
 * is touched, and the session names it and makes its harness somewhere else.
 *
 * First consumer: a generate that names another folder while this one is {@link isShut}.
 */
export function letFolderGo(root: string, crs: string, dir: string): void {
  const rows = readResources(root, crs).filter(
    (r) => isHeld(r) && !notKnownMade(r) && r.path !== undefined && isUnder(dir, r.path),
  );
  for (const { at: _, ...row } of rows) recordResource(root, crs, { ...row, state: "released" });
  if (rows.some((r) => r.kind === "harness-dir")) return;
  recordResource(root, crs, { kind: "harness-dir", path: dir, own: true, state: "released" });
}

/** Why a harness folder stays. */
export const KEPT = {
  others: "it holds files this setup did not make",
  history: "it holds this harness's history",
  ours: "a file this setup wrote is still in it",
  unsure: "this setup stopped while it was making it, so it may be yours",
  partWritten: "this setup stopped while it was writing it",
} as const;

const CREWHAUS_DIR = ".crewhaus";
const RUN_STATE = join(CREWHAUS_DIR, "run");
const SPEC_STATE = join(RUN_STATE, "spec");
const SPEC_COMMITS = join(SPEC_STATE, "commits.jsonl");

const listed = (dir: string): Dirent[] => readdirSync(dir, { withFileTypes: true });

/**
 * What building and rehearsing leave: kept builds and what each rehearsal showed, whole, and the
 * working files of a job. What the ledgers beside them say is judged by {@link aboutThisSetup}.
 */
const MADE_FOLDERS = ["artifacts", "stage", "rehearsals", "rehearsal-inputs", "logs"].map((name) =>
  join(RUN_STATE, name),
);
const REHEARSAL_WORK = join(CREWHAUS_DIR, "rehearsal-work");
/** The versions of the spec a build registers, one folder per name. */
const SPEC_VERSIONS = join(CREWHAUS_DIR, "specs");

/** Whether CrewHaus keeps this file beside a setup's own records. */
function besideRecords(dir: string, rel: string): boolean {
  const at = controlPaths(dir);
  const within = [
    at.claimsDir,
    at.decisionsDir,
    at.attentionDir,
    at.runsDir,
    join(at.controlDir, "commands"),
    dirname(at.mutatingLeaseFile),
    ...MADE_FOLDERS,
    REHEARSAL_WORK,
    SPEC_VERSIONS,
  ];
  const files = [
    at.deploymentsFile,
    at.rehearsalsFile,
    at.harnessIdentityFile,
    at.lockFile,
    at.digestKeyFile,
    at.dedupeKeyFile,
    at.approversFile,
    agreementRevisionsFileOf(dir),
    SPEC_COMMITS,
    join(SPEC_STATE, "lock"),
  ];
  return files.includes(rel) || within.some((folder) => isBelow(folder, rel));
}

/**
 * A ledger's objects as their newest moves leave them, or `undefined` when a line or a move in it
 * cannot be read or does not fit. A ledger that is not there holds none.
 */
function objectsOf(ledger: Ledger): readonly FoldedObject[] | undefined {
  const fold = foldStanding(ledger);
  if (!fold.ok) return fold.code === "not-found" ? [] : undefined;
  if (fold.unread.size > 0) return undefined;
  if (fold.gaps.length > 0 || fold.anomalies.length > 0) return undefined;
  return [...fold.objects.values()];
}

/** A file of JSON lines, or `undefined` when one of them is not an object. */
function linesOf(path: string): Record<string, unknown>[] | undefined {
  if (!isThere(path)) return [];
  try {
    const rows = readRegularText(path, LOG_MAX_BYTES)
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as unknown);
    return rows.every((row) => typeof row === "object" && row !== null)
      ? (rows as Record<string, unknown>[])
      : undefined;
  } catch {
    return undefined;
  }
}

/** Why nothing of a harness that ran goes with a cleanup, and what ends it. */
export const RETIRE_INSTEAD =
  "It was activated, so it has a history of its own. Retire it instead.";
/** Said while nobody can tell whether a build was activated, or whether something still runs. */
export const RECORDS_UNREADABLE =
  "Some of its records can't be read now, so nothing of it is removed. Check the folder's permissions and try again, or retire it instead.";
const REHEARSING = "It is being rehearsed. Wait until that ended, or stop it, then try again.";
export const HARNESS_AT_WORK =
  "A command on it is still running or waiting its turn. Wait until it ended, or stop it, then try again.";

/** Whether the process a receipt names is provably gone: what it was doing has ended. */
function executorGone(record: LedgerRecord, probe: LeaseProbe): boolean {
  const { pid, host, startedAt } = (record["executor"] ?? {}) as Record<string, unknown>;
  if (typeof pid !== "number" || typeof host !== "string") return false;
  const at = Date.parse(String(startedAt));
  const holder = { pid, host, ...(Number.isFinite(at) ? { startedAtMs: at } : {}) };
  return holderProvablyDead(holder, probe, hostname());
}

/**
 * Why nothing of the harness in this folder is a setup's to remove now, by the harness's own
 * records, or `undefined`: a build of it was activated, so they say what it did; a rehearsal or
 * another command on it is at work, or waits its turn; or they cannot be read, and then nobody
 * knows that neither is so. What a process that is gone left open holds nothing. Pure.
 *
 * First consumer: a cleanup, before it asks anything and again right before its first file goes.
 */
export function heldByRecords(
  dir: string,
  probe: LeaseProbe = systemLeaseProbe,
): string | undefined {
  if (isShut(dir)) return RECORDS_UNREADABLE;
  const builds = foldStanding(deploymentsLedger(dir));
  // What can be read already says so, also when a later line of it cannot be.
  const moved = builds.ok && [...builds.objects.values()].some(({ state }) => state !== "prepared");
  if (moved) return RETIRE_INSTEAD;
  const [known, rehearsals, receipts] = [
    objectsOf(deploymentsLedger(dir)),
    objectsOf(rehearsalsLedger(dir)),
    objectsOf(commandsLedgerOf(dir)),
  ];
  if (!known || !rehearsals || !receipts) return RECORDS_UNREADABLE;
  const isRehearsing = rehearsals.some(({ state, record }) => {
    if (state !== "running") return false;
    const row = rehearsalOf({ ...record, state });
    return row === undefined || standingRehearsal(row, probe).state === "running";
  });
  if (isRehearsing) return REHEARSING;
  const isAtWork = receipts.some(
    ({ state, record }) =>
      (state === "accepted" || state === "running") && !executorGone(record, probe),
  );
  return isAtWork ? HARNESS_AT_WORK : undefined;
}

/**
 * Run `remove` once nothing holds the harness in this folder, under the lock an activation and
 * every other writer of its records takes: what was recorded first is seen, and what comes after
 * finds the files gone. Answers why it is held instead, with nothing removed.
 */
export async function whileUnheld(dir: string, remove: () => void): Promise<string | undefined> {
  // With no records there is no build that anybody could activate, and nothing to lock.
  if (!existsSync(join(dir, controlPaths(dir).controlDir))) {
    const why = heldByRecords(dir);
    if (why === undefined) remove();
    return why;
  }
  const held = await withLedgerLockOrRefusal(deploymentsLedger(dir), () => {
    const why = heldByRecords(dir);
    if (why === undefined) remove();
    return why;
  });
  return typeof held === "object" ? RECORDS_UNREADABLE : held;
}

/** The commands a setup sends its own harness before anybody activates a build of it. */
const SETUP_COMMANDS: ReadonlySet<unknown> = new Set([
  "creation.generate",
  "creation.build",
  "creation.rehearse",
  "deployments.prepare",
  "rehearsals.create",
]);

/** The ones that change nothing when they are refused. */
const REFUSABLE: ReadonlySet<unknown> = new Set(["creation.activate", "deployments.activate"]);

/**
 * Whether every registered version of the spec is the text of one of these builds, and none was
 * pinned: a version a person put there, or chose, is the harness's history.
 */
function registeredByBuilds(dir: string, builds: readonly FoldedObject[]): boolean {
  const top = join(dir, SPEC_VERSIONS);
  if (!isThere(top)) return true;
  const own = new Set(
    builds.map(({ record }) => (record["artifact"] as { specHash?: unknown } | null)?.specHash),
  );
  try {
    return listed(top).every(({ name }) => {
      const at = join(top, name);
      const read = (file: string): string => readRegularText(join(at, file), LOG_MAX_BYTES);
      const { pins } = isThere(join(at, "manifest.json"))
        ? (JSON.parse(read("manifest.json")) as { readonly pins?: object })
        : { pins: {} };
      const versions = listed(at).filter((entry) => entry.name.endsWith(".yaml"));
      return (
        Object.keys(pins ?? {}).length === 0 &&
        versions.every((entry) => own.has(specRevision(read(entry.name))))
      );
    });
  } catch {
    return false;
  }
}

/**
 * Whether the harness only ever rehearsed: no build of it was activated, each of its runs is a
 * rehearsal's, and its spec was registered by its builds alone.
 */
function onlyRehearsed(dir: string): boolean {
  const [builds, rehearsals, runs] = [
    objectsOf(deploymentsLedger(dir)),
    objectsOf(rehearsalsLedger(dir)),
    objectsOf(runsLedger(dir)),
  ];
  if (!builds || !rehearsals || !runs) return false;
  const isRehearsals = ({ record }: FoldedObject): boolean =>
    (record["trigger"] as { readonly kind?: unknown } | undefined)?.kind === "rehearsal";
  return (
    builds.every(({ state }) => state === "prepared") &&
    runs.every(isRehearsals) &&
    registeredByBuilds(dir, builds)
  );
}

/** Whether the records in the folder are all about this setup, and nobody granted it anything. */
function aboutThisSetup(dir: string, crs: string): boolean {
  if (!onlyRehearsed(dir)) return false;
  const requests = objectsOf(decisionsLedger(dir));
  const receipts = objectsOf(commandsLedgerOf(dir));
  const inbox = objectsOf(attentionActionsLedger(dir));
  const commits = linesOf(join(dir, SPEC_COMMITS));
  const revisions = linesOf(join(dir, agreementRevisionsFileOf(dir)));
  if (!requests || !receipts || !inbox || !commits || !revisions) return false;
  const ungranted = requests.every(({ state, record }) => {
    const subject = record["subject"] as { readonly crs?: unknown } | undefined;
    return (
      record["kind"] === AGREEMENT_APPROVAL_KIND &&
      subject?.crs === crs &&
      record["decision"] !== "grant" &&
      state !== "granted" &&
      state !== "consumed"
    );
  });
  // Every request here is this setup's, so a refusal given from the inbox is of one of them.
  const refused = inbox.every(
    ({ record }) => record["how"] === "decided" && record["choice"] === "deny",
  );
  if (!ungranted || !refused) return false;
  const refusals = new Set(inbox.map(({ record }) => record["cmd"]));
  const made = new Set(commits.map((row) => row["toRev"]));
  return (
    receipts.every(
      ({ id, state, record }) =>
        SETUP_COMMANDS.has(record["kind"]) ||
        (REFUSABLE.has(record["kind"]) && state === "rejected") ||
        refusals.has(id) ||
        requests.some((asked) => String(record["target"]).endsWith(`/decision/${asked.id}`)),
    ) &&
    commits.every((row) => (SETUP_WRITERS as readonly unknown[]).includes(row["writer"])) &&
    revisions.every((row) => made.has(row["specRev"]))
  );
}

type Records =
  | { readonly files: readonly string[]; readonly folders: readonly string[] }
  | { readonly why: string };

/** CrewHaus's records in the folder when they all go with the setup, or why they stay. */
function setupRecords(dir: string, crs: string): Records {
  const files: string[] = [];
  const folders: string[] = [];
  let history = false;
  const walk = (at: string): boolean => {
    folders.push(at);
    for (const entry of listed(at)) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        if (!walk(path)) return false;
      } else if (!entry.isFile()) return false;
      else if (besideRecords(dir, relative(dir, path))) files.push(path);
      else history = true;
    }
    return true;
  };
  const top = join(dir, CREWHAUS_DIR);
  if (!isThere(top)) return { files, folders };
  if (!lstatSync(top).isDirectory() || !walk(top)) return { why: KEPT.others };
  if (history || !aboutThisSetup(dir, crs)) return { why: KEPT.history };
  const held = heldByRecords(dir);
  return held === undefined ? { files, folders } : { why: held };
}

/**
 * Why the harness folder would stay once the files in `gone` are removed, or `undefined`
 * when nothing would be left in it but this setup's own records. Pure.
 */
export function folderKept(
  dir: string,
  crs: string,
  rows: readonly ResourceRow[],
  gone: ReadonlySet<string>,
): string | undefined {
  const wrote = new Set(rows.filter((r) => r.state !== "removed").map((r) => r.path));
  let ours = false;
  /** Whether everything under `at` is the session's, or on the way to it. */
  const walk = (at: string): boolean =>
    listed(at).every((entry) => {
      const path = join(at, entry.name);
      if (at === dir && entry.name === CREWHAUS_DIR) return true;
      if (gone.has(path)) return true;
      if (wrote.has(path)) {
        ours = true;
        return true;
      }
      return entry.isDirectory() && [...wrote].some((p) => p && isUnder(path, p)) && walk(path);
    });
  if (!walk(dir)) return KEPT.others;
  const records = setupRecords(dir, crs);
  if ("why" in records && records.why === KEPT.others) return KEPT.others;
  if (ours) return KEPT.ours;
  return "why" in records ? records.why : undefined;
}

/**
 * Remove the harness folder once only this setup's records are left in it. They are looked
 * at again and removed one by one under the lock every writer of them takes, so a grant that
 * was recorded first keeps them all. Answers why the folder stayed, or `undefined`.
 */
export async function removeHarnessFolder(
  dir: string,
  crs: string,
  rows: readonly ResourceRow[],
): Promise<string | undefined> {
  const before = folderKept(dir, crs, rows, new Set());
  if (before !== undefined) return before;
  const why = await removeSetupRecords(dir, crs);
  if (why !== undefined) return why;
  rmdirSync(dir);
  return undefined;
}

/** Remove this setup's records from a harness folder, and nothing else. Answers why they stayed. */
async function removeSetupRecords(dir: string, crs: string): Promise<string | undefined> {
  if (!existsSync(join(dir, CREWHAUS_DIR))) return undefined;
  const { lockFile } = controlPaths(dir);
  const why = await withLedgerLock(decisionsLedger(dir), () => {
    const records = setupRecords(dir, crs);
    if ("why" in records) return records.why;
    // What names another record goes first, so a stop part way leaves nothing unexplained.
    const { decisionsDir, attentionDir } = controlPaths(dir);
    const turn = (path: string): number => {
      const isIn = (at: string) => isBelow(join(dir, at), path);
      return isIn(SPEC_VERSIONS) ? 0 : [decisionsDir, attentionDir, SPEC_STATE].some(isIn) ? 2 : 1;
    };
    const ordered = [...records.files].sort((x, y) => turn(x) - turn(y));
    for (const path of ordered) {
      if (linkBetween(dir, path)) return KEPT.others;
      if (relative(dir, path) !== lockFile) unlinkSync(path);
    }
    return undefined;
  });
  if (typeof why === "string") return why;
  if (why !== undefined) throw new Error(why.reason);
  const left = setupRecords(dir, crs);
  if ("why" in left) return left.why;
  // Deepest first. One that something was just written to is not empty, and stops this.
  for (const folder of [...left.folders].reverse()) rmdirSync(folder);
  return undefined;
}

/**
 * The folders that were there before the session used them, a person's own: the one its
 * harness is in, and any its records stayed in.
 */
export function ownFolders(rows: readonly ResourceRow[]): string[] {
  const there = rows.filter((r) => r.state !== "removed");
  const made = new Set(
    there
      .filter((r) => r.kind === "harness-dir" && r.own !== true && !notKnownMade(r))
      .map((r) => r.path),
  );
  const dirs = there
    .filter((r) => r.own === true || r.kind === "spec-file")
    .map(folderNamed)
    .filter((dir) => dir !== undefined && !made.has(dir));
  return [...new Set(dirs)] as string[];
}

/** The name a file has while it is written, before it takes its own: `.crewhaus.yaml.<hex>.tmp`. */
const PART_WRITTEN_RE = /^\.(.+)\.[0-9a-f]{8,64}\.tmp$/;

/**
 * What a stop in the middle of a write left beside the session's files: not the file, and not
 * anything a person made. Each is named with the kind of file it was going to be. Pure.
 */
export function partWritten(
  rows: readonly ResourceRow[],
): readonly { readonly kind: ResourceRow["kind"]; readonly path: string }[] {
  const files = rows.filter(
    (r): r is ResourceRow & { readonly path: string } =>
      r.path !== undefined &&
      (r.kind === "spec-file" || r.kind === "eval-file" || r.kind === "knowledge-file"),
  );
  return [...new Set(files.map((r) => dirname(r.path)))].flatMap((dir) => {
    let names: readonly string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      const whole = PART_WRITTEN_RE.exec(name)?.[1];
      const row = files.find((r) => whole !== undefined && r.path === join(dir, whole));
      return row === undefined ? [] : [{ kind: row.kind, path: join(dir, name) }];
    });
  });
}

/**
 * Why CrewHaus's records in a person's own folder would stay once the files in `gone` are
 * removed, or `undefined`: they go with the harness, and stay while a file of it does. Pure.
 */
export function recordsKept(
  dir: string,
  crs: string,
  rows: readonly ResourceRow[],
  gone: ReadonlySet<string>,
): string | undefined {
  if (!isRealFolder(dir)) return undefined;
  const left = rows.some(
    (r) =>
      r.state !== "removed" &&
      r.kind !== "registry-entry" &&
      r.path !== undefined &&
      isBelow(dir, r.path) &&
      !gone.has(r.path) &&
      isThere(r.path),
  );
  if (left) return KEPT.ours;
  const records = setupRecords(dir, crs);
  return "why" in records ? records.why : undefined;
}

/**
 * Leave a person's own folder as it was before the session used it: without this setup's
 * records, by the same checks and under the same lock as {@link removeHarnessFolder}.
 * Answers why they stayed, or `undefined`.
 */
export async function clearOwnFolder(
  dir: string,
  crs: string,
  rows: readonly ResourceRow[],
): Promise<string | undefined> {
  const before = recordsKept(dir, crs, rows, new Set());
  if (before !== undefined || !isRealFolder(dir)) return before;
  return removeSetupRecords(dir, crs);
}
