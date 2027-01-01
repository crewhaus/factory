/**
 * Which conversation wrote each file of a scope's working state: `writers.jsonl` beside the
 * files, one row for each file and conversation, ids only. A plan goes by its id, since its
 * file name holds words of its title.
 *
 * A row is written before the file it is about, under the scope's lock, and once: the same
 * conversation adds none while the file lives. A row with `new` says that the file was made
 * from nothing, and earlier rows of it no longer count. A person's write names nobody. A run's
 * write that can't say which conversation it is part of is noted as {@link UNNAMED_SESSION}.
 *
 * Read by what makes a copy of a state directory, which leaves out what conversations that
 * used a person's profile wrote.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID_PATTERN, SESSION_ID_RE } from "@crewhaus/control-contract";
import { appendContained, openForReadSync } from "@crewhaus/tool-safety/fs";

/** The record's name in a scope's directory. */
export const WRITERS_FILE = "writers.jsonl";

/** Who a row names when a run wrote and nobody can say which conversation it was. */
export const UNNAMED_SESSION = "sess_unnamed";

/**
 * How many rows a record holds before new writers go unnamed. From then on each file gets one
 * more row at most, and none is taken as made from nothing, so what is there still counts.
 */
export const WRITER_ROWS_MAX = 20_000;

/** The largest record that is read. Nothing is added to a larger one: a copy can't use it. */
export const WRITERS_MAX_BYTES = 8 * 1024 * 1024;

/** A file of a scope as the record names it: `focus`, `goals`, `handoff` or a plan's id. */
export type WriterRow = {
  readonly v: 1;
  readonly file: string;
  readonly session?: string;
  readonly new?: true;
};

const FILE_NAME_RE = /^(?:focus|goals|handoff|plan-\d{4})$/;
const ROW_KEYS: ReadonlySet<string> = new Set(["v", "file", "session", "new"]);

/** Whether `value` is what a row may name a conversation by. */
export function isWriterId(value: unknown): value is string {
  return typeof value === "string" && (value === UNNAMED_SESSION || SESSION_ID_RE.test(value));
}

/** The name the record has for a file, by its path in the scope, slash-separated. */
export function writtenFileOf(rel: string): string | undefined {
  if (rel === "focus.md") return "focus";
  if (rel === "goals.yaml") return "goals";
  if (rel === "handoff.md") return "handoff";
  return /^plans\/(plan-\d{4})-[^/]*\.md$/.exec(rel)?.[1];
}

/** A scope in a state directory: a customer's or not, live or in a snapshot of the trash. */
const IN_SCOPE_RE = new RegExp(
  `^((?:tenants/[^/]+/)?(trash/[^/]+/)?state/[^/]+(?:/sessions/${SESSION_ID_PATTERN})?)/(.+)$`,
);

/** A file of a state directory by the scope it is in. */
export type InStateScope = {
  /** The scope's directory, relative to the state directory. */
  readonly scope: string;
  /** The file's path in the scope. */
  readonly within: string;
  /** Whether the scope is one in a snapshot of the trash. */
  readonly isTrash: boolean;
};

/**
 * Which scope of working state `rel` is in: a spec's own or one conversation's, of the state
 * directory or of a customer's, and live or in a trash snapshot. `rel` is relative to the
 * state directory and slash-separated. `undefined` for a file of no scope.
 *
 * First consumers: the trash, and `crewhaus state backup` and its restore.
 */
export function stateScopeOf(rel: string): InStateScope | undefined {
  const match = IN_SCOPE_RE.exec(rel);
  if (match === null) return undefined;
  return {
    scope: match[1] as string,
    within: match[3] as string,
    isTrash: match[2] !== undefined,
  };
}

/** Whether `rel` is a scope's record of who wrote its files: kept with them, and none of them. */
export const isWritersRecord = (rel: string): boolean => stateScopeOf(rel)?.within === WRITERS_FILE;

// ---------------------------------------------------------------------------
// Who is writing
// ---------------------------------------------------------------------------

const writing = new AsyncLocalStorage<string>();

/**
 * Run `fn` as conversation `sessionId`: each working-state file it writes, through whatever
 * wraps the store, is noted as that conversation's. An id of another shape counts as
 * {@link UNNAMED_SESSION}; with `undefined`, `fn` runs as it would by itself.
 *
 * First consumers: the plan tools, a guide's plan and the knowledge gaps that become goals.
 */
export function writingAs<T>(sessionId: string | undefined, fn: () => T): T {
  if (sessionId === undefined) return fn();
  return writing.run(isWriterId(sessionId) ? sessionId : UNNAMED_SESSION, fn);
}

/** The conversation {@link writingAs} names for the code that runs now. */
export function currentWriter(): string | undefined {
  return writing.getStore();
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

/** What a scope's record says. */
export type WritersRead =
  | { readonly state: "absent" }
  | {
      readonly state: "read";
      readonly rows: readonly WriterRow[];
      /** A line of it is none that this store writes. */
      readonly damaged: boolean;
      /** Its last line has no end. */
      readonly open: boolean;
    }
  /** It is past {@link WRITERS_MAX_BYTES}. */
  | { readonly state: "too-large" }
  /** A link, no regular file, or one that can't be opened. */
  | { readonly state: "unread"; readonly reason: string };

function rowOf(line: string): WriterRow | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !ROW_KEYS.has(key))) return undefined;
  if (row["v"] !== 1 || typeof row["file"] !== "string" || !FILE_NAME_RE.test(row["file"])) {
    return undefined;
  }
  const isNamed = Object.hasOwn(row, "session");
  const isNew = Object.hasOwn(row, "new");
  if (isNamed && !isWriterId(row["session"])) return undefined;
  if (isNew && row["new"] !== true) return undefined;
  return isNamed || isNew ? (value as WriterRow) : undefined;
}

const openRecord = (dir: string) =>
  openForReadSync(dir, WRITERS_FILE, { maxBytes: WRITERS_MAX_BYTES, followLeafSymlink: false });

/** The record in `dir`, a scope's directory or its place in a trash snapshot. Reads only. */
export function readWriters(dir: string): WritersRead {
  const read = openRecord(dir);
  if (!read.ok) {
    if (read.code === "not-found") return { state: "absent" };
    return { state: "unread", reason: read.reason };
  }
  if (read.truncated) return { state: "too-large" };
  const lines = read.text.split("\n").filter((line) => line.trim() !== "");
  const rows = lines.flatMap((line) => rowOf(line) ?? []);
  return {
    state: "read",
    rows,
    damaged: rows.length < lines.length,
    open: read.text !== "" && !read.text.endsWith("\n"),
  };
}

/**
 * The text of the record in `dir`: empty when there is none, `undefined` when it can't be read
 * whole. Reads only.
 *
 * First consumer: `crewhaus state backup`, for {@link writersForCopy}.
 */
export function writersTextIn(dir: string): string | undefined {
  const read = openRecord(dir);
  if (!read.ok) return read.code === "not-found" ? "" : undefined;
  return read.truncated ? undefined : read.text;
}

/** Whether what a record says of its files may not be all of it. */
export function isWritersUntold(read: WritersRead): boolean {
  return read.state === "read" ? read.damaged : read.state !== "absent";
}

/** Who wrote each file as it is now, by the record's name for it. */
export function currentWriters(
  rows: readonly WriterRow[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const files = new Map<string, Set<string>>();
  for (const row of rows) {
    let sessions = files.get(row.file);
    if (sessions === undefined || row.new === true) {
      sessions = new Set();
      files.set(row.file, sessions);
    }
    if (row.session !== undefined) sessions.add(row.session);
  }
  return files;
}

/** Every conversation the record names, for any file and however long ago. */
export function allWriters(rows: readonly WriterRow[]): ReadonlySet<string> {
  return new Set(rows.flatMap(({ session }) => session ?? []));
}

const rowsIn = (read: WritersRead): readonly WriterRow[] =>
  read.state === "read" ? read.rows : [];

/**
 * The conversations that wrote `file` of the scope in `dir` as it is now, sorted;
 * {@link UNNAMED_SESSION} among them when the record can't be read whole. Reads only.
 *
 * First consumer: a work item adopted from a goal, whose words are the goal's.
 */
export function writersOf(dir: string, file: string): readonly string[] {
  const read = readWriters(dir);
  const sessions = new Set(currentWriters(rowsIn(read)).get(file));
  if (isWritersUntold(read)) sessions.add(UNNAMED_SESSION);
  return [...sessions].sort();
}

/** The row a write needs before it, or `undefined` when the record says it already. */
function rowFor(
  rows: readonly WriterRow[],
  write: { readonly file: string; readonly session: string | undefined; readonly made: boolean },
  limit: number,
): WriterRow | undefined {
  const { file, session, made } = write;
  const now = currentWriters(rows).get(file) ?? new Set<string>();
  if (rows.length >= limit) {
    if (session === undefined || now.has(session) || now.has(UNNAMED_SESSION)) return undefined;
    return { v: 1, file, session: UNNAMED_SESSION };
  }
  if (session === undefined) return made && now.size > 0 ? { v: 1, file, new: true } : undefined;
  if (now.has(session) && (!made || now.size === 1)) return undefined;
  return { v: 1, file, session, ...(made ? { new: true as const } : {}) };
}

/** Append rows to the record in `dir`; answers why it could not. */
function append(dir: string, read: WritersRead, rows: readonly WriterRow[]): string | undefined {
  if (rows.length === 0) return undefined;
  // A line without an end is left as it is, and the first row starts on a line of its own.
  const start = read.state === "read" && read.open ? "\n" : "";
  const written = appendContained(dir, WRITERS_FILE, start + writerLines(rows), {
    mode: 0o600,
    leafSymlink: "refuse",
  });
  return written.ok ? undefined : written.reason;
}

/** Rows as the record holds them. */
export function writerLines(rows: readonly WriterRow[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

/**
 * Note who is about to write `file` of the scope in `dir`, under its lock and before the file
 * is written. `made` says that the file is not there yet. Answers why it could not be noted,
 * and the write is then not to be made.
 */
export function noteWriter(
  dir: string,
  write: { readonly file: string; readonly session: string | undefined; readonly made: boolean },
  limit = WRITER_ROWS_MAX,
): string | undefined {
  if (write.session === undefined && !write.made) return undefined;
  const read = readWriters(dir);
  if (read.state === "too-large") return undefined;
  if (read.state === "unread") return read.reason;
  const row = rowFor(rowsIn(read), write, limit);
  return row === undefined ? undefined : append(dir, read, [row]);
}

// ---------------------------------------------------------------------------
// With the trash
// ---------------------------------------------------------------------------

/**
 * The rows a trash snapshot keeps for `files` of the scope in `dir`: who wrote each as it is
 * now, and for the rendered handoff everyone the record names. Where the record can't be read
 * whole, each file has {@link UNNAMED_SESSION} too.
 */
export function rowsForSnapshot(dir: string, files: readonly string[]): readonly WriterRow[] {
  const read = readWriters(dir);
  const rows = rowsIn(read);
  const now = currentWriters(rows);
  return [...new Set(files)].flatMap((file) => {
    const sessions = new Set(file === "handoff" ? allWriters(rows) : now.get(file));
    if (isWritersUntold(read)) sessions.add(UNNAMED_SESSION);
    return [...sessions].map((session): WriterRow => ({ v: 1, file, session }));
  });
}

/** How {@link restoredWriters} reads the two records. */
export type RestoredOptions = {
  /** The most rows the live record may have. */
  readonly limit?: number;
  /** Whether a record that is not there, where the files come from, may have been lost. */
  readonly isLost?: boolean;
};

/** What files that are brought into a scope add to its record ({@link restoredWriters}). */
export type RestoredWriters = {
  /** The scope's directory, relative to the state's own. */
  readonly scope: string;
  readonly read: WritersRead;
  readonly rows: readonly WriterRow[];
};

/** Whether the scope in `dir` has a file by that name of the record, a plan by its id alone. */
function holdsWritten(dir: string, file: string): boolean {
  if (file === "focus" || file === "handoff") return existsSync(join(dir, `${file}.md`));
  if (file === "goals") return existsSync(join(dir, "goals.yaml"));
  try {
    return readdirSync(join(dir, "plans")).some((name) => writtenFileOf(`plans/${name}`) === file);
  } catch (err) {
    // One that can't be listed may have it.
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * The rows that `files`, brought into the scope at `live`, need in its record, from the record
 * in the place they come from, `kept`. Each file begins anew with who wrote it there; one that
 * nobody is on record for there begins with nobody where the live record has somebody. Where
 * the scope has a file by that name already, a plan with the same id among them, nothing
 * begins anew: who wrote the other one is added. A handoff is everyone's the record there
 * names, and a record that can't be read whole names {@link UNNAMED_SESSION} too, as does one
 * that is not there and may have been lost (`isLost`).
 */
export function restoredWriters(
  scope: string,
  at: { readonly live: string; readonly kept: string },
  files: readonly string[],
  { limit = WRITER_ROWS_MAX, isLost = false }: RestoredOptions = {},
): RestoredWriters {
  const read = readWriters(at.live);
  const kept = readWriters(at.kept);
  const then = currentWriters(rowsIn(kept));
  const now = currentWriters(rowsIn(read));
  const isFull = rowsIn(read).length >= limit;
  const rows = [...new Set(files)].flatMap((file): WriterRow[] => {
    const sessions = new Set(file === "handoff" ? allWriters(rowsIn(kept)) : then.get(file));
    if (isWritersUntold(kept) || (isLost && kept.state === "absent")) sessions.add(UNNAMED_SESSION);
    const known = now.get(file) ?? new Set<string>();
    if (isFull) {
      const told = known.has(UNNAMED_SESSION) || [...sessions].every((id) => known.has(id));
      return told ? [] : [{ v: 1, file, session: UNNAMED_SESSION }];
    }
    if (holdsWritten(at.live, file)) {
      return [...sessions]
        .filter((id) => !known.has(id))
        .map((session) => ({ v: 1, file, session }));
    }
    if (sessions.size === 0) return known.size > 0 ? [{ v: 1, file, new: true }] : [];
    return [...sessions].map((session, index) => ({
      v: 1,
      file,
      session,
      ...(index === 0 ? { new: true as const } : {}),
    }));
  });
  return { scope, read, rows };
}

/** Add what {@link restoredWriters} found, in one append; answers why it could not. */
export function appendRestored(dir: string, { read, rows }: RestoredWriters): string | undefined {
  // Nothing is added to one that is too large, as for a write.
  return read.state === "too-large" ? undefined : append(dir, read, rows);
}

/**
 * Say in each scope's record who wrote the files that are about to be brought into the state
 * directory `into` from `from`, a directory of the same shape, before the first one is. `files`
 * are relative to both, slash-separated. Answers which record could not be written and why, and
 * nothing is then to be brought in. With `isLost`, a scope without a record there may have lost
 * it, and somebody nobody can name wrote its files. Takes no lock: the caller holds each live
 * scope's.
 *
 * First consumers: a restore from the trash, and `crewhaus state restore --merge all`.
 */
export function noteBroughtIn(
  into: string,
  from: string,
  files: readonly string[],
  options: Pick<RestoredOptions, "isLost"> = {},
): { readonly record: string; readonly reason: string } | undefined {
  const scopes = new Map<string, string[]>();
  for (const rel of files) {
    const at = stateScopeOf(rel);
    const file = at === undefined ? undefined : writtenFileOf(at.within);
    if (at === undefined || file === undefined) continue;
    scopes.set(at.scope, [...(scopes.get(at.scope) ?? []), file]);
  }
  // Each is read before any is added to.
  const found = [...scopes].map(([scope, names]) =>
    restoredWriters(scope, { live: join(into, scope), kept: join(from, scope) }, names, options),
  );
  const refused = (scope: string, reason: string) => ({
    record: `${scope}/${WRITERS_FILE}`,
    reason,
  });
  for (const { scope, read } of found) {
    if (read.state === "unread") return refused(scope, read.reason);
  }
  for (const writers of found) {
    if (writers.rows.length === 0) continue;
    const dir = join(into, writers.scope);
    mkdirSync(dir, { recursive: true });
    const reason = appendRestored(dir, writers);
    if (reason !== undefined) return refused(writers.scope, reason);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// With a copy
// ---------------------------------------------------------------------------

/**
 * The record that belongs to a copy of a scope whose files were taken while the scope was in
 * use: `then` is what the record said before the first of them was, and `now` what it says
 * after the last. A file made anew in between may be in the copy as it was, so none begins
 * anew there. `undefined`, for one that can't be read, is a record nobody can go by.
 *
 * First consumer: `crewhaus state backup`, on its staged files.
 */
export function writersForCopy(then: string, now: string | undefined): string {
  if (now === undefined) return "not read\n";
  const kept = now.startsWith(then) ? then : `${then}\n`;
  const since = now.slice(now.startsWith(then) ? then.length : 0).split("\n");
  return `${kept}${since
    .flatMap((line) => {
      const row = rowOf(line);
      if (row?.new !== true) return [line];
      const { new: _, ...rest } = row;
      return rest.session === undefined ? [] : [JSON.stringify(rest)];
    })
    .join("\n")}`;
}
