/**
 * `<harness>/.crewhaus/run/` — the ops-state tree.
 *
 * ```
 * .crewhaus/run/
 *   daemon.json          the singleton runfile (atomic tmp+rename, 0600)
 *   runs.jsonl           append-only run ledger (open record + close patch)
 *   logs/<runId>.log     captured child stdout+stderr
 *   logs/<runId>.events.jsonl   extracted TraceEvents (scrubbed)
 *   logs/<runId>.runs.jsonl     where each canonical run's first event is in it
 *   logs/<runId>.cursor  the pump's byte-exact resume point
 *   control-token        minted control.v1 bearer, 0600
 *   gateway-jwt-secret   a managed daemon's generated signing secret, 0600, replaced each boot
 *   .gitignore           `*`, written beside that secret and left alone when one exists
 * ```
 *
 * Everything is harness-local on purpose: `state backup` and `retire`
 * capture ops history without knowing it exists, and a harness moved to
 * another machine carries its own run history. The manager keeps pointers,
 * never the record.
 *
 * The ledger never rewrites a line in place. A run is OPENED with a full
 * record and CLOSED by appending a partial record with the same `runId`;
 * readers fold by `runId` with later-wins. A manager killed mid-run
 * therefore leaves an open entry, not a corrupt file. The one exception is
 * retention compaction, which rewrites the whole file atomically — safe
 * because the supervisor is the single writer of this directory.
 */
import {
  constants,
  accessSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { joinRow, openRecordFd, readAt, readPage, readRecordFile } from "@crewhaus/control-records";
import { isDeletePending, waitOutDelete } from "@crewhaus/infra-utils";
import {
  LOG_MAX_BYTES,
  RECORD_MAX_BYTES,
  appendRegularFile,
  openRegularForAppend,
  readRegularText,
  replaceFile,
} from "@crewhaus/tool-safety/regular-file";
import { readHarnessRecordText } from "./contained-read";
import { MANAGER_SETTINGS_MAX_BYTES } from "./manager-settings";
import { type LeaseProbe, PUMP_LEASE_PROBE, pumpLeaseBreakable } from "./trace-pump";
import {
  CONTROL_TOKEN_NAME,
  DEFAULT_RETENTION,
  type DaemonRunfile,
  LOGS_DIR_NAME,
  PRUNED_RUNS_NAME,
  RUNFILE_NAME,
  RUNFILE_VERSION,
  RUN_DIR_SEGMENTS,
  RUN_LEDGER_NAME,
  type RetentionPolicy,
  type RunLedgerEntry,
  type RunLedgerPatch,
  START_LOCK_NAME,
  type StartLock,
} from "./types";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** `<harness>/.crewhaus/run`. */
export function runDir(harnessDir: string): string {
  return join(harnessDir, ...RUN_DIR_SEGMENTS);
}

/** `<harness>/.crewhaus/run/logs`. */
export function logsDir(harnessDir: string): string {
  return join(runDir(harnessDir), LOGS_DIR_NAME);
}

/** `<harness>/.crewhaus/run/logs/<runId>.log`. */
export function runLogPath(harnessDir: string, runId: string): string {
  return join(logsDir(harnessDir), `${runId}.log`);
}

/** The durable extracted-events file for a run. */
export function runEventsPath(harnessDir: string, runId: string): string {
  return join(logsDir(harnessDir), `${runId}.events.jsonl`);
}

/**
 * An execution's run index: one `{run, off, at}` line per canonical run, `off` being
 * where that run's first event sits in the execution's events file.
 */
export function runIndexPath(harnessDir: string, runId: string): string {
  return join(logsDir(harnessDir), `${runId}.runs.jsonl`);
}

/** The pump's resume cursor for a run. */
export function runCursorPath(harnessDir: string, runId: string): string {
  return join(logsDir(harnessDir), `${runId}.cursor`);
}

/** The run's pump lease: only the pump that holds it writes the run's events. */
export function runPumpLockPath(harnessDir: string, runId: string): string {
  return join(logsDir(harnessDir), `${runId}.pump.lock`);
}

/** `<harness>/.crewhaus/run/pruned.jsonl`: which runs retention removed, and when. */
export function prunedRunsPath(harnessDir: string): string {
  return join(runDir(harnessDir), PRUNED_RUNS_NAME);
}

/** `<harness>/.crewhaus/run/control-token`. */
export function controlTokenPath(harnessDir: string): string {
  return join(runDir(harnessDir), CONTROL_TOKEN_NAME);
}

/** `<harness>/.crewhaus/run/daemon.json`. */
export function runfilePath(harnessDir: string): string {
  return join(runDir(harnessDir), RUNFILE_NAME);
}

/** True when a runfile exists at all — the cheap check before the parse. */
export function runfileExists(harnessDir: string): boolean {
  return existsSync(runfilePath(harnessDir));
}

/** `<harness>/.crewhaus/run/daemon.lock`. */
export function startLockPath(harnessDir: string): string {
  return join(runDir(harnessDir), START_LOCK_NAME);
}

/** Create the run tree (0700 dirs). Idempotent. */
export function ensureRunDir(harnessDir: string): string {
  const dir = runDir(harnessDir);
  mkdirSync(join(dir, LOGS_DIR_NAME), { recursive: true, mode: 0o700 });
  return dir;
}

/** Run ids are `run_<16 hex>` — the same SAFE_ID shape the server's path
 *  guards accept, so a runId can be a URL segment without further checks. */
export const RUN_ID_RE = /^run_[0-9a-f]{16}$/;

/** Mint a run id. `randomHex` is injected in tests for determinism. */
export function newRunId(randomHex: () => string = defaultRandomHex): string {
  return `run_${randomHex()}`;
}

function defaultRandomHex(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// The runfile
// ---------------------------------------------------------------------------

/** Write `daemon.json` atomically, 0600. */
export function writeRunfile(harnessDir: string, runfile: DaemonRunfile): void {
  ensureRunDir(harnessDir);
  replaceFile(
    join(runDir(harnessDir), RUNFILE_NAME),
    `${JSON.stringify(runfile, null, 2)}\n`,
    0o600,
  );
}

/** The most a small run record (`daemon.json`, `supervision.json`) is read to. */
const RUN_RECORD_MAX_BYTES = 64 * 1024;

/**
 * A small record in the run directory, opened only as a regular file inside
 * the harness, without blocking and without following a link at its name.
 * Anything else, and a record larger than any the supervisor writes, reads as
 * `undefined`; `missing` says the record is simply not there.
 */
function readRunRecord(
  harnessDir: string,
  name: string,
): { readonly text: string } | { readonly missing: boolean } {
  const read = readRecordFile(harnessDir, join(runDir(harnessDir), name), RUN_RECORD_MAX_BYTES);
  if (!read.ok) return { missing: read.code === "not-found" };
  if (read.truncated) return { missing: false };
  return { text: read.text };
}

/**
 * Read `daemon.json`. Absent, unreadable, unparseable, or shape-invalid all
 * read as "no runfile" — a corrupt runfile must never wedge a harness shut,
 * and the caller's next start simply overwrites it. It is read only as a
 * regular file inside the harness: a named pipe, a device or a link reads as
 * no runfile, and the read never waits on one.
 */
export function readRunfile(harnessDir: string): DaemonRunfile | undefined {
  const record = readRunRecord(harnessDir, RUNFILE_NAME);
  if (!("text" in record)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(record.text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const pid = r["pid"];
  const startTime = r["pidStartTimeMs"];
  const fingerprint = r["argvFingerprint"];
  if (typeof pid !== "number" || !Number.isInteger(pid)) return undefined;
  if (typeof startTime !== "number") return undefined;
  if (typeof fingerprint !== "string") return undefined;
  const num = (key: string): number | undefined => {
    const v = r[key];
    return typeof v === "number" && Number.isInteger(v) ? v : undefined;
  };
  const str = (key: string): string | undefined => {
    const v = r[key];
    return typeof v === "string" ? v : undefined;
  };
  return {
    // Migrate-on-read: a version-less runfile from an older manager is v1.
    v: num("v") ?? RUNFILE_VERSION,
    pid,
    pidStartTimeMs: startTime,
    argvFingerprint: fingerprint,
    ...(num("port") !== undefined ? { port: num("port") as number } : {}),
    ...(num("gatewayPort") !== undefined ? { gatewayPort: num("gatewayPort") as number } : {}),
    ...(num("controlPort") !== undefined ? { controlPort: num("controlPort") as number } : {}),
    ...(str("controlTokenPath") !== undefined
      ? { controlTokenPath: str("controlTokenPath") as string }
      : {}),
    entry: str("entry") ?? "",
    bundleDir: str("bundleDir") ?? "",
    runId: str("runId") ?? "",
    startedAt: str("startedAt") ?? "",
    managerVersion: str("managerVersion") ?? "",
    // Names only — how an adopting manager rebuilds the scrubber the
    // spawning one used. Dropping these on read is what let a
    // `process.env`-sourced secret go unscrubbed after a restart.
    ...(Array.isArray(r["scrubKeys"])
      ? {
          scrubKeys: (r["scrubKeys"] as unknown[]).filter(
            (k): k is string => typeof k === "string",
          ),
        }
      : {}),
    // The deployment the run was started from; absent on a runfile written before one
    // was recorded, and read as absent.
    ...(str("deployment") !== undefined ? { deployment: str("deployment") as string } : {}),
    ...(str("specHash") !== undefined ? { specHash: str("specHash") as string } : {}),
    ...(str("artifactDigest") !== undefined
      ? { artifactDigest: str("artifactDigest") as string }
      : {}),
  };
}

/** `<harness>/.crewhaus/run/supervision.json`: the restart window, kept between managers. */
export const SUPERVISION_FILE_NAME = "supervision.json";

export type SupervisionRecord = { readonly v: 1; readonly restarts: readonly number[] };

export type SupervisionRead =
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly record: SupervisionRecord }
  | { readonly state: "unreadable" };

/**
 * The persisted restart window. Tolerant: anything but a well-formed record,
 * read as a regular file inside the harness, is unreadable.
 */
export function readSupervisionRecord(harnessDir: string): SupervisionRead {
  const record = readRunRecord(harnessDir, SUPERVISION_FILE_NAME);
  if (!("text" in record)) return record.missing ? { state: "absent" } : { state: "unreadable" };
  const text = record.text;
  try {
    const parsed = JSON.parse(text) as { v?: unknown; restarts?: unknown };
    if (parsed.v !== 1 || !Array.isArray(parsed.restarts)) return { state: "unreadable" };
    const restarts = parsed.restarts.filter(
      (t): t is number => typeof t === "number" && Number.isFinite(t),
    );
    return { state: "present", record: { v: 1, restarts } };
  } catch {
    return { state: "unreadable" };
  }
}

/** Write the restart window atomically (tmp + rename, 0600). */
export function writeSupervisionRecord(harnessDir: string, restarts: readonly number[]): void {
  ensureRunDir(harnessDir);
  replaceFile(
    join(runDir(harnessDir), SUPERVISION_FILE_NAME),
    `${JSON.stringify({ v: 1, restarts: [...restarts] })}\n`,
    0o600,
  );
}

/** Remove `daemon.json` (a clean stop). Missing file is success. */
export function clearRunfile(harnessDir: string): void {
  try {
    rmSync(join(runDir(harnessDir), RUNFILE_NAME));
  } catch {
    // Never existed, or a sibling already cleaned it up.
  }
}

// ---------------------------------------------------------------------------
// The start lock
// ---------------------------------------------------------------------------

/**
 * `daemon.lock` — the claim on the daemon SLOT while a start is in flight.
 *
 * The runfile cannot be that claim: it records a pid, and there is no pid
 * until the spawn. Everything between the liveness check and the spawn —
 * the whole preflight run, which parses the spec and probes live ports — sat
 * inside that gap, so two managers starting the same harness within the same
 * second both read "no runfile", both passed preflight, and both spawned.
 *
 * `O_EXCL` create is atomic across processes, so exactly one starter wins.
 * The holder's pid + OS start time are recorded so a lock left behind by a
 * killed manager is BREAKABLE rather than a permanent wedge (see
 * {@link startLockIsStale}), and the winner removes it on every path out of
 * `start()`.
 */
export function acquireStartLock(harnessDir: string, lock: StartLock): boolean {
  ensureRunDir(harnessDir);
  try {
    createStartLock(harnessDir, lock);
  } catch {
    return false;
  }
  return true;
}

/**
 * Take `daemon.lock` for a start, breaking one that `isAbandoned` says nobody holds (an
 * absent or unreadable lock is judged as `undefined`). `false` when somebody holds it.
 *
 * On Windows a lock that is just being deleted is waited for, because nobody holds the slot
 * then. The whole claim is one wait of at most two seconds, and each further try judges
 * what is there by then, so a lock taken meanwhile is never broken on an older verdict.
 */
export async function claimStartLock(
  harnessDir: string,
  lock: StartLock,
  isAbandoned: (found: StartLock | undefined) => boolean,
): Promise<boolean> {
  ensureRunDir(harnessDir);
  try {
    return await waitOutDelete(() => {
      if (createdStartLock(harnessDir, lock)) return true;
      if (!isAbandoned(lookAtStartLock(harnessDir))) return false;
      rmSync(startLockPath(harnessDir), { force: true });
      return createdStartLock(harnessDir, lock);
    });
  } catch {
    return false;
  }
}

/** {@link createStartLock}, answering `false` when there is a lock already. */
function createdStartLock(harnessDir: string, lock: StartLock): boolean {
  try {
    createStartLock(harnessDir, lock);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/** Whether two claims are the same one. */
export function sameStartLock(a: StartLock | undefined, b: StartLock | undefined): boolean {
  return a !== undefined && a.pid === b?.pid && a.at === b.at;
}

/** Create `daemon.lock` with `lock` in it; throws the system's error when it cannot. */
function createStartLock(harnessDir: string, lock: StartLock): void {
  // wx: create-or-fail. This is the whole mutual exclusion.
  const fd = openSync(startLockPath(harnessDir), "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(lock)}\n`);
  } catch {
    // The lock is held either way; its contents are only used for staleness.
  } finally {
    closeSync(fd);
  }
}

/** Read `daemon.lock`. Absent/corrupt reads as "no lock". */
export function readStartLock(harnessDir: string): StartLock | undefined {
  try {
    return lookAtStartLock(harnessDir);
  } catch {
    return undefined;
  }
}

/**
 * {@link readStartLock}, but Windows refusing the read throws: the lock is still there
 * then, and what it says is not known yet.
 */
function lookAtStartLock(harnessDir: string): StartLock | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readRegularText(startLockPath(harnessDir), RECORD_MAX_BYTES));
  } catch (err) {
    if (isDeletePending(err)) throw err;
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const pid = r["pid"];
  const at = r["at"];
  if (typeof pid !== "number" || !Number.isInteger(pid)) return undefined;
  if (typeof at !== "number") return undefined;
  const startTime = r["pidStartTimeMs"];
  return {
    pid,
    at,
    ...(typeof startTime === "number" ? { pidStartTimeMs: startTime } : {}),
  };
}

/** Release `daemon.lock`. Missing file is success. */
export function releaseStartLock(harnessDir: string): void {
  try {
    rmSync(startLockPath(harnessDir));
  } catch {
    // Never existed, or a sibling already broke it.
  }
}

/**
 * {@link releaseStartLock} for the claim `lock`, but on Windows a refused delete is tried
 * again for a moment: a lock left behind by a manager that lives on refuses every start
 * until it is too old to be one. A further try is made only while the file still names
 * `lock`. `false` when the system kept refusing, so the lock is still there.
 */
export async function dropStartLock(harnessDir: string, lock: StartLock): Promise<boolean> {
  let refused = false;
  try {
    await waitOutDelete(() => {
      if (refused && !sameStartLock(lookAtStartLock(harnessDir), lock)) return;
      refused = true;
      rmSync(startLockPath(harnessDir));
    });
    return true;
  } catch (err) {
    // Anything but a refusal: it never existed, or a sibling already broke it.
    return !isDeletePending(err);
  }
}

/** How long a start lock may be held before it is assumed abandoned. Longer
 *  than any preflight run (spec parse + live port probes), short enough that
 *  a manager killed mid-start never wedges a harness for an operator. */
export const START_LOCK_MAX_AGE_MS = 120_000;

/**
 * True when a held lock may be broken: the holder is gone, the holder's pid
 * was recycled (start time moved), or the lock has simply been sitting there
 * longer than any start can legitimately take.
 */
export function startLockIsStale(
  lock: StartLock | undefined,
  probe: {
    readonly isAlive: (pid: number) => boolean | undefined;
    readonly startTimeMs: (pid: number) => number | undefined;
  },
  now: number,
  maxAgeMs: number = START_LOCK_MAX_AGE_MS,
  toleranceMs = 2_000,
): boolean {
  if (lock === undefined) return true;
  if (now - lock.at > maxAgeMs) return true;
  // Only an explicit `false` frees the lock. An undefined probe is "the
  // platform would not say", and treating that as death hands the slot to a
  // second manager while the first is still running — the same reasoning the
  // start-time check below already applies.
  if (probe.isAlive(lock.pid) === false) return true;
  if (lock.pidStartTimeMs !== undefined) {
    const observed = probe.startTimeMs(lock.pid);
    // Unknown start time errs toward "held": refusing a start is safer than
    // stealing the slot from a manager that is really there.
    if (observed !== undefined && Math.abs(observed - lock.pidStartTimeMs) > toleranceMs) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// The run ledger
// ---------------------------------------------------------------------------

const LEDGER_OPEN = { mode: 0o600 } as const;

function runLedgerPath(harnessDir: string): string {
  return join(runDir(harnessDir), RUN_LEDGER_NAME);
}

/** Append the opening record for a run. Throws where the ledger is no regular file. */
export function appendRunLedger(harnessDir: string, entry: RunLedgerEntry): void {
  ensureRunDir(harnessDir);
  appendRegularFile(runLedgerPath(harnessDir), `${JSON.stringify(entry)}\n`, LEDGER_OPEN);
}

/**
 * Throws now what {@link appendRunLedger} would throw later: asked before a run's process is
 * started. The ledger is made when there is none.
 */
export function requireRunLedger(harnessDir: string): void {
  ensureRunDir(harnessDir);
  closeSync(openRegularForAppend(runLedgerPath(harnessDir), LEDGER_OPEN));
}

/**
 * Throws when a new run could not have its files, its start's lock and what it prints among them:
 * asked before the run it replaces is stopped.
 */
export function requireRunLog(harnessDir: string): void {
  ensureRunDir(harnessDir);
  for (const dir of [runDir(harnessDir), logsDir(harnessDir)]) {
    accessSync(dir, constants.W_OK | constants.X_OK);
  }
  // Anything else in the lock's place is taken for one that was left behind, and removed.
  if (lstatSync(startLockPath(harnessDir), { throwIfNoEntry: false })?.isDirectory() === true) {
    throw new Error(
      `${startLockPath(harnessDir)} is a folder, and a start locks with a file there`,
    );
  }
}

/** Append a closing/annotating patch for an existing run. */
export function patchRunLedger(harnessDir: string, patch: RunLedgerPatch): void {
  ensureRunDir(harnessDir);
  appendRegularFile(runLedgerPath(harnessDir), `${JSON.stringify(patch)}\n`, LEDGER_OPEN);
}

/** How much of the run ledger one read takes at a time. */
const LEDGER_CHUNK_BYTES = 64 * 1024;

/** The most bytes of the run ledger one read takes: its newest bytes. */
export const RUN_LEDGER_READ_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The run ledger's newest text, opened only as a regular file inside the harness
 * (a link at its name is followed only while it stays inside) and without
 * blocking, then read to the size its descriptor reports, at most `maxBytes` of
 * it: from `size - maxBytes`, with the first, partial line left out, and
 * `truncated` said. Anything else reads as empty.
 */
function readLedgerText(
  harnessDir: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const path = runLedgerPath(harnessDir);
  const opened = openRecordFd(harnessDir, path, "in-parts", true);
  if (!opened.ok) return { text: "", truncated: false };
  try {
    const size = opened.stats.size;
    const from = Math.max(0, size - maxBytes);
    const decoder = new TextDecoder();
    const chunk = new Uint8Array(Math.min(LEDGER_CHUNK_BYTES, Math.max(size - from, 1)));
    let text = "";
    for (let at = from; at < size; ) {
      const got = readAt(opened.fd, chunk, Math.min(chunk.length, size - at), at);
      if (got === 0) break;
      text += decoder.decode(chunk.subarray(0, got), { stream: true });
      at += got;
    }
    text += decoder.decode();
    if (from === 0) return { text, truncated: false };
    // The window starts inside a line, or at the start of one it cannot tell apart.
    const nl = text.indexOf("\n");
    return { text: nl === -1 ? "" : text.slice(nl + 1), truncated: true };
  } catch {
    return { text: "", truncated: false };
  } finally {
    closeSync(opened.fd);
  }
}

/** The run ledger as read: its folded rows, and whether older bytes were left unread. */
export type RunLedgerView = {
  readonly entries: RunLedgerEntry[];
  /** The ledger is larger than one read takes: its oldest rows are not here. */
  readonly truncated: boolean;
};

/**
 * Read the ledger's newest {@link RUN_LEDGER_READ_MAX_BYTES}, folded by `runId`
 * (later lines win) and ordered by first appearance, and say whether older bytes
 * were left unread. Torn lines are skipped, never fatal — a manager killed
 * mid-append leaves a partial final line and the rest of the history must still
 * read. A ledger that is not a regular file inside the harness reads as no rows.
 * A view: never a source for rewriting the ledger while `truncated`.
 */
export function readRunLedgerView(
  harnessDir: string,
  maxBytes: number = RUN_LEDGER_READ_MAX_BYTES,
): RunLedgerView {
  const read = readLedgerText(harnessDir, maxBytes);
  return { entries: foldLedgerText(read.text), truncated: read.truncated };
}

/** {@link readRunLedgerView}'s rows alone. */
export function readRunLedger(harnessDir: string): RunLedgerEntry[] {
  return readRunLedgerView(harnessDir).entries;
}

/**
 * The whole run ledger, folded as {@link foldLedgerText} folds it, read a chunk at a time
 * so no more than one chunk and one line are held as text; `undefined` when it cannot be
 * read whole (it is not a regular file inside the harness, it holds more than
 * {@link LOG_MAX_BYTES}, or a read fails).
 */
function foldWholeLedger(harnessDir: string): RunLedgerEntry[] | undefined {
  const path = runLedgerPath(harnessDir);
  const opened = openRecordFd(harnessDir, path, LOG_MAX_BYTES, true);
  if (!opened.ok) return undefined;
  const fold = createLedgerFold();
  try {
    const size = opened.stats.size;
    const decoder = new TextDecoder();
    const chunk = new Uint8Array(LEDGER_CHUNK_BYTES);
    // The pieces of a line that runs over several chunks, joined once it has ended.
    let pieces: string[] = [];
    for (let at = 0; at < size; ) {
      const got = readAt(opened.fd, chunk, Math.min(chunk.length, size - at), at);
      if (got === 0) break;
      at += got;
      const text = decoder.decode(chunk.subarray(0, got), { stream: true });
      const nl = text.lastIndexOf("\n");
      if (nl === -1) {
        pieces.push(text);
        continue;
      }
      fold.lines(pieces.join("") + text.slice(0, nl));
      pieces = [text.slice(nl + 1)];
    }
    fold.lines(pieces.join("") + decoder.decode());
    return fold.entries();
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

function foldLedgerText(text: string): RunLedgerEntry[] {
  const fold = createLedgerFold();
  fold.lines(text);
  return fold.entries();
}

/** A run ledger fold fed text a block of whole lines at a time. */
function createLedgerFold(): {
  lines(text: string): void;
  entries(): RunLedgerEntry[];
} {
  // One object per run, which each of its rows adds to.
  const byId = new Map<string, Record<string, unknown>>();
  return {
    lines(text) {
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          continue; // torn line — skip it, keep reading
        }
        if (typeof obj !== "object" || obj === null) continue;
        const rec = obj as Record<string, unknown>;
        const runId = rec["runId"];
        if (typeof runId !== "string" || runId === "") continue;
        let known = byId.get(runId);
        if (known === undefined) {
          known = Object.create(null) as Record<string, unknown>;
          known["runId"] = runId;
          byId.set(runId, known);
        }
        joinRow(known, rec);
      }
    },
    entries: () => [...byId.values()].map((known) => ({ ...known }) as RunLedgerEntry),
  };
}

/** The most recent ledger entries, newest last (file order). */
export function recentRuns(harnessDir: string, limit: number): RunLedgerEntry[] {
  return recentRunsView(harnessDir, limit).entries;
}

/** {@link recentRuns}, saying whether the ledger read stopped short of its oldest rows. */
export function recentRunsView(harnessDir: string, limit: number): RunLedgerView {
  const view = readRunLedgerView(harnessDir);
  const all = view.entries;
  return {
    entries: limit >= all.length ? all : all.slice(all.length - limit),
    truncated: view.truncated,
  };
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/**
 * Read `manager.logRetention` from `<harness>/.crewhaus/settings.json`,
 * falling back to the defaults (20 runs / 50 MB). Any read or shape problem
 * degrades to the defaults — retention is never a reason to refuse a spawn.
 * The file is read only as a regular file inside the harness, without waiting.
 */
export function readRetentionPolicy(
  harnessDir: string,
  defaults: RetentionPolicy = DEFAULT_RETENTION,
): RetentionPolicy {
  const text = readHarnessRecordText(
    harnessDir,
    join(harnessDir, ".crewhaus", "settings.json"),
    MANAGER_SETTINGS_MAX_BYTES,
  );
  if (text === undefined) return defaults;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return defaults;
  }
  const manager = (raw as Record<string, unknown> | null)?.["manager"];
  const retention = (manager as Record<string, unknown> | undefined)?.["logRetention"];
  if (typeof retention !== "object" || retention === null) return defaults;
  const r = retention as Record<string, unknown>;
  const runs =
    typeof r["runs"] === "number" && r["runs"] > 0 ? Math.floor(r["runs"]) : defaults.runs;
  const bytes =
    typeof r["bytes"] === "number" && r["bytes"] > 0 ? Math.floor(r["bytes"]) : defaults.bytes;
  return { runs, bytes };
}

export type PruneResult = {
  /** Run ids whose captured files were removed. */
  readonly removedRuns: readonly string[];
  readonly removedBytes: number;
  /** True when the ledger was compacted to the retained window. */
  readonly compactedLedger: boolean;
};

/** Compact the ledger once it holds this many times the retained runs. */
const LEDGER_COMPACT_FACTOR = 3;

/**
 * Enforce retention over `logs/`: keep the newest `policy.runs` runs, and
 * drop further runs from the oldest end until the retained log bytes fit
 * `policy.bytes`. A run's `.log`, `.events.jsonl`, `.runs.jsonl` and `.cursor`
 * files are removed together — they are one artifact.
 *
 * `keepRunIds` protects live runs from a prune triggered by a burst of
 * short-lived siblings.
 *
 * Before the first file is removed, `{v, at, runs}` is appended to
 * `pruned.jsonl` (stamped by `now`); when that cannot be written, nothing is
 * removed. A run's `.pump.lock` goes with it only when its holder is provably
 * gone (`probe`).
 */
export function pruneRuns(
  harnessDir: string,
  policy: RetentionPolicy = DEFAULT_RETENTION,
  keepRunIds: readonly string[] = [],
  now: () => number = Date.now,
  probe: LeaseProbe = PUMP_LEASE_PROBE,
  limits: { readonly ledgerReadMaxBytes?: number } = {},
): PruneResult {
  const dir = logsDir(harnessDir);
  if (!existsSync(dir)) return { removedRuns: [], removedBytes: 0, compactedLedger: false };
  const ledgerView = readRunLedgerView(
    harnessDir,
    limits.ledgerReadMaxBytes ?? RUN_LEDGER_READ_MAX_BYTES,
  );
  const ledger = ledgerView.entries;
  // Ledger order is authoritative (append order = chronological); runs with
  // captured files but no ledger entry sort first (older/orphaned).
  const ledgerOrder = new Map(ledger.map((e, i) => [e.runId, i]));
  const sizes = new Map<string, number>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { removedRuns: [], removedBytes: 0, compactedLedger: false };
  }
  for (const name of names) {
    const runId = runIdOfCaptureFile(name);
    if (runId === undefined) continue;
    let size = 0;
    try {
      size = statSync(join(dir, name)).size;
    } catch {
      size = 0;
    }
    sizes.set(runId, (sizes.get(runId) ?? 0) + size);
  }
  const ordered = [...sizes.keys()].sort(
    (a, b) => (ledgerOrder.get(a) ?? -1) - (ledgerOrder.get(b) ?? -1),
  );
  const protectedIds = new Set(keepRunIds);
  const evict = new Set<string>();
  // Count cap: everything beyond the newest `policy.runs`.
  const overflow = Math.max(0, ordered.length - policy.runs);
  for (let i = 0; i < overflow; i++) {
    const id = ordered[i];
    if (id !== undefined && !protectedIds.has(id)) evict.add(id);
  }
  // Byte cap: keep dropping from the oldest retained end.
  let retainedBytes = ordered
    .filter((id) => !evict.has(id))
    .reduce((sum, id) => sum + (sizes.get(id) ?? 0), 0);
  for (const id of ordered) {
    if (retainedBytes <= policy.bytes) break;
    if (evict.has(id) || protectedIds.has(id)) continue;
    evict.add(id);
    retainedBytes -= sizes.get(id) ?? 0;
  }

  // What is removed is on record first: a reader that finds a run's files gone can say
  // retention removed them. A marker that cannot be written removes nothing.
  if (evict.size > 0 && !recordPruned(harnessDir, [...evict], now())) {
    return { removedRuns: [], removedBytes: 0, compactedLedger: false };
  }
  let removedBytes = 0;
  for (const id of evict) {
    for (const suffix of [".log", ".events.jsonl", ".runs.jsonl", ".cursor"]) {
      const path = join(dir, `${id}${suffix}`);
      try {
        removedBytes += statSync(path).size;
        pruneSeams.beforeUnlink?.(path);
        rmSync(path);
      } catch {
        // Absent sibling file — nothing to remove.
      }
    }
    // A pump lease goes with its run only when no live manager provably holds it.
    const lock = runPumpLockPath(harnessDir, id);
    if (existsSync(lock) && pumpLeaseBreakable(lock, probe, now())) {
      try {
        pruneSeams.beforeUnlink?.(lock);
        rmSync(lock);
      } catch {
        // Taken by a racing prune, or not ours to remove.
      }
    }
  }

  let compactedLedger = false;
  // The ledger is rewritten from all of it: a ledger larger than one read is folded whole,
  // a chunk at a time, never from the part a read takes.
  const whole =
    evict.size === 0 ? undefined : ledgerView.truncated ? foldWholeLedger(harnessDir) : ledger;
  if (whole !== undefined && whole.length > policy.runs * LEDGER_COMPACT_FACTOR) {
    const kept = whole.filter((e) => !evict.has(e.runId));
    replaceFile(
      runLedgerPath(harnessDir),
      kept.map((e) => `${JSON.stringify(e)}\n`).join(""),
      0o600,
    );
    compactedLedger = true;
  }
  return { removedRuns: [...evict], removedBytes, compactedLedger };
}

type PruneSeams = { readonly beforeUnlink?: (path: string) => void };

let pruneSeams: PruneSeams = {};

/** Test seam: watch each unlink a prune makes. Pass `undefined` to restore. */
export function _setPruneSeamsForTest(next: PruneSeams | undefined): void {
  pruneSeams = next ?? {};
}

/**
 * Append `{v: 1, at, runs}` to `pruned.jsonl`, at `0600`, refusing a link at its name.
 * `false` when it could not be written.
 */
function recordPruned(harnessDir: string, runs: readonly string[], at: number): boolean {
  try {
    ensureRunDir(harnessDir);
    const line = `${JSON.stringify({ v: 1, at: new Date(at).toISOString(), runs })}\n`;
    appendRegularFile(prunedRunsPath(harnessDir), line, { mode: 0o600, followLinks: false });
    return true;
  } catch {
    return false;
  }
}

/** How many of `pruned.jsonl`'s newest lines {@link readPrunedRuns} looks in. */
export const PRUNED_LOOKUP_LINES = 1000;

/**
 * The run ids retention removed, from the newest `maxLines` lines of `pruned.jsonl`,
 * oldest prune first. The record is read contained to the harness directory: a link at
 * its name, a FIFO or anything else that is not a regular file is not on record, and
 * neither is a line too long to be one. A torn or malformed line is skipped. Reads only.
 */
export function readPrunedRuns(
  harnessDir: string,
  maxLines = PRUNED_LOOKUP_LINES,
): ReadonlySet<string> {
  const out = new Set<string>();
  let items: readonly { readonly record: Record<string, unknown> }[];
  try {
    items = readPage(
      { root: harnessDir, records: { file: join(...RUN_DIR_SEGMENTS, PRUNED_RUNS_NAME) } },
      { limit: maxLines },
    ).items;
  } catch {
    return out;
  }
  for (const { record } of [...items].reverse()) {
    const runs = record["runs"];
    if (!Array.isArray(runs)) continue;
    for (const id of runs) if (typeof id === "string") out.add(id);
  }
  return out;
}

/** `run_x.log` / `run_x.events.jsonl` / `run_x.runs.jsonl` / `run_x.cursor` → `run_x`. */
function runIdOfCaptureFile(name: string): string | undefined {
  for (const suffix of [".events.jsonl", ".runs.jsonl", ".cursor", ".log"]) {
    if (name.endsWith(suffix)) {
      const id = name.slice(0, -suffix.length);
      return RUN_ID_RE.test(id) ? id : undefined;
    }
  }
  return undefined;
}
