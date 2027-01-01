/**
 * Read the accumulated rating corpus off disk.
 *
 * Two sinks, exactly the pair `crewhaus distill` reads:
 *   - `<sessionsDir>/<id>.jsonl` — the durable transcripts, which carry
 *     BOTH the conversation turns and any in-transcript `user_feedback`
 *     events (the exit-rating prompt, `crewhaus rate`, channel reactions).
 *   - `.crewhaus/feedback/*.jsonl` — the bare-record sink the web-UI host and
 *     the managed gateway write (no event-log handle there).
 *
 * WHERE the transcripts live is NOT a constant: the runtime resolves it
 * through `resolveSessionRootDir` (tenant scope → `CREWHAUS_SESSION_DIR` →
 * `<cwd>/.crewhaus/sessions`), and the janitor's own session sweep mirrors
 * that chain. This collector therefore takes the SAME inputs — an explicit
 * dirs list, a managed daemon's `tenantsRootDir` (enumerated per call, like
 * the janitor and the dream step), or the env-then-default fallback — so a
 * daemon can never read a different sessions root than the one its turns
 * were written to. Reading the wrong root is not a benign miss: it makes
 * every rating look unmatchable, and the caller's watermark would then burn
 * them (see `janitor-step.ts`'s zero-transcript guard).
 *
 * Everything is best-effort: a vanished, truncated or hand-edited file
 * contributes what it can and never throws, because the only callers are an
 * unattended teardown and a daemon janitor tick. Every file is one of the
 * harness's own ({@link readOwnFile}); one that is not, or cannot be read, is
 * counted in `filesLeftOut`.
 */
import { closeSync, existsSync, readSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ownFilesLeaveOut, peopleHeldInHarness, touchedInHarness } from "@crewhaus/control-records";
import { openForReadFd, resolveContained } from "@crewhaus/tool-safety/fs";
import { LOG_MAX_BYTES } from "@crewhaus/tool-safety/regular-file";
import {
  type FeedbackRecord,
  type LoggedEvent,
  type SessionTurn,
  deriveTurns,
  extractFeedbackRecords,
} from "./feedback";

/** Session-id grammar (`@crewhaus/session-store`'s `generateId`). */
const SESSION_ID_REGEX = /^sess_[0-9a-f]{16}$/;

export const SESSIONS_SUBDIR = join(".crewhaus", "sessions");
export const FEEDBACK_SUBDIR = join(".crewhaus", "feedback");

/** The env var the runtime's `resolveSessionRootDir` and the janitor's own
 *  session sweep both honor. */
export const SESSION_DIR_ENV = "CREWHAUS_SESSION_DIR";

/** One file of a harness, read whole, or not: `absent` when nothing is at its name. */
export type OwnFile =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly absent: boolean };

/**
 * Read one of a harness's own session or feedback files whole: a regular file at `name`
 * inside `folder`, of at most the size a session log may have.
 *
 * First consumers: {@link collectFeedbackFromDisk}, the command line's learning verbs and
 * watch-me.
 */
export function readOwnFile(folder: string, name: string): OwnFile {
  const opened = openForReadFd(folder, name, {
    followLeafSymlink: false,
    maxBytes: LOG_MAX_BYTES,
  });
  if (!opened.ok) return { ok: false, absent: opened.code === "not-found" };
  try {
    const bytes = Buffer.alloc(opened.stats.size);
    let done = 0;
    while (done < bytes.length) {
      const got = readSync(opened.fd, bytes, done, bytes.length - done, done);
      if (got === 0) break;
      done += got;
    }
    return { ok: true, text: bytes.toString("utf8", 0, done) };
  } catch {
    return { ok: false, absent: false };
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * Where a harness keeps files of one kind, as {@link readOwnFile} takes it: `within` a
 * `folder` that is its own. The usual folders lie in its `.crewhaus`, wherever that is; one a
 * person or the environment names is itself the folder, and `within` is empty.
 */
export type OwnFolder = { readonly folder: string; readonly within: string };

/** The usual folder of the harness at `rootDir` for its session logs, or its feedback files. */
export function usualFolder(rootDir: string, kind: "sessions" | "feedback"): OwnFolder {
  return { folder: resolve(rootDir, ".crewhaus"), within: kind };
}

/** `dir` as the harness's own usual session folder when it is that, else as one that was named. */
export function sessionFolderOf(rootDir: string, dir: string): OwnFolder {
  return resolve(dir) === resolve(rootDir, SESSIONS_SUBDIR)
    ? usualFolder(rootDir, "sessions")
    : { folder: resolve(dir), within: "" };
}

/** The files with this ending in one of a harness's own folders, sorted: none when it is not there, `undefined` when it can't be read as its own. */
export function ownFileNames({ folder, within }: OwnFolder, ending: string): string[] | undefined {
  if (!existsSync(folder)) return [];
  const at = resolveContained(folder, within === "" ? "." : within);
  if (!at.ok) return at.code === "not-found" ? [] : undefined;
  try {
    return readdirSync(at.real)
      .filter((name) => name.endsWith(ending))
      .sort();
  } catch (cause) {
    return (cause as { code?: unknown } | null)?.code === "ENOENT" ? [] : undefined;
  }
}

/** Parse a JSONL body into objects, dropping malformed/non-object lines. */
export function parseJsonlObjects(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line);
      if (value !== null && typeof value === "object") out.push(value);
    } catch {
      // A hand-edited or torn line must never abort a janitor tick.
    }
  }
  return out;
}

/** `sess_*` ids with a transcript under `<sessionsDir>`. */
export function listSessionIds(sessionsDir: string): string[] {
  if (!existsSync(sessionsDir)) return [];
  try {
    return readdirSync(sessionsDir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => f.slice(0, -".jsonl".length))
      .filter((id) => SESSION_ID_REGEX.test(id))
      .sort();
  } catch {
    return [];
  }
}

export type CollectedFeedback = {
  readonly turns: ReadonlyArray<SessionTurn>;
  readonly records: ReadonlyArray<FeedbackRecord>;
  /** Sessions whose transcript was readable. Zero means the swept roots hold
   *  NO transcript at all — which a caller must treat as "cannot join yet",
   *  not "these ratings are unmatchable" (see `janitor-step.ts`). */
  readonly sessionCount: number;
  /** The session roots actually swept (resolved absolute), for diagnostics. */
  readonly sessionsDirs: ReadonlyArray<string>;
  /**
   * Conversations left out because they used a person's profile (their log holds a
   * `people_projected` line, or the harness's people records name them): nothing derived
   * is made from one. When those records cannot be read whole, every conversation is left
   * out and `sessionCount` is zero, so a caller waits rather than counting a rating as
   * unmatchable.
   */
  readonly peopleLeftOut: number;
  /** Session and feedback files, and folders of them, that could not be read as the harness's own. */
  readonly filesLeftOut: number;
};

export type CollectFeedbackOptions = {
  /** Explicit session roots to sweep. Wins over every other input — the
   *  emitter/test seam for "I already know where transcripts live". */
  readonly sessionsDirs?: ReadonlyArray<string>;
  /** Managed daemons: `<tenantsRootDir>/<tenantId>/sessions` for every tenant
   *  directory, ENUMERATED PER CALL (a tenant that first authenticated after
   *  boot is covered) — the same sweep `createJanitor`'s `tenantsRootDir` and
   *  `createDreamJanitorStep` perform. */
  readonly tenantsRootDir?: string;
  /** Env consulted for {@link SESSION_DIR_ENV}; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
};

/** What a conversation's own files say of it. */
export type OwnConversation =
  | { readonly says: "plain"; readonly log: string }
  /** It used a person's profile. */
  | { readonly says: "used" }
  /** Its log is not there. */
  | { readonly says: "absent" }
  /** Its log could not be read as the harness's own. */
  | { readonly says: "unread" };

/**
 * What the files of conversation `id` say of it: its log, which a reader that learns goes by,
 * and the trace beside it. When either may say that a person's profile was used, nothing is
 * learned from both. One that can't be read whole may where the harness holds people records,
 * as `held` answers.
 *
 * First consumers: {@link collectFeedbackFromDisk} and the learning verbs.
 */
export function readOwnConversation(
  own: ReturnType<typeof sessionFolderOf>,
  id: string,
  held: () => boolean,
): OwnConversation {
  // Read before it is asked about: what is learned is then no newer than the answer.
  const log = readOwnFile(own.folder, join(own.within, `${id}.jsonl`));
  if (!log.ok && !log.absent) return { says: "unread" };
  if (ownFilesLeaveOut(own.folder, join(own.within, id), held) !== undefined) {
    return { says: "used" };
  }
  return log.ok ? { says: "plain", log: log.text } : { says: "absent" };
}

/** `<tenantsRootDir>/<tenant>/sessions` for every tenant subdirectory. */
export function listTenantSessionsDirs(tenantsRootDir: string): string[] {
  if (!existsSync(tenantsRootDir)) return [];
  try {
    return readdirSync(tenantsRootDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => resolve(tenantsRootDir, e.name, "sessions"))
      .sort();
  } catch {
    return [];
  }
}

/**
 * The session roots one collection sweeps, mirroring the runtime's
 * `resolveSessionRootDir` precedence: explicit dirs → per-tenant roots →
 * `CREWHAUS_SESSION_DIR` → `<rootDir>/.crewhaus/sessions`. A `tenantsRootDir`
 * suppresses the single-root fallback exactly like the janitor's own sweep
 * (a tenant-scoped daemon has no non-tenant session root).
 */
export function resolveSessionsDirs(rootDir: string, opts: CollectFeedbackOptions = {}): string[] {
  if (opts.sessionsDirs !== undefined && opts.sessionsDirs.length > 0) {
    return dedupeDirs(opts.sessionsDirs);
  }
  if (opts.tenantsRootDir !== undefined) return listTenantSessionsDirs(opts.tenantsRootDir);
  const env = opts.env ?? process.env;
  const fromEnv = env[SESSION_DIR_ENV];
  return [
    fromEnv !== undefined && fromEnv !== "" ? resolve(fromEnv) : resolve(rootDir, SESSIONS_SUBDIR),
  ];
}

function dedupeDirs(dirs: ReadonlyArray<string>): string[] {
  const seen = new Map<string, string>();
  for (const d of dirs) {
    const abs = resolve(d);
    if (!seen.has(abs)) seen.set(abs, abs);
  }
  return [...seen.values()];
}

/**
 * Collect every rated turn + rating under a harness root — the exact pair
 * `distill()` takes. The feedback sink is always `<rootDir>/.crewhaus/feedback`
 * (that is where every writer puts it); only the TRANSCRIPT roots vary, per
 * {@link resolveSessionsDirs}.
 */
export function collectFeedbackFromDisk(
  rootDir: string,
  opts: CollectFeedbackOptions = {},
): CollectedFeedback {
  const sessionsDirs = resolveSessionsDirs(rootDir, opts);
  const turns: SessionTurn[] = [];
  const records: FeedbackRecord[] = [];
  const seenSessions = new Set<string>();
  let sessionCount = 0;
  let peopleLeftOut = 0;
  let filesLeftOut = 0;
  // The conversations that used a person's profile, by the harness's people records and by
  // the logs of every folder that is read here, or that its state holds.
  const people = touchedInHarness(rootDir, sessionsDirs);
  const held = () => peopleHeldInHarness(rootDir, sessionsDirs);
  /** Conversations nothing is learned from: those, and each whose log could not be read. */
  const leftOut = new Set(people.sessions);
  for (const sessionsDir of sessionsDirs) {
    const own = sessionFolderOf(rootDir, sessionsDir);
    const names = ownFileNames(own, ".jsonl");
    if (names === undefined) {
      filesLeftOut += 1;
      continue;
    }
    for (const name of names) {
      const id = name.slice(0, -".jsonl".length);
      // One session id can only have one transcript; a duplicate across roots
      // would double every turn (and therefore every distilled sample).
      if (!SESSION_ID_REGEX.test(id) || seenSessions.has(id)) continue;
      const read = readOwnConversation(own, id, held);
      // One evicted between listing and read is not there — skip, never abort.
      if (read.says === "absent") continue;
      if (read.says === "unread") {
        filesLeftOut += 1;
        leftOut.add(id);
        continue;
      }
      seenSessions.add(id);
      if (read.says === "used" || people.undetermined || leftOut.has(id)) {
        leftOut.add(id);
        peopleLeftOut += 1;
        continue;
      }
      const events = parseJsonlObjects(read.log) as LoggedEvent[];
      sessionCount += 1;
      for (const t of deriveTurns(events)) turns.push({ ...t, sessionId: id });
      records.push(...extractFeedbackRecords(events));
    }
  }
  const filed = readFeedbackDir(rootDir);
  // A rating of such a conversation is learned from no more than the conversation is.
  records.push(...filed.records.filter((r) => !people.undetermined && !leftOut.has(r.sessionId)));
  filesLeftOut += filed.filesLeftOut;
  return { turns, records, sessionCount, sessionsDirs, peopleLeftOut, filesLeftOut };
}

/**
 * Bare `FeedbackRecord`s from the harness's `.crewhaus/feedback/*.jsonl` (the web-UI /
 * gateway sink, which has no event-log handle), and how many of its files, or the folder,
 * could not be read as the harness's own.
 */
export function readFeedbackDir(rootDir: string): {
  readonly records: FeedbackRecord[];
  readonly filesLeftOut: number;
} {
  const own = usualFolder(rootDir, "feedback");
  const names = ownFileNames(own, ".jsonl");
  if (names === undefined) return { records: [], filesLeftOut: 1 };
  const objects: unknown[] = [];
  let filesLeftOut = 0;
  for (const name of names) {
    const read = readOwnFile(own.folder, join(own.within, name));
    if (read.ok) objects.push(...parseJsonlObjects(read.text));
    else if (!read.absent) filesLeftOut += 1;
  }
  return { records: extractFeedbackRecords(objects), filesLeftOut };
}
