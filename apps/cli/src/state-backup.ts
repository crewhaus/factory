/**
 * Item 69 — `crewhaus state backup|restore`: snapshot and transport the
 * cwd-local `.crewhaus/` state directory.
 *
 * A harness's entire accumulated state — sessions, feedback, memories,
 * datasets, spec registry, optimize runs, durable-state sqlite — lives in
 * `.crewhaus/` next to wherever the harness runs. That locality is a feature
 * (the standalone-harness convention) until the box dies, or until feedback
 * captured on a DEPLOYED bot needs to travel back to the dev machine before
 * `crewhaus distill` can learn from it. `backup` packs the dir into a
 * gzipped tarball with a manifest; `restore` unpacks it — full replace
 * (`--force`, existing state moved aside, never deleted) or additive merges
 * (`--merge feedback|all`).
 *
 * Like `feedback.ts` / `justification-gate.ts`, this module has NO
 * import-time side effects (the entry file `index.ts` runs a top-level argv
 * switch and so cannot be imported by a test without executing the CLI).
 * The exported functions do touch the filesystem and spawn the system `tar`
 * binary: Bun (1.3.x) ships gzip (`Bun.gzipSync`) but no tar API and the
 * repo takes no archive dependency, so the ubiquitous system `tar` (bsdtar
 * on macOS/Windows, GNU tar on Linux) does the packing/unpacking via
 * `Bun.spawn` argv arrays (no shell). Backup NEVER modifies a source file:
 * every archived file is staged as an exact byte copy — which is what makes
 * the round-trip byte-identical, so a hash-chained `.crewhaus/audit` dir
 * still passes `@crewhaus/audit-log`'s `verify()` after backup → restore.
 *
 * SQLITE SAFETY: a live `@crewhaus/durable-state` writer (WAL journaling)
 * can tear a naive byte copy — the main db file alone is missing whatever
 * sits in `-wal`. Any file carrying the SQLite magic header is therefore
 * snapshotted through `bun:sqlite`: open read-only, `db.serialize()` (the
 * sqlite serialize API — a consistent point-in-time image with WAL frames
 * folded in), and the snapshot bytes are archived in place of the raw file;
 * its `-wal`/`-shm`/`-journal` sidecars are dropped as folded. When a
 * snapshot fails (corrupt file, exclusive lock) the raw bytes are copied
 * instead and the manifest records `sqliteConsistent: false` so the
 * operator knows the copy may be torn.
 *
 * SECRETS: a backup leaves out the bearer secrets a daemon makes again at
 * every start (`DEFAULT_BACKUP_EXCLUDES`) unless `--include` names one, and
 * the tarball is readable only by its owner (mode 0600) from the moment it
 * exists.
 *
 * PEOPLE: a backup leaves out the harness's people records, the files of a
 * conversation that used a person's profile (`peopleArtifactsIn`), and what
 * such a conversation saved: facts and its reasons for forgetting one, wiki
 * versions, working state, trash, and the words of work items that it wrote or
 * that they quote from it (`leaveOutConversations`), approval requests,
 * ratings, review entries, the standing rules made from its calls, the
 * questions its runs were started with and the spec drafts runs left
 * (`leaveOutConversationLines`). Where there is such a conversation, a
 * place that no filter goes through and that is none a copy keeps whole
 * (harness-lifecycle's `copy-places`) is left out whole and named. All of it is taken out of the staged
 * copies, never of a live file. `--include-people` keeps it; `--include` never brings
 * any of it back. A backup made with them is recorded in the people vault
 * before the tarball exists, so erasing that person names it.
 *
 * Deliberately OUT OF SCOPE: S3/R2 upload (sync the tarball with your own
 * tooling — `aws s3 cp`, rclone, …) and a scheduled-cron template (a
 * `templates/` convention is landing on another branch).
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  constants,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  ContinuityLockError,
  WRITERS_FILE,
  isWritersRecord,
  noteBroughtIn,
  stateScopeOf,
  withScopeLocks,
  writersForCopy,
  writersTextIn,
} from "@crewhaus/continuity-store";
import {
  PEOPLE_MARKER,
  appendTouchedFrom,
  isLeftBehind,
  mayHaveLostRecords,
  touchedInHarness,
} from "@crewhaus/control-records";
import {
  type CopyAnswer,
  type LeftOutLines,
  PEOPLE_ARTIFACT_DIRS,
  PEOPLE_ARTIFACT_FILES,
  type PeopleArtifacts,
  REHEARSAL_COPIES_DIR,
  RUN_TOKEN_FILES,
  leaveOutConversationLines,
  peopleArtifactsIn,
  removePeopleArtifacts,
  stateHoldsPeople,
  touchedForCopy,
} from "@crewhaus/harness-lifecycle";
import { leaveOutConversations, unreadForConversations } from "@crewhaus/knowledge-index/erasure";
import { type FeedbackRecord, extractFeedbackRecords, mergeFeedback } from "./feedback";
import { shellQuote } from "./schedule-generate";

export {
  COPY_FILTERED_PLACES,
  type CopyAnswer,
  PEOPLE_ARTIFACT_DIRS,
  PEOPLE_ARTIFACT_FILES,
  REHEARSAL_COPIES_DIR,
  RUN_TOKEN_FILES,
  leaveOutConversationLines,
  peopleArtifactsIn,
  peopleArtifactsOf,
  removePeopleArtifacts,
  removeRehearsalCopies,
  removeRunTokens,
  undecidedIn,
} from "@crewhaus/harness-lifecycle";
export { leaveOutConversations, unreadForConversations };

/** Manifest file name at the archive root (NOT restored into `.crewhaus`). */
export const MANIFEST_FILENAME = "backup-manifest.json";

/**
 * What a backup leaves out by default, relative to the state directory: the
 * run tokens (exactly those files; `--include` keeps one, and a restore loses
 * nothing without them), and the people records (an entry ending in `/` is
 * every file under that directory; only `--include-people` keeps them), and the copies its
 * rehearsals run in, which nothing keeps.
 */
export const DEFAULT_BACKUP_EXCLUDES: readonly string[] = [
  ...RUN_TOKEN_FILES,
  ...PEOPLE_ARTIFACT_DIRS.map((dir) => `${dir}/`),
  ...PEOPLE_ARTIFACT_FILES,
  `${REHEARSAL_COPIES_DIR}/`,
];

/** Whether a state-dir-relative path is one {@link DEFAULT_BACKUP_EXCLUDES} names. */
export function isDefaultExcluded(relPath: string): boolean {
  return DEFAULT_BACKUP_EXCLUDES.some((entry) =>
    entry.endsWith("/") ? relPath.startsWith(entry) : relPath === entry,
  );
}

/** First 16 bytes of every SQLite main database file: "SQLite format 3\\0"
 *  (spelled as code points so the source carries no literal NUL). */
const SQLITE_MAGIC_BYTES = new Uint8Array([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
]);

/** Sidecar suffixes a live sqlite writer leaves next to the main db file. */
const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/** Thrown for every operational failure (missing dir, tar failure, bad
 *  archive). The CLI entry file catches it and routes the message through
 *  `die()`; tests assert on `.message` without the process exiting. The
 *  `name` stays a plain string so `StateRestoreRefusedError` can narrow it. */
export class StateBackupError extends Error {
  override readonly name: string = "StateBackupError";
}

/** Thrown when `restore` (without --force/--merge) would overwrite an
 *  existing non-empty `.crewhaus`. Carries a preformatted message listing
 *  what is there and how to proceed. */
export class StateRestoreRefusedError extends StateBackupError {
  override readonly name = "StateRestoreRefusedError";
  constructor(
    readonly stateDir: string,
    entries: ReadonlyArray<{ name: string; kind: "dir" | "file"; files: number }>,
  ) {
    const listing = entries
      .map((e) => (e.kind === "dir" ? `${e.name}/ (${e.files} file(s))` : e.name))
      .join(", ");
    super(
      [
        `refusing to overwrite existing non-empty ${stateDir}`,
        `  contains: ${listing}`,
        "  rerun with --force to replace it (the current dir is moved aside to " +
          ".crewhaus.bak-<ts>, never deleted), or --merge feedback|all to fold " +
          "the archive into it",
      ].join("\n"),
    );
  }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export type SubdirStat = { files: number; bytes: number };

export type BackupManifest = {
  schemaVersion: 1;
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** Absolute path of the `.crewhaus` dir that was archived. */
  sourceDir: string;
  /** CLI version that produced the backup. */
  crewhausVersion: string;
  totals: SubdirStat;
  /** Per-top-level-subdir file counts + byte sizes; "." = state-dir root files. */
  subdirs: Record<string, SubdirStat>;
  /** false when any sqlite file could not be snapshotted consistently and was
   *  byte-copied raw instead (a live writer may have torn the copy). */
  sqliteConsistent: boolean;
  sqlite: {
    /** rel paths archived as a consistent read-only `serialize()` snapshot. */
    snapshotted: string[];
    /** rel paths byte-copied raw because the snapshot failed. */
    copiedRaw: string[];
    /** `-wal`/`-shm`/`-journal` sidecars omitted because their main db was
     *  snapshotted (the snapshot folds WAL content in). */
    foldedSidecars: string[];
  };
  /**
   * The archive was made to keep what conversations that used a person's profile saved, and there
   * were some, or it could not be told. Absent otherwise. A restore goes by it where the archive
   * has no record of which ones did.
   */
  keepsPeople?: true;
  /**
   * Beside `keepsPeople`: the harness has something at the place of a record a copy is filtered
   * by that is not in the archive, whatever the reason, or could not say itself which
   * conversations used a profile. A restore and a merge then note that it can't be told.
   */
  lacksRecords?: true;
};

/** One file as it lands in the archive (post-snapshot sizes). */
export type ArchivedFile = { relPath: string; bytes: number };

/** Pure manifest assembly from the archived file list + backup metadata. */
export function buildManifest(
  files: ReadonlyArray<ArchivedFile>,
  meta: {
    createdAt: string;
    sourceDir: string;
    crewhausVersion: string;
    sqliteConsistent: boolean;
    sqlite: BackupManifest["sqlite"];
    keepsPeople?: boolean;
    lacksRecords?: boolean;
  },
): BackupManifest {
  const subdirs: Record<string, SubdirStat> = {};
  let totalFiles = 0;
  let totalBytes = 0;
  for (const f of files) {
    const slash = f.relPath.indexOf("/");
    const top = slash === -1 ? "." : f.relPath.slice(0, slash);
    const stat = subdirs[top] ?? { files: 0, bytes: 0 };
    stat.files += 1;
    stat.bytes += f.bytes;
    subdirs[top] = stat;
    totalFiles += 1;
    totalBytes += f.bytes;
  }
  return {
    schemaVersion: 1,
    createdAt: meta.createdAt,
    sourceDir: meta.sourceDir,
    crewhausVersion: meta.crewhausVersion,
    totals: { files: totalFiles, bytes: totalBytes },
    subdirs,
    sqliteConsistent: meta.sqliteConsistent,
    sqlite: meta.sqlite,
    ...(meta.keepsPeople === true ? { keepsPeople: true } : {}),
    ...(meta.keepsPeople === true && meta.lacksRecords === true ? { lacksRecords: true } : {}),
  };
}

/** Narrow a parsed JSON value to a BackupManifest (tolerant structural check —
 *  a hand-made or future-versioned manifest should degrade to a warning, not
 *  a crash). */
export function isBackupManifest(value: unknown): value is BackupManifest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v["schemaVersion"] === 1 &&
    typeof v["createdAt"] === "string" &&
    typeof v["sourceDir"] === "string" &&
    typeof v["crewhausVersion"] === "string" &&
    typeof v["totals"] === "object" &&
    v["totals"] !== null &&
    typeof v["subdirs"] === "object" &&
    v["subdirs"] !== null
  );
}

// ---------------------------------------------------------------------------
// Pure helpers — names, exclude globs, sqlite detection, merge planning
// ---------------------------------------------------------------------------

/** Collapse a harness name / dir basename to a filename-safe label. */
export function sanitizeBackupLabel(label: string): string {
  const cleaned = label.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "state" : cleaned;
}

/** Default tarball name: `crewhaus-state-<label>-<ISO date>.tar.gz`. */
export function defaultBackupFileName(label: string, now: Date): string {
  return `crewhaus-state-${sanitizeBackupLabel(label)}-${now.toISOString().slice(0, 10)}.tar.gz`;
}

/** Split a comma-separated `--exclude` value into trimmed non-empty globs. */
export function parseExcludeGlobs(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((g) => g.trim())
    .filter((g) => g !== "");
}

/**
 * Whether a state-dir-relative path (always "/"-separated) matches any
 * exclude glob. A glob is matched against the full relative path; a bare
 * pattern (no "/") additionally matches any single path segment, mirroring
 * tar's basename `--exclude` ergonomics — so `sessions` drops the whole
 * subdir and `*.sqlite` drops sqlite files anywhere in the tree.
 */
export function isExcluded(relPath: string, globs: ReadonlyArray<string>): boolean {
  for (const g of globs) {
    const glob = new Bun.Glob(g);
    if (glob.match(relPath)) return true;
    if (!g.includes("/") && relPath.split("/").some((segment) => glob.match(segment))) {
      return true;
    }
  }
  return false;
}

/** Whether `bytes` starts with the 16-byte SQLite main-db magic header. */
export function isSqliteHeader(bytes: Uint8Array): boolean {
  if (bytes.length < SQLITE_MAGIC_BYTES.length) return false;
  for (let i = 0; i < SQLITE_MAGIC_BYTES.length; i++) {
    if (bytes[i] !== SQLITE_MAGIC_BYTES[i]) return false;
  }
  return true;
}

/** For a `-wal`/`-shm`/`-journal` sidecar path, the main db path it belongs
 *  to; undefined for everything else. */
export function sqliteSidecarBase(relPath: string): string | undefined {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    if (relPath.endsWith(suffix)) return relPath.slice(0, -suffix.length);
  }
  return undefined;
}

export type AdditiveMergePlan = {
  /** Archive files absent locally — safe to copy in. */
  copy: string[];
  /** Archive files that already exist locally — skipped, never overwritten. */
  skip: string[];
};

/** Plan a `--merge all` additive copy: only files that don't exist locally
 *  are copied; existing local files always win. Pure via the injected
 *  existence predicate. */
export function planAdditiveMerge(
  archiveFiles: ReadonlyArray<string>,
  existsLocally: (relPath: string) => boolean,
): AdditiveMergePlan {
  const copy: string[] = [];
  const skip: string[] = [];
  for (const f of archiveFiles) {
    (existsLocally(f) ? skip : copy).push(f);
  }
  return { copy, skip };
}

export type FeedbackMergePlan = {
  /** Folded records to append to the local feedback store. */
  toImport: FeedbackRecord[];
  /** Archived (session, turn) keys with no local record at all. */
  added: number;
  /** Keys where folding the archive in changed the local fold. */
  updated: number;
  /** Archived keys already fully represented locally — deduped away. */
  unchanged: number;
};

function feedbackKey(r: FeedbackRecord): string {
  return `${r.sessionId}#${r.turnNumber}`;
}

/** Key-order-insensitive record identity, so a re-folded record that carries
 *  exactly the local information counts as unchanged. */
function canonicalRecord(r: FeedbackRecord): string {
  const rec = r as unknown as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(rec).sort()) sorted[k] = rec[k];
  return JSON.stringify(sorted);
}

/**
 * Plan a `--merge feedback` fold using the exact dedupe semantics `crewhaus
 * distill` applies: `mergeFeedback` collapses records to one per
 * (sessionId, turnNumber), newest field wins, and a later comment-only
 * record never erases an earlier rating. Local and archived records are
 * each folded first, then each archived fold is folded AGAINST the local
 * fold for its key — imported only when the archive actually contributes
 * something (new key, or a fold that differs from the local one). Running
 * the same merge twice is therefore a no-op.
 */
export function planFeedbackMerge(
  local: ReadonlyArray<FeedbackRecord>,
  archived: ReadonlyArray<FeedbackRecord>,
): FeedbackMergePlan {
  const localByKey = new Map<string, FeedbackRecord>();
  for (const r of mergeFeedback(local)) localByKey.set(feedbackKey(r), r);

  const toImport: FeedbackRecord[] = [];
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const a of mergeFeedback(archived)) {
    const l = localByKey.get(feedbackKey(a));
    if (l === undefined) {
      toImport.push(a);
      added += 1;
      continue;
    }
    const folded = mergeFeedback([l, a])[0] as FeedbackRecord;
    if (canonicalRecord(folded) === canonicalRecord(l)) {
      unchanged += 1;
    } else {
      toImport.push(folded);
      updated += 1;
    }
  }
  return { toImport, added, updated, unchanged };
}

// ---------------------------------------------------------------------------
// Filesystem walking + tar
// ---------------------------------------------------------------------------

type WalkResult = {
  /** Regular files, "/"-separated paths relative to the walk root, sorted. */
  files: string[];
  /** Directories (including empty ones), same convention. */
  dirs: string[];
  /** Symlinks encountered (skipped by backup — see createStateBackup). */
  symlinks: string[];
  /** What is none of these, such as a pipe. */
  others: string[];
};

function walkFiles(root: string): WalkResult {
  const files: string[] = [];
  const dirs: string[] = [];
  const symlinks: string[] = [];
  const others: string[] = [];
  const visit = (rel: string): void => {
    const abs = rel === "" ? root : join(root, rel);
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        symlinks.push(childRel);
      } else if (entry.isDirectory()) {
        dirs.push(childRel);
        visit(childRel);
      } else if (entry.isFile()) {
        files.push(childRel);
      } else {
        others.push(childRel);
      }
    }
  };
  visit("");
  files.sort();
  dirs.sort();
  symlinks.sort();
  return { files, dirs, symlinks, others };
}

/** Run the system `tar` binary (argv array — no shell). Throws
 *  StateBackupError with tar's stderr on a non-zero exit. */
async function runTar(args: ReadonlyArray<string>): Promise<string> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["tar", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    const detail = (err as Error).message;
    throw new StateBackupError(
      `could not spawn the system \`tar\` binary (${detail}) — crewhaus state backup/restore needs tar on PATH`,
    );
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new StateBackupError(`tar ${args[0]} failed (exit ${exitCode}): ${stderr.trim()}`);
  }
  return stdout;
}

/** Read the first 16 bytes of a file and test the SQLite magic. */
function fileHasSqliteHeader(absPath: string): boolean {
  const buf = new Uint8Array(SQLITE_MAGIC_BYTES.length);
  let fd: number;
  try {
    fd = openSync(absPath, "r");
  } catch {
    return false;
  }
  try {
    const n = readSync(fd, buf, 0, buf.length, 0);
    return n === buf.length && isSqliteHeader(buf);
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// backup
// ---------------------------------------------------------------------------

export type BackupOptions = {
  /** The `.crewhaus` directory to archive. */
  stateDir: string;
  /** Absolute output tarball path. */
  outFile: string;
  excludeGlobs?: ReadonlyArray<string>;
  /**
   * Keeps a run token `DEFAULT_BACKUP_EXCLUDES` names, with a warning. Glob
   * semantics are `excludeGlobs`'; `excludeGlobs` still wins. It never keeps a
   * people record.
   */
  includeGlobs?: ReadonlyArray<string>;
  /**
   * Keeps the people records and the files of the conversations that used a
   * person's profile, with one warning naming the count. `record` is called
   * before the tarball exists and answers whether the copy was recorded in the
   * people vault (`false`: profiles are not set up here); a throw makes no
   * backup at all.
   */
  includePeople?: { readonly record: () => Promise<boolean> };
  /**
   * Which conversations of the live harness used a person's profile, asked before the first
   * file is staged and again after the last. Default: of the folders of session files in the
   * state directory (`touchedForCopy`).
   */
  touched?: () => CopyAnswer;
  /** Stamped into the manifest. */
  crewhausVersion: string;
  /** Test seam: clock. */
  now?: () => Date;
};

export type BackupResult = {
  manifest: BackupManifest;
  outFile: string;
  /** Files dropped by --exclude. */
  excluded: string[];
  /** Files `DEFAULT_BACKUP_EXCLUDES` names, or a touched conversation's, that were left out, sorted. */
  defaultExcluded: string[];
  /** How many of them are of the copies its rehearsals ran in, which nothing keeps. */
  rehearsalFiles: number;
  /** The people files among them: what `--include-people` would keep. */
  peopleLeftOut: string[];
  /** What such conversations saved among other things, which `--include-people` would keep too. */
  conversationsLeftOut: ConversationsLeftOut;
  /**
   * Places left out whole because such a conversation may have left something there: no filter
   * goes through them, and they are none that a copy keeps whole. Sorted.
   */
  placesLeftOut: string[];
  /** Non-fatal warnings (skipped symlinks, raw-copied sqlite files). */
  warnings: string[];
};

/** What was taken out of the stores of a copy. */
type LeftOutCounts = Awaited<ReturnType<typeof leaveOutConversations>>;

/** What a copy left out of what conversations that used a person's profile saved. */
export type ConversationsLeftOut = LeftOutCounts & Omit<LeftOutLines, "damaged">;

/** The two counts of one copy as one, with every part that could not be read in one list. */
function leftOutOf(
  stores: LeftOutCounts,
  { damaged, ...lines }: LeftOutLines,
  unread: readonly string[],
): ConversationsLeftOut {
  const unreadPlaces = [...new Set([...stores.unreadPlaces, ...damaged, ...unread])].sort();
  return { ...stores, ...lines, unread: unreadPlaces.length, unreadPlaces };
}

/**
 * Make the state a retire archived ready to keep: what conversations that used a person's
 * profile left goes, by the answer the live harness gave (`found`) before it moved. That copy
 * is the only one left, so where a part can't be read this throws, and the part stays.
 *
 * First consumer: `crewhaus retire`.
 */
export async function leaveOutOfArchive(
  archived: string,
  found: PeopleArtifacts,
): Promise<{ readonly left: ConversationsLeftOut; readonly removed: readonly string[] }> {
  const stores = await leaveOutConversations(archived, found, { unreadPart: "refuse" });
  const lines = leaveOutConversationLines(archived, found, { unreadPart: "refuse" });
  return { left: leftOutOf(stores, lines, []), removed: removePeopleArtifacts(archived, found) };
}

/** The parts of a {@link ConversationsLeftOut}, as a person reads them. */
const LEFT_OUT_WORDS: readonly (readonly [
  Exclude<keyof ConversationsLeftOut, "workItems" | "unread" | "unreadPlaces">,
  string,
])[] = [
  ["facts", "fact(s)"],
  ["forgetReasons", "reason(s) for forgetting a fact"],
  ["wikiVersions", "wiki version(s)"],
  ["workingMemory", "working-memory item(s)"],
  ["trash", "trash snapshot(s)"],
  ["evidenceQuotes", "quote(s) in work items"],
  ["approvals", "approval request(s)"],
  ["ratings", "rating line(s)"],
  ["reviews", "review entr(ies)"],
  ["rules", "standing rule(s)"],
  ["questions", "question(s) a run was started with"],
  ["drafts", "draft(s) of the spec that a run left"],
];

/** The most names one line lists, and the most of one name it shows. */
const NAMED_AT_MOST = 20;
const NAME_SHOWN = 200;

/** Names from a harness's folders for one line: no control character, and not without end. */
export function namesShown(names: readonly string[]): string {
  const shown = names.slice(0, NAMED_AT_MOST).map((name) => {
    const plain = name.replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    );
    return plain.length > NAME_SHOWN ? `${plain.slice(0, NAME_SHOWN)}…` : plain;
  });
  const more = names.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** Where a copy reads which conversations used a person's profile, and whose own records can't tell. */
export function peopleSourcesOf({ untold = [] }: Pick<CopyAnswer, "untold">): string {
  const sources = `${PEOPLE_ARTIFACT_DIRS[0]}/touched.jsonl, the session logs and their summaries`;
  return untold.length === 0
    ? sources
    : `${sources}: they don't say who started ${namesShown(untold)}, or not every run of theirs`;
}

/** The lines that say what a copy left out, none when it was nothing. */
export function conversationsLeftOutLines(left: ConversationsLeftOut): string[] {
  const parts = LEFT_OUT_WORDS.flatMap(([field, words]) =>
    left[field] > 0 ? [`${left[field]} ${words}`] : [],
  );
  return [
    ...(parts.length > 0
      ? [
          `left out what conversations that used a profile saved: ${parts.join(", ")} (--include-people keeps them)`,
        ]
      : []),
    ...(left.workItems.length > 0
      ? [
          `left out words that conversations that used a profile wrote in ${left.workItems.length} work item(s): ${namesShown(left.workItems)} (--include-people keeps them)`,
        ]
      : []),
    ...(left.unread > 0
      ? [
          `warning: left out what could not be read in ${left.unread} place(s), so they may hold more of it: ${namesShown(left.unreadPlaces)} (--include-people keeps them)`,
        ]
      : []),
  ];
}

const NONE_LEFT_OUT: ConversationsLeftOut = {
  facts: 0,
  forgetReasons: 0,
  wikiVersions: 0,
  workingMemory: 0,
  trash: 0,
  evidenceQuotes: 0,
  workItems: [],
  unread: 0,
  unreadPlaces: [],
  approvals: 0,
  ratings: 0,
  reviews: 0,
  rules: 0,
  questions: 0,
  drafts: 0,
};

type BackupSeams = {
  /** After the last file is staged, before what the copy leaves out is asked for again. */
  readonly afterStaging?: () => void | Promise<void>;
};
let backupSeams: BackupSeams = {};

/** Test seam: run code once a backup's files are staged. Pass `undefined` to restore. */
export function _setBackupSeamsForTest(next: BackupSeams | undefined): void {
  backupSeams = next ?? {};
}

type MergeSeams = {
  /** After it is worked out which files a merge brings in, before a lock is taken. */
  readonly planned?: () => void | Promise<void>;
  /** After the working-state files are in, before the rest. */
  readonly scopesMerged?: () => void | Promise<void>;
};
let mergeSeams: MergeSeams = {};

/** Test seam: run code while a merge is made. Pass `undefined` to restore. */
export function _setMergeSeamsForTest(next: MergeSeams | undefined): void {
  mergeSeams = next ?? {};
}

/** The files of a scope of working state that somebody wrote, and the record of who did. */
const SCOPE_FILE = /^(?:focus\.md|goals\.yaml|handoff\.md|writers\.jsonl|plans\/[^/]+)$/;

/** The scopes of working state that `files` are in, live ones and those of a trash snapshot. */
const stateScopesOf = (files: readonly string[]): string[] => [
  ...new Set(
    files.flatMap((rel) => {
      const at = stateScopeOf(rel);
      return at !== undefined && SCOPE_FILE.test(at.within) ? [at.scope] : [];
    }),
  ),
];

/**
 * Give each staged scope of working state, in a trash snapshot too, the record of who wrote it
 * that fits its files, for the filter to go by and take out again: also where the copy was
 * asked to leave that record out. The files were copied one by one, and a conversation may
 * have written one, or made it anew, meanwhile. `before` is what each record said before the
 * first file was staged. One that can't be read, a link among them, is staged as none anybody
 * can go by.
 */
function stageWriters(
  stateDir: string,
  staging: string,
  before: ReadonlyMap<string, string | undefined>,
): void {
  for (const scope of stateScopesOf(walkFiles(staging).files)) {
    const then = before.has(scope) ? before.get(scope) : "";
    const now = then === undefined ? undefined : writersTextIn(join(stateDir, scope));
    const text = writersForCopy(then ?? "", now);
    const file = join(staging, scope, WRITERS_FILE);
    if (text !== "") writeFileSync(file, text, { mode: 0o600 });
    else rmSync(file, { force: true });
  }
}

/** Remove a staged file, and each folder that holds nothing without it. */
function unstage(staging: string, rel: string): void {
  rmSync(join(staging, rel), { force: true });
  for (let dir = dirname(rel); dir !== "."; dir = dirname(dir)) {
    if (readdirSync(join(staging, dir)).length > 0) return;
    rmdirSync(join(staging, dir));
  }
}

/**
 * Archive `stateDir` to a gzipped tarball. Every regular file is staged as
 * an exact byte copy (sqlite files as a consistent read-only snapshot — see
 * the file header), a manifest is written at the archive root, and the
 * system `tar` packs the staging dir. Source files are never modified.
 * A file `DEFAULT_BACKUP_EXCLUDES` names is left out unless `includeGlobs`
 * keeps it, and the tarball is mode 0600 from the moment it exists. What
 * conversations that used a person's profile left is taken out of the staged
 * files unless `includePeople` keeps it; which ones did is asked again once
 * the last file is staged, since one may use its first note meanwhile.
 */
export async function createStateBackup(opts: BackupOptions): Promise<BackupResult> {
  const sourceDir = resolve(opts.stateDir);
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new StateBackupError(`no state directory at ${sourceDir} — nothing to back up`);
  }
  // A harness may keep its state folder somewhere else and link to it.
  const stateDir = realpathSync(sourceDir);
  const globs = opts.excludeGlobs ?? [];
  const warnings: string[] = [];
  const live = walkFiles(stateDir);
  // What a rehearsal works in is no part of the state, so nothing asks to keep it.
  const isWorkedIn = (rel: string): boolean => `${rel}/`.startsWith(`${REHEARSAL_COPIES_DIR}/`);
  const [files, dirs, symlinks, others] = [live.files, live.dirs, live.symlinks, live.others].map(
    (names) => names.filter((rel) => !isWorkedIn(rel)),
  ) as [string[], string[], string[], string[]];
  for (const s of symlinks) {
    warnings.push(`skipped symlink ${s} (backups archive regular files only)`);
  }

  const writersBefore = new Map(
    stateScopesOf(files).map((scope) => [scope, writersTextIn(join(stateDir, scope))]),
  );
  const includeGlobs = opts.includeGlobs ?? [];
  const excluded: string[] = [];
  const rehearsalFiles = live.files.filter(isWorkedIn);
  const defaultExcluded: string[] = [...rehearsalFiles];
  const peopleLeftOut: string[] = [];
  const peopleKept: string[] = [];
  const kept: string[] = [];
  const asked = opts.touched ?? (() => touchedForCopy(stateDir));
  const found = peopleArtifactsIn(stateDir, asked());
  const linked = new Set(symlinks);
  const placesLeftOut = new Set(
    opts.includePeople === undefined ? found.unplaced.filter((rel) => !linked.has(rel)) : [],
  );
  const people = new Set(found.files);
  for (const f of files) {
    if (people.has(f) || PEOPLE_ARTIFACT_DIRS.some((dir) => f.startsWith(`${dir}/`))) {
      if (opts.includePeople === undefined) {
        peopleLeftOut.push(f);
        defaultExcluded.push(f);
        continue;
      }
      if (!isExcluded(f, globs)) peopleKept.push(f);
    } else if (RUN_TOKEN_FILES.includes(f)) {
      if (!isExcluded(f, includeGlobs)) {
        defaultExcluded.push(f);
        continue;
      }
      if (!isExcluded(f, globs)) {
        warnings.push(
          `kept ${f} (--include): a bearer secret a backup leaves out by default; keep the archive private`,
        );
      }
    }
    (isExcluded(f, globs) ? excluded : kept).push(f);
  }
  // A copy kept with its people records is recorded before it exists: no row, no archive.
  if (opts.includePeople !== undefined && peopleKept.length > 0) {
    let recorded: boolean;
    try {
      recorded = await opts.includePeople.record();
    } catch (err) {
      throw new StateBackupError(
        `no backup was made: a backup kept with people records could not be recorded (${(err as Error).message})`,
      );
    }
    warnings.push(
      recorded
        ? `kept ${peopleKept.length} people file(s) (--include-people): erasing that person names this backup; keep the archive private`
        : `kept ${peopleKept.length} people file(s) (--include-people): profiles aren't set up here, so no erasure can list this copy; keep the archive private`,
    );
  }
  // An empty directory a people record lived in is not made either.
  const peopleDirOf = (d: string): boolean =>
    opts.includePeople === undefined &&
    (PEOPLE_ARTIFACT_DIRS.some((dir) => d === dir || d.startsWith(`${dir}/`)) ||
      (peopleLeftOut.some((f) => f.startsWith(`${d}/`)) &&
        !kept.some((f) => f.startsWith(`${d}/`))));

  const outFile = resolve(opts.outFile);
  mkdirSync(dirname(outFile), { recursive: true });

  const staging = mkdtempSync(join(tmpdir(), "crewhaus-state-backup-"));
  try {
    // Preserve the directory shape (including empty dirs) so a restore
    // reproduces the layout, not just the files.
    for (const d of dirs) {
      if (!isExcluded(d, globs) && !peopleDirOf(d))
        mkdirSync(join(staging, d), { recursive: true });
    }

    // SQLITE SAFETY — snapshot every magic-headed file via a read-only
    // serialize; fall back to a raw byte copy (recorded in the manifest)
    // when the snapshot fails.
    const snapshotted: string[] = [];
    const copiedRaw: string[] = [];
    const foldedSidecars = new Set<string>();
    let sqliteConsistent = true;
    const keptSet = new Set(kept);
    for (const rel of kept) {
      if (!fileHasSqliteHeader(join(stateDir, rel))) continue;
      try {
        const db = new Database(join(stateDir, rel), { readonly: true });
        let snapshot: Uint8Array;
        try {
          snapshot = db.serialize();
        } finally {
          db.close();
        }
        mkdirSync(dirname(join(staging, rel)), { recursive: true });
        writeFileSync(join(staging, rel), snapshot);
        // Adversarial-review F4: `serialize()` preserves the source's
        // journal mode, so a WAL-mode source yields a WAL-mode snapshot —
        // which a READ-ONLY consumer cannot open (SQLite needs to create
        // `-wal`/`-shm` on the first open of a WAL db, and we archive no
        // sidecars). Flip the STAGED copy to a rollback journal before it
        // is packed; the live source db is untouched. A failure here falls
        // through to the raw-copy path below like any other snapshot error.
        const staged = new Database(join(staging, rel));
        try {
          staged.run("PRAGMA journal_mode=DELETE");
        } finally {
          staged.close();
        }
        // The mode flip itself can leave a stray `-shm` beside the staged
        // file (observed on bun 1.3 / macOS even after close) — scrub any
        // sidecars so they don't get packed.
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          rmSync(join(staging, `${rel}${suffix}`), { force: true });
        }
        snapshotted.push(rel);
        // The snapshot folds WAL frames in; archiving the sidecars alongside
        // it would restore a db whose WAL disagrees with its main file.
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          const sidecar = `${rel}${suffix}`;
          if (keptSet.has(sidecar)) foldedSidecars.add(sidecar);
        }
      } catch (err) {
        sqliteConsistent = false;
        copiedRaw.push(rel);
        const detail = (err as Error).message;
        warnings.push(
          `could not snapshot sqlite file ${rel} (${detail}) — copied raw bytes instead; the copy may be inconsistent if a writer was active (manifest records sqliteConsistent: false)`,
        );
      }
    }

    const snapshottedSet = new Set(snapshotted);
    const archived: ArchivedFile[] = [];
    for (const rel of kept) {
      if (foldedSidecars.has(rel)) continue;
      const dst = join(staging, rel);
      if (!snapshottedSet.has(rel)) {
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(join(stateDir, rel), dst);
      }
    }
    await backupSeams.afterStaging?.();
    // Last, where there was one as the backup began, so that it has each conversation that first
    // used a profile while the rest was copied. One made since is not in the archive, which says
    // then that it lacks a record (`lacksRecords`).
    if (opts.includePeople !== undefined && keptSet.has(TOUCHED_FILE)) {
      copyFileSync(join(stateDir, TOUCHED_FILE), join(staging, TOUCHED_FILE));
    }
    let conversationsLeftOut: ConversationsLeftOut = NONE_LEFT_OUT;
    if (opts.includePeople === undefined) {
      // What either answer names goes, by what was staged: a file may have left the harness since.
      const again = asked();
      const both = {
        sessions: new Set([...found.sessions, ...again.sessions]),
        undetermined: found.undetermined || again.undetermined,
        runs: [...new Set([...found.runs, ...again.runs])],
        startedBy: [...new Set([...found.startedBy, ...again.startedBy])],
        untold: [...new Set([...(found.untold ?? []), ...(again.untold ?? [])])],
      };
      // No link is staged, so what one leads to is asked of the state it is in.
      const inStaging = walkFiles(staging).files;
      for (const rel of peopleArtifactsIn(stateDir, both).unplaced) {
        const left = inStaging.filter((file) => file === rel || file.startsWith(`${rel}/`));
        if (left.length > 0) placesLeftOut.add(rel);
        for (const file of left) {
          unstage(staging, file);
          peopleLeftOut.push(file);
          defaultExcluded.push(file);
        }
      }
      const staged = peopleArtifactsIn(staging, both);
      for (const rel of staged.files) {
        unstage(staging, rel);
        peopleLeftOut.push(rel);
        defaultExcluded.push(rel);
      }
      // Nor does it need a lock, or what a system left in a folder: nothing to tell of.
      for (const rel of staged.leftBehind) unstage(staging, rel);
      for (const rel of staged.unplaced) placesLeftOut.add(rel);
      if (staged.undetermined) {
        warnings.push(
          `left out what names a conversation: which ones used a person's profile could not be read whole (${peopleSourcesOf(staged)}); --include-people keeps it`,
        );
      }
      if (placesLeftOut.size > 0) {
        warnings.push(
          `left out ${placesLeftOut.size} place(s) that may hold what conversations that used a person's profile said: ${namesShown([...placesLeftOut].sort())} (--include-people keeps them)`,
        );
      }
      try {
        if (staged.undetermined || staged.sessions.size > 0) {
          stageWriters(stateDir, staging, writersBefore);
        }
        conversationsLeftOut = leftOutOf(
          await leaveOutConversations(staging, staged),
          leaveOutConversationLines(staging, staged, { live: stateDir }),
          [...found.unread, ...staged.unread],
        );
      } catch (err) {
        throw new StateBackupError(
          `no backup was made: what conversations that used a person's profile saved could not be left out of it (${(err as Error).message})`,
        );
      }
    }
    for (const rel of walkFiles(staging).files) {
      archived.push({ relPath: rel, bytes: statSync(join(staging, rel)).size });
    }
    peopleLeftOut.sort();
    defaultExcluded.sort();

    // Asked again: one may have used its first note since.
    const answers = opts.includePeople === undefined ? [] : [found, asked()];
    const packed = new Set(archived.map(({ relPath }) => relPath));
    const manifest = buildManifest(archived, {
      createdAt: (opts.now?.() ?? new Date()).toISOString(),
      sourceDir,
      crewhausVersion: opts.crewhausVersion,
      sqliteConsistent,
      sqlite: {
        snapshotted,
        copiedRaw,
        foldedSidecars: [...foldedSidecars].sort(),
      },
      keepsPeople: answers.some((each) => each.undetermined || each.sessions.size > 0),
      lacksRecords:
        answers.length > 0 &&
        (knowsLess(touchedForCopy(staging), answers) ||
          files.some((rel) => !packed.has(rel) && isFilterRecord(rel)) ||
          [...symlinks, ...others].some(mayHoldRecords)),
    });
    writeFileSync(join(staging, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);

    await packOwnerOnly(outFile, staging);
    return {
      manifest,
      outFile,
      excluded,
      defaultExcluded,
      rehearsalFiles: rehearsalFiles.length,
      peopleLeftOut,
      conversationsLeftOut,
      placesLeftOut: [...placesLeftOut].sort(),
      warnings,
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Pack `staging` into `outFile` with mode 0600 from the first byte: tar
 * writes into a sibling file created 0600, which is then renamed over
 * `outFile` (replacing any file there, whatever its mode). The sibling sits
 * in `outFile`'s own directory, so the rename never crosses a filesystem.
 */
async function packOwnerOnly(outFile: string, staging: string): Promise<void> {
  const tmp = `${outFile}.partial-${randomBytes(4).toString("hex")}`;
  try {
    closeSync(openSync(tmp, "wx", 0o600));
    await runTar(["-czf", tmp, "-C", staging, "."]);
    // In case a tar replaces the file rather than writing into it.
    chmodSync(tmp, 0o600);
    renameSync(tmp, outFile);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// restore
// ---------------------------------------------------------------------------

export type StateDirEntry = { name: string; kind: "dir" | "file"; files: number };

export type StateDirInspection =
  | { state: "absent" }
  | { state: "empty" }
  | { state: "occupied"; entries: StateDirEntry[] };

/** What (if anything) currently occupies the target `.crewhaus` dir. */
export function inspectStateDir(stateDir: string): StateDirInspection {
  if (!existsSync(stateDir)) return { state: "absent" };
  const top = readdirSync(stateDir, { withFileTypes: true });
  if (top.length === 0) return { state: "empty" };
  const entries: StateDirEntry[] = top
    .map((e): StateDirEntry => {
      if (!e.isDirectory()) return { name: e.name, kind: "file", files: 1 };
      return { name: e.name, kind: "dir", files: walkFiles(join(stateDir, e.name)).files.length };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { state: "occupied", entries };
}

function assertArchiveExists(archiveFile: string): void {
  if (!existsSync(archiveFile)) {
    throw new StateBackupError(`archive not found at ${archiveFile}`);
  }
}

/** Extract `archiveFile` into the `.crewhaus` of a fresh temp dir under `parentDir` and return
 *  that `.crewhaus` (caller cleans up with {@link removeTemp}). */
async function extractToTemp(archiveFile: string, parentDir: string): Promise<string> {
  mkdirSync(parentDir, { recursive: true });
  const temp = join(mkdtempSync(join(parentDir, ".crewhaus.extract-")), ".crewhaus");
  try {
    mkdirSync(temp, { mode: 0o700 });
    await runTar(["-xzf", archiveFile, "-C", temp]);
  } catch (err) {
    removeTemp(temp);
    throw err;
  }
  return temp;
}

const removeTemp = (temp: string): void => rmSync(dirname(temp), { recursive: true, force: true });

function readExtractedManifest(
  extractedDir: string,
  warnings: string[],
): BackupManifest | undefined {
  const p = join(extractedDir, MANIFEST_FILENAME);
  if (!existsSync(p)) {
    warnings.push(
      `archive carries no ${MANIFEST_FILENAME} — not created by \`crewhaus state backup\`?`,
    );
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(p, "utf-8"));
    if (isBackupManifest(parsed)) return parsed;
    warnings.push(`archive's ${MANIFEST_FILENAME} has an unrecognized shape — ignored`);
  } catch {
    warnings.push(`archive's ${MANIFEST_FILENAME} is not valid JSON — ignored`);
  }
  return undefined;
}

/** Collision-safe `.crewhaus.bak-<ts>` sibling path. */
function bakPath(stateDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let candidate = `${stateDir}.bak-${stamp}`;
  let n = 2;
  while (existsSync(candidate)) {
    candidate = `${stateDir}.bak-${stamp}-${n}`;
    n += 1;
  }
  return candidate;
}

export type RestoreOptions = {
  archiveFile: string;
  /** Directory that receives the `.crewhaus` dir (default: cwd — resolved by
   *  the caller). */
  intoDir: string;
  /** Full replace: move an existing non-empty `.crewhaus` aside to
   *  `.crewhaus.bak-<ts>` (never deleted) before restoring. */
  force: boolean;
};

export type RestoreResult = {
  stateDir: string;
  /** Where the pre-existing state dir went (only set when one was moved). */
  movedAsideTo?: string;
  manifest?: BackupManifest;
  filesRestored: number;
  warnings: string[];
};

/**
 * Full restore of a backup into `<intoDir>/.crewhaus`. Refuses (throws
 * `StateRestoreRefusedError`) when the target is non-empty and `force` is
 * not set. Extraction happens in a sibling temp dir which is renamed into
 * place, so a half-extracted archive can never corrupt existing state, and
 * restored file bytes are exactly the archived bytes (tar preserves them;
 * nothing is rewritten). Where the archive keeps what conversations that used
 * a person's profile saved, and not every record a copy is filtered by, three
 * things are added: the line in `touched.jsonl` that it can't be told which
 * ones did, where the archive's own file doesn't say so already; a row there for
 * each conversation or run of the archive that used a profile, or may have, and
 * that no row names; and the mark in the session folder, where it isn't there.
 * `filesRestored` counts none of them.
 */
export async function restoreStateArchive(opts: RestoreOptions): Promise<RestoreResult> {
  const archiveFile = resolve(opts.archiveFile);
  assertArchiveExists(archiveFile);
  const stateDir = join(resolve(opts.intoDir), ".crewhaus");
  const inspection = inspectStateDir(stateDir);
  if (inspection.state === "occupied" && !opts.force) {
    throw new StateRestoreRefusedError(stateDir, inspection.entries);
  }

  const warnings: string[] = [];
  // Sibling temp dir (same filesystem as the target) so the final move is a
  // plain rename.
  const temp = await extractToTemp(archiveFile, dirname(stateDir));
  try {
    const manifest = readExtractedManifest(temp, warnings);
    // The manifest describes the backup; it is not state. Drop our extracted
    // copy so the restored `.crewhaus` contains exactly the archived state
    // (provenance stays inside the tarball).
    rmSync(join(temp, MANIFEST_FILENAME), { force: true });
    const archived = walkFiles(temp).files;
    const isMissing = lacksTouched(manifest, archived);
    const isUntold = mayHaveLostRecords(touchedForCopy(temp));
    // Also where the files themselves leave it untold today: they may not for as long.
    if (isMissing) await noteTouched(dirname(temp), temp, { isMissing, undone: "restored" });
    if (isMissing || isUntold) warnings.push(UNTOLD_WARNING);

    let movedAsideTo: string | undefined;
    if (inspection.state === "empty") {
      rmdirSync(stateDir); // empty — nothing to preserve
    } else if (inspection.state === "occupied") {
      movedAsideTo = bakPath(stateDir);
      renameSync(stateDir, movedAsideTo);
    }
    renameSync(temp, stateDir);

    return {
      stateDir,
      ...(movedAsideTo !== undefined ? { movedAsideTo } : {}),
      ...(manifest !== undefined ? { manifest } : {}),
      filesRestored: archived.length,
      warnings,
    };
  } finally {
    // An empty folder after the successful rename; all of it on any earlier failure.
    removeTemp(temp);
  }
}

// ---------------------------------------------------------------------------
// --merge feedback | --merge all
// ---------------------------------------------------------------------------

/** Parse a JSONL blob into objects, skipping blank/malformed lines (mirrors
 *  the entry file's tolerant reader — one corrupt line must not abort a
 *  merge). */
function parseJsonlObjects(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // tolerated
    }
  }
  return out;
}

/**
 * Every FeedbackRecord a state dir carries, read exactly the way `crewhaus
 * distill` reads them: `user_feedback` event-log lines in
 * `sessions/*.jsonl` PLUS bare records in `feedback/*.jsonl` (the web-UI
 * host sink). `extractFeedbackRecords` accepts both encodings and validates
 * each record.
 */
function collectFeedbackRecords(stateDir: string): FeedbackRecord[] {
  const objects: unknown[] = [];
  for (const sub of ["sessions", "feedback"]) {
    const dir = join(stateDir, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      objects.push(...parseJsonlObjects(readFileSync(join(dir, f), "utf-8")));
    }
  }
  return extractFeedbackRecords(objects);
}

export type MergeFeedbackOptions = {
  archiveFile: string;
  intoDir: string;
  /** Test seam: clock (names the imported jsonl file). */
  now?: () => Date;
};

export type MergeFeedbackResult = FeedbackMergePlan & {
  /** Distinct feedback records found in the archive (pre-fold). */
  archivedRecords: number;
  /** The `feedback/*.jsonl` file the imports were appended to (unset when
   *  the archive contributed nothing new). */
  wroteFile?: string;
  /** What to tell beside it: that it can't be told from now on who used a profile. */
  warnings: string[];
};

/**
 * `--merge feedback`: fold ONLY the archive's feedback records into the
 * local store. Imported folds land as bare records in a new
 * `feedback/restored-<ts>.jsonl` — the exact sink `crewhaus distill`
 * already reads — so local session transcripts are never rewritten and the
 * next distill sees local + imported records merged by `mergeFeedback`. Which conversations of
 * the archive used a person's profile is noted here first.
 */
export async function mergeFeedbackFromArchive(
  opts: MergeFeedbackOptions,
): Promise<MergeFeedbackResult> {
  const archiveFile = resolve(opts.archiveFile);
  assertArchiveExists(archiveFile);
  const stateDir = join(resolve(opts.intoDir), ".crewhaus");

  const temp = await extractToTemp(archiveFile, tmpdir());
  try {
    const archived = collectFeedbackRecords(temp);
    if (archived.length === 0) {
      throw new StateBackupError(
        "archive carries no feedback records — nothing to merge " +
          "(looked at sessions/*.jsonl user_feedback events and feedback/*.jsonl)",
      );
    }
    const plan = planFeedbackMerge(collectFeedbackRecords(stateDir), archived);

    let wroteFile: string | undefined;
    const warnings: string[] = [];
    if (plan.toImport.length > 0) {
      const isMissing = lacksTouched(readExtractedManifest(temp, []), walkFiles(temp).files);
      await noteTouched(resolve(opts.intoDir), temp, { isMissing });
      // One conversation that can't be placed is noted by its id, and the others can still be told.
      const isUntold =
        stateHoldsPeople(temp) &&
        touchedInHarness(temp, [join(temp, "sessions")], "state").undetermined;
      if (isMissing || isUntold) warnings.push(UNTOLD_WARNING);
      const feedbackDir = join(stateDir, "feedback");
      mkdirSync(feedbackDir, { recursive: true });
      const stamp = (opts.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
      wroteFile = join(feedbackDir, `restored-${stamp}.jsonl`);
      let n = 2;
      while (existsSync(wroteFile)) {
        wroteFile = join(feedbackDir, `restored-${stamp}-${n}.jsonl`);
        n += 1;
      }
      writeFileSync(wroteFile, `${plan.toImport.map((r) => JSON.stringify(r)).join("\n")}\n`, {
        mode: 0o600,
      });
    }
    return {
      ...plan,
      archivedRecords: archived.length,
      warnings,
      ...(wroteFile !== undefined ? { wroteFile } : {}),
    };
  } finally {
    removeTemp(temp);
  }
}

export type MergeAllOptions = { archiveFile: string; intoDir: string };

export type MergeAllResult = {
  stateDir: string;
  /** Archive files copied in (absent locally). */
  copied: string[];
  /** Archive files skipped (already exist locally — local always wins). */
  skipped: string[];
  /**
   * Of the standing rules and the settings that carry them out, those that stayed out although
   * nothing is at their place: neither comes in without the other, but for settings that allow
   * nothing for good.
   */
  heldBack: string[];
  /** What to tell beside it: that it can't be told from now on who used a profile. */
  warnings: string[];
};

/** Who used a person's profile: what an archive says of that is added to what is here. */
const TOUCHED_FILE = `${PEOPLE_ARTIFACT_DIRS[0]}/touched.jsonl`;
const RULES_FILE = "run/control/standing-rules.jsonl";
const SETTINGS_FILE = "settings.json";
/** What only makes sense together, the record first: an entry in the settings names no rule. */
const RULES_TOGETHER: readonly string[] = [RULES_FILE, SETTINGS_FILE, `${SETTINGS_FILE}.bak`];

/**
 * Whether the files of a copy, asked by themselves as a restore will ask them, say less of who
 * used a profile than the harness did: a conversation or a run of one is missing, or either
 * can't tell.
 */
function knowsLess(copy: CopyAnswer, harness: readonly CopyAnswer[]): boolean {
  const runs = new Set(copy.runs);
  const starters = new Set([...copy.runs, ...copy.startedBy]);
  return (
    [copy, ...harness].some(mayHaveLostRecords) ||
    harness.some(
      (each) =>
        [...each.sessions].some((id) => !copy.sessions.has(id)) ||
        each.runs.some((run) => !runs.has(run)) ||
        each.startedBy.some((run) => !starters.has(run)),
    )
  );
}

/**
 * Whether `rel` is a record that a copy is filtered by beside who used a profile
 * ({@link knowsLess}): the standing rules, the decisions, the claims, the approval requests, or
 * who wrote a scope's working state.
 */
export function isFilterRecord(rel: string): boolean {
  const name = basename(rel);
  if (isLeftBehind(name)) return false;
  return (
    /^run\/control\/(?:standing-rules\.jsonl$|(?:decisions|claims)\/)/.test(rel) ||
    isWritersRecord(rel) ||
    name === "approvals.jsonl"
  );
}

/** The folders that hold such records, and each folder above one, in the state or a customer's. */
const RECORD_FOLDER =
  /^(?:run(?:\/control(?:\/(?:decisions|claims)(?:\/.+)?)?)?|sessions|trash(?:\/[^/]+)?|(?:trash\/[^/]+\/)?state(?:\/[^/]+(?:\/sessions(?:\/[^/]+)?)?)?)$/;

/**
 * Whether `rel`, which is neither a regular file nor a folder of the state directory's own, is at
 * the place of such a record, or of a folder that holds some. By its path alone: where a link
 * leads is not looked at.
 */
export function mayHoldRecords(rel: string): boolean {
  if (rel === "tenants" || isFilterRecord(rel)) return true;
  const own = rel.replace(/^tenants\/[^/]+\/?/, "");
  return own === "" || RECORD_FOLDER.test(own);
}

/**
 * Whether an archive of `files` was made with what conversations that used a person's profile
 * saved, and without the record of which ones did or another one a copy is filtered by.
 */
const lacksTouched = (manifest: BackupManifest | undefined, files: readonly string[]): boolean =>
  manifest?.keepsPeople === true &&
  (manifest.lacksRecords === true || !files.includes(TOUCHED_FILE));

/** Said of an archive after which it can't be told here who used a profile, however it came in. */
const UNTOLD_WARNING =
  "this archive can't say for certain which conversations used a person's profile: from now on a default backup here leaves out what names any conversation, and `crewhaus retire` refuses (--include-people keeps it)";

/**
 * Note here which conversations of an archive used a person's profile, before anything of it is
 * brought in, or that it can't be told where the archive lacks a record of it (`isMissing`).
 * Of an archive that holds no people records and lacks none there is nothing to note, and nothing
 * is made here. Throws when that can't be written.
 */
async function noteTouched(
  intoDir: string,
  extracted: string,
  { isMissing, undone = "merged" }: { readonly isMissing: boolean; readonly undone?: string },
): Promise<void> {
  if (!isMissing && !stateHoldsPeople(extracted)) return;
  mkdirSync(intoDir, { recursive: true });
  if (await appendTouchedFrom(intoDir, extracted, { isMissing })) return;
  throw new StateBackupError(
    `nothing was ${undone}: which conversations of the archive used a person's profile could not be noted in .crewhaus/${TOUCHED_FILE}`,
  );
}

/** Copy a file of the archive in; `false` when something is at its place, which stays. */
function bringIn(extracted: string, stateDir: string, rel: string): boolean {
  const dst = join(stateDir, rel);
  mkdirSync(dirname(dst), { recursive: true });
  try {
    copyFileSync(join(extracted, rel), dst, constants.COPYFILE_EXCL);
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === "EEXIST") return false;
    throw err;
  }
}

/**
 * Whether `rel`, a settings file of an archive, allows calls for good, or can't be read. The
 * record of the standing rules says which of them are rules, and when one ends.
 */
function allowsForGood(extracted: string, rel: string): boolean {
  try {
    const { permissions } = JSON.parse(readFileSync(join(extracted, rel), "utf8")) as {
      permissions?: { rules?: readonly ({ type?: unknown } | null)[] };
    };
    return permissions?.rules?.some((rule) => rule?.type === "alwaysAllow") === true;
  } catch {
    return true;
  }
}

/** The lines that say what a merge held back (`heldBack`), and what to do about each. */
export function heldBackLines(heldBack: readonly string[], archiveFile: string): string[] {
  return heldBack.map((rel) =>
    rel === RULES_FILE
      ? `left out ${rel}: it comes in only together with the archive's ${SETTINGS_FILE}, where neither is here yet. To have one of its rules here, allow that call again.`
      : `left out ${rel}: what it allows for good comes in only together with the record of the standing rules, where neither is here yet. To take entries over by hand, print it with \`tar -xzOf ${shellQuote(archiveFile)} ./${rel}\` and copy them into .crewhaus/${SETTINGS_FILE}.`,
  );
}

/**
 * `--merge all`: per-subdir additive copy. Only archive files that do NOT
 * exist locally are written; an existing local file is never overwritten
 * (the skips are reported). The archive manifest is metadata, not state,
 * and is never copied. Before the first file, who wrote the working-state files that are
 * copied in is added to their scope's record, and then which conversations of the archive used
 * a person's profile to what is known here: neither record is in a list, and when one can't be
 * written nothing is merged. (That order, since a row of a writer whose file never came does no
 * harm, and a harness that used no profile should not read as one that did.) Those files are
 * copied under their scope's lock, and the rest after it. The standing rules come in only with
 * the `settings.json` that carries them out, and settings that allow calls for good only with
 * the record of the rules: what has to stay out is in `heldBack`.
 */
export async function mergeAllFromArchive(opts: MergeAllOptions): Promise<MergeAllResult> {
  const archiveFile = resolve(opts.archiveFile);
  assertArchiveExists(archiveFile);
  const intoDir = resolve(opts.intoDir);
  const stateDir = join(intoDir, ".crewhaus");

  const temp = await extractToTemp(archiveFile, tmpdir());
  try {
    const isRecord = (rel: string): boolean =>
      rel === MANIFEST_FILENAME || rel === TOUCHED_FILE || isWritersRecord(rel);
    const isHere = (rel: string): boolean => existsSync(join(stateDir, rel));
    const archived = walkFiles(temp).files;
    const isMissing = lacksTouched(readExtractedManifest(temp, []), archived);
    const isLost = isMissing || mayHaveLostRecords(touchedForCopy(temp));
    const first = planAdditiveMerge(
      archived.filter((rel) => !isRecord(rel)),
      isHere,
    );
    await mergeSeams.planned?.();
    const inScope = (rel: string): boolean => stateScopeOf(rel)?.isTrash === false;
    const inScopes = await withScopeLocks(stateDir, first.copy, async () => {
      // Again, now that no other writer makes one of them.
      const { copy } = planAdditiveMerge(first.copy, isHere);
      const refused = noteBroughtIn(stateDir, temp, copy, { isLost });
      if (refused !== undefined) {
        throw new StateBackupError(
          `nothing was merged: who wrote the files could not be noted in ${refused.record} (${refused.reason})`,
        );
      }
      await noteTouched(intoDir, temp, { isMissing });
      return copy.filter(inScope).filter((rel) => bringIn(temp, stateDir, rel));
    });
    await mergeSeams.scopesMerged?.();
    const rest = first.copy.filter((rel) => !inScope(rel));
    const together = RULES_TOGETHER.filter((rel) => rest.includes(rel));
    const others = rest.filter((rel) => !together.includes(rel));
    const copied = [...inScopes, ...others.filter((rel) => bringIn(temp, stateDir, rel))];
    let isApart = isHere(RULES_FILE) || isHere(SETTINGS_FILE);
    // By the one list of what comes in: a record behind a link is none, and one without the
    // settings that carry it out would name rules that allow nothing.
    const hasRules = together.includes(RULES_FILE) && together.includes(SETTINGS_FILE);
    for (const rel of together) {
      if (!hasRules && (rel === RULES_FILE || allowsForGood(temp, rel))) continue;
      if (!isApart && bringIn(temp, stateDir, rel)) copied.push(rel);
      else isApart = true;
    }
    const done = new Set(copied);
    const left = first.copy.filter((rel) => !done.has(rel));
    const heldBack = left.filter((rel) => together.includes(rel) && !isHere(rel));
    // The mark that there are people records was made here with the record itself.
    const late = left.filter((rel) => !heldBack.includes(rel) && basename(rel) !== PEOPLE_MARKER);
    return {
      stateDir,
      copied: copied.sort(),
      skipped: [...first.skip, ...late].sort(),
      heldBack,
      warnings: isLost ? [UNTOLD_WARNING] : [],
    };
  } catch (err) {
    if (err instanceof ContinuityLockError) {
      throw new StateBackupError(`nothing was merged: ${err.message}`);
    }
    throw err;
  } finally {
    removeTemp(temp);
  }
}
