/**
 * `@crewhaus/continuity-store/erasure`: removing what conversations left in working memory,
 * driven only by the erasure door. Clearing moves files to the trash; these do not, so they
 * act only on a grant the door minted: one whose scope is this store's own root and that
 * names the snapshot or the sessions.
 *
 * - {@link purgeTrashSnapshot} removes one trash snapshot now, before its undo window ends.
 * - {@link purgeSessions} removes the named conversations' own state, the requirements they
 *   asked for, and the frozen proof excerpts that quote them, and the rendered `handoff.md`
 *   of each scope it changed (the store renders it again). A step proven by such an excerpt
 *   keeps its status and has no proof on record.
 * - {@link purgeWrittenState} removes the files that the named conversations wrote, each
 *   whole, by the record of who wrote them, and what is made out of those.
 *
 * {@link stateConversations} says which conversations a spec's working memory names, and
 * removes nothing.
 *
 * Each path is resolved inside its root before anything is unlinked, each scope is changed
 * under its own lock, and a re-run finds nothing.
 */
import {
  type Dirent,
  type Stats,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SESSION_ID_PATTERN, SESSION_ID_RE } from "@crewhaus/control-contract";
import { type ErasureGrant, erasureTargets } from "@crewhaus/control-contract/knowledge";
import { openForReadSync, resolveContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import YAML from "yaml";
import { NONE_LINE, REQUIREMENTS_MARKER, REQ_LINE_REGEX } from "./focus-format";
import {
  ContinuityStoreError,
  FOCUS_MARKER,
  GOAL_ID_REGEX,
  HANDOFF_MARKER,
  STATE_FILE_MAX_BYTES,
  THREDZ_GOAL_MAP_FILE,
  TRASH_DIR_NAME,
  parseTrashTimestamp,
  withLock,
} from "./index";
import {
  UNNAMED_SESSION,
  type WritersRead,
  allWriters,
  currentWriters,
  isWritersRecord,
  isWritersUntold,
  readWriters,
  writtenFileOf,
} from "./writers";

/** The store a session purge acts on: the state root (`.crewhaus/state`) and a spec. */
export type ContinuityErasureAt = { readonly rootDir: string; readonly specName: string };

export type ContinuityErasure = {
  /** Conversations whose own state was removed. */
  readonly sessions: number;
  readonly requirements: number;
  readonly proofs: number;
};

const SPEC_NAME_RE = /^[a-zA-Z0-9_\-.]+$/;
const PLAN_FILE_RE = /^plan-\d{4}-.*\.md$/;
const SESSION_IDS_RE = new RegExp(SESSION_ID_PATTERN, "g");

function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** What is at `rel` inside `root`; `undefined` when nothing is, a throw when it leads out. */
function found(
  root: string,
  rel: string,
): { readonly real: string; readonly stats: Stats } | undefined {
  const at = resolveContained(root, rel, { followLeaf: false });
  if (!at.ok) {
    if (at.code === "not-found") return undefined;
    throw new ContinuityStoreError(`continuity-store: refusing to erase ${rel}: ${at.reason}`);
  }
  try {
    return { real: at.real, stats: lstatSync(at.real) };
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Remove a directory that is really one, with everything in it. */
function removeDirectory(root: string, rel: string): boolean {
  const at = found(root, rel);
  if (at === undefined) return false;
  if (!at.stats.isDirectory()) {
    throw new ContinuityStoreError(
      `continuity-store: refusing to erase ${rel}: it is not a directory`,
    );
  }
  rmSync(at.real, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------------------
// The trash
// ---------------------------------------------------------------------------

/** Remove one trash snapshot for good. `false` when it is not there any more. */
export async function purgeTrashSnapshot(
  crewhausDir: string,
  stamp: string,
  grant: ErasureGrant,
): Promise<boolean> {
  const root = resolve(crewhausDir);
  const targets = erasureTargets(grant, {
    store: "trash",
    sameRoot: (given) => sameDir(given, root),
  });
  if (targets === undefined) {
    throw new ContinuityStoreError("continuity-store: this erasure does not cover this trash");
  }
  if (parseTrashTimestamp(stamp) === null || !targets.has(stamp)) {
    throw new ContinuityStoreError(
      "continuity-store: this erasure does not name the snapshot it was given",
    );
  }
  return removeDirectory(root, join(TRASH_DIR_NAME, stamp));
}

export type TrashHolding = {
  /** The snapshots that hold something from one of these conversations. */
  readonly stamps: readonly string[];
  /**
   * How many places in the trash may hold something and could not be looked in, or are no
   * snapshot this can remove. The trash itself counts as one when it is not a folder of its
   * own: a link there, or at a snapshot, is never followed, and never taken for an empty one.
   */
  readonly unread: number;
};

/**
 * What the trash holds of these conversations, and what of it could not be read. A file whose
 * name `passes` answers true for is not asked. Reads only.
 */
export function trashHolding(
  crewhausDir: string,
  sessions: readonly string[],
  passes: (name: string) => boolean = () => false,
): TrashHolding {
  if (sessions.length === 0) return { stamps: [], unread: 0 };
  const root = resolve(crewhausDir);
  const stamps: string[] = [];
  let unread = 0;
  const trash = entriesOf(root, TRASH_DIR_NAME);
  if (trash === "absent") return { stamps, unread };
  if (trash === "unread") return { stamps, unread: 1 };
  for (const entry of trash) {
    if (entry.isFile() && passes(entry.name)) continue;
    const seen = lookIn(root, join(TRASH_DIR_NAME, entry.name), sessions, passes);
    unread += seen.unread;
    if (!seen.holds) continue;
    if (parseTrashTimestamp(entry.name) !== null) stamps.push(entry.name);
    else unread += 1;
  }
  return { stamps, unread };
}

/** What is in a folder of its own at `rel`, by name; a link there is not followed. */
function entriesOf(root: string, rel: string): readonly Dirent[] | "absent" | "unread" {
  try {
    if (!lstatSync(join(root, rel)).isDirectory()) return "unread";
    return readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
  } catch (err) {
    const { code } = err as { code?: unknown };
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unread";
  }
}

/** Whether what is at `rel` names one of these conversations, and how much of it is unreadable. */
function lookIn(
  root: string,
  rel: string,
  sessions: readonly string[],
  passes: (name: string) => boolean,
): { readonly holds: boolean; readonly unread: number } {
  let holds = sessions.some((id) => rel.includes(id));
  let stats: Stats;
  try {
    stats = lstatSync(join(root, rel));
  } catch (err) {
    return { holds, unread: (err as { code?: unknown }).code === "ENOENT" ? 0 : 1 };
  }
  if (stats.isFile()) {
    const text = readText(root, rel);
    if (text === undefined || isUntoldRecord(root, rel)) return { holds, unread: 1 };
    return { holds: holds || sessions.some((id) => text.includes(id)), unread: 0 };
  }
  const entries = entriesOf(root, rel);
  if (entries === "absent") return { holds, unread: 0 };
  if (entries === "unread") return { holds, unread: 1 };
  let unread = 0;
  for (const entry of entries) {
    if (entry.isFile() && passes(entry.name)) continue;
    const seen = lookIn(root, join(rel, entry.name), sessions, passes);
    holds ||= seen.holds;
    unread += seen.unread;
  }
  return { holds, unread };
}

/** Whether `rel` is the record of who wrote a snapshot's files, and can't be gone by. */
function isUntoldRecord(root: string, rel: string): boolean {
  const inSnapshot = rel.split("\\").join("/");
  return isWritersRecord(inSnapshot) && isWritersUntold(readWriters(join(root, dirname(rel))));
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

function readText(root: string, rel: string): string | undefined {
  const read = openForReadSync(root, rel, {
    maxBytes: STATE_FILE_MAX_BYTES,
    followLeafSymlink: false,
  });
  return read.ok && !read.truncated ? read.text : undefined;
}

function write(root: string, rel: string, text: string): void {
  const written = writeFileSafe(root, rel, text, { overwrite: true, mode: 0o600 });
  if (!written.ok) {
    throw new ContinuityStoreError(`continuity-store: refusing to write ${rel}: ${written.reason}`);
  }
}

/** `focus.md` without the requirements these conversations asked for, or `undefined` when none. */
function withoutRequirements(
  text: string,
  sessions: ReadonlySet<string>,
): { readonly text: string; readonly removed: number } | undefined {
  if (!text.trimStart().startsWith(FOCUS_MARKER)) return undefined;
  const lines = text.split("\n");
  // The last marker is the store's own: the body above it is model-written.
  const marker = lines.findLastIndex((line) => line.trim() === REQUIREMENTS_MARKER);
  if (marker === -1) return undefined;
  const ledger = lines.slice(marker + 1);
  const kept = ledger.filter((line) => {
    const session = REQ_LINE_REGEX.exec(line.trim())?.[4];
    return session === undefined || !sessions.has(session);
  });
  const removed = ledger.length - kept.length;
  if (removed === 0) return undefined;
  const any = kept.some((line) => REQ_LINE_REGEX.test(line.trim()));
  const tail = any ? kept : [NONE_LINE, ...kept.filter((line) => line.trim() === "")];
  return { text: [...lines.slice(0, marker + 1), ...tail].join("\n"), removed };
}

/** A proof list without the excerpts frozen from these conversations. */
function withoutProofs(
  list: unknown,
  sessions: ReadonlySet<string>,
): { readonly kept: unknown[]; readonly removed: number } {
  if (!Array.isArray(list)) return { kept: [], removed: 0 };
  const kept = list.filter((proof) => {
    const session = (proof as { sessionId?: unknown } | null)?.sessionId;
    return typeof session !== "string" || !sessions.has(session);
  });
  return { kept, removed: list.length - kept.length };
}

/** A plan file without those excerpts, or `undefined` when it has none. */
function planWithoutProofs(
  text: string,
  sessions: ReadonlySet<string>,
): { readonly text: string; readonly removed: number } | undefined {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (match === null) return undefined;
  let front: unknown;
  try {
    front = YAML.parse(match[1] as string);
  } catch {
    return undefined;
  }
  if (typeof front !== "object" || front === null) return undefined;
  const record = front as Record<string, unknown>;
  if (typeof record["proofs"] !== "object" || record["proofs"] === null) return undefined;
  let removed = 0;
  const proofs: Record<string, unknown[]> = {};
  for (const [step, list] of Object.entries(record["proofs"] as Record<string, unknown>)) {
    const left = withoutProofs(list, sessions);
    removed += left.removed;
    if (left.kept.length > 0) proofs[step] = left.kept;
  }
  if (removed === 0) return undefined;
  const { proofs: _proofs, ...rest } = record;
  const next = Object.keys(proofs).length > 0 ? { ...record, proofs } : rest;
  return {
    text: `---\n${YAML.stringify(next).trimEnd()}\n---\n${text.slice(match[0].length)}`,
    removed,
  };
}

/** `goals.yaml` without those excerpts, or `undefined` when it has none. */
function goalsWithoutProofs(
  text: string,
  sessions: ReadonlySet<string>,
): { readonly text: string; readonly removed: number } | undefined {
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch {
    return undefined;
  }
  const goals = (parsed as { goals?: unknown } | null)?.goals;
  if (!Array.isArray(goals)) return undefined;
  let removed = 0;
  const next = goals.map((goal) => {
    if (typeof goal !== "object" || goal === null || !("proofs" in goal)) return goal;
    const { proofs, ...rest } = goal as Record<string, unknown>;
    const left = withoutProofs(proofs, sessions);
    removed += left.removed;
    return left.kept.length > 0 ? { ...rest, proofs: left.kept } : rest;
  });
  if (removed === 0) return undefined;
  return { text: YAML.stringify({ ...(parsed as object), goals: next }), removed };
}

/** The directories that hold a scope's state: the spec's own, and each conversation's. */
function scopeDirs(specDir: string): { readonly sessions: string[]; readonly dirs: string[] } {
  let sessions: string[] = [];
  const at = found(specDir, "sessions");
  if (at?.stats.isDirectory() === true) {
    sessions = readdirSync(at.real, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SESSION_ID_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  }
  return { sessions, dirs: ["", ...sessions.map((id) => join("sessions", id))] };
}

/** The changes one scope needs, each a whole file. */
function scopeEdits(
  scopeDir: string,
  sessions: ReadonlySet<string>,
): {
  readonly files: readonly { readonly rel: string; readonly text: string }[];
  readonly requirements: number;
  readonly proofs: number;
  /** Whether the rendered handoff names one of them. */
  readonly handoff: boolean;
} {
  const files: { rel: string; text: string }[] = [];
  let requirements = 0;
  let proofs = 0;
  const focus = readText(scopeDir, "focus.md");
  const nextFocus = focus === undefined ? undefined : withoutRequirements(focus, sessions);
  if (nextFocus !== undefined) {
    files.push({ rel: "focus.md", text: nextFocus.text });
    requirements += nextFocus.removed;
  }
  const plans = found(scopeDir, "plans");
  if (plans?.stats.isDirectory() === true) {
    for (const name of readdirSync(plans.real).sort()) {
      if (!PLAN_FILE_RE.test(name)) continue;
      const rel = join("plans", name);
      const text = readText(scopeDir, rel);
      const next = text === undefined ? undefined : planWithoutProofs(text, sessions);
      if (next === undefined) continue;
      files.push({ rel, text: next.text });
      proofs += next.removed;
    }
  }
  const goals = readText(scopeDir, "goals.yaml");
  const nextGoals = goals === undefined ? undefined : goalsWithoutProofs(goals, sessions);
  if (nextGoals !== undefined) {
    files.push({ rel: "goals.yaml", text: nextGoals.text });
    proofs += nextGoals.removed;
  }
  const handoff = readText(scopeDir, "handoff.md");
  return {
    files,
    requirements,
    proofs,
    handoff:
      handoff?.trimStart().startsWith(HANDOFF_MARKER) === true &&
      (files.length > 0 || [...sessions].some((id) => handoff.includes(id))),
  };
}

function specDirOf(at: ContinuityErasureAt): string {
  if (!SPEC_NAME_RE.test(at.specName) || /^\.+$/.test(at.specName)) {
    throw new ContinuityStoreError(`invalid specName "${at.specName}"`);
  }
  return resolve(at.rootDir, at.specName);
}

/** What these conversations left in this spec's working memory. Reads only. */
export function stateFromSessions(
  at: ContinuityErasureAt,
  sessions: readonly string[],
): ContinuityErasure {
  const wanted = new Set(sessions);
  const specDir = specDirOf(at);
  if (!existsSync(specDir)) return { sessions: 0, requirements: 0, proofs: 0 };
  const scopes = scopeDirs(specDir);
  let requirements = 0;
  let proofs = 0;
  for (const dir of scopes.dirs) {
    if (wanted.has(dir.slice("sessions/".length))) continue;
    const edits = scopeEdits(join(specDir, dir), wanted);
    requirements += edits.requirements;
    proofs += edits.proofs;
  }
  return { sessions: scopes.sessions.filter((id) => wanted.has(id)).length, requirements, proofs };
}

/**
 * How many parts of this spec's working memory are there and could not be looked in: a link,
 * or a file that cannot be read whole. What {@link stateFromSessions} counts leaves them out.
 * Reads only.
 */
export function stateUnread(at: ContinuityErasureAt, sessions: readonly string[]): number {
  const specDir = specDirOf(at);
  const top = existsSync(specDir) ? readdirSync(specDir, { withFileTypes: true }) : [];
  let unread = top.some((entry) => entry.name === "sessions" && !entry.isDirectory()) ? 1 : 0;
  const own = entriesOf(specDir, "sessions");
  const conversations =
    typeof own === "string" ? [] : own.filter((e) => SESSION_ID_RE.test(e.name));
  unread += conversations.filter((entry) => !entry.isDirectory()).length;
  const scopes = conversations
    // One that is asked for goes whole, whatever is in it.
    .filter((entry) => entry.isDirectory() && !sessions.includes(entry.name))
    .map((entry) => join("sessions", entry.name));
  for (const dir of ["", ...scopes]) {
    const scope = join(specDir, dir);
    const plans = entriesOf(scope, "plans");
    if (plans === "unread") unread += 1;
    const files = [
      ...["focus.md", "goals.yaml", "handoff.md"].filter(
        (name) => entriesOf(scope, name) !== "absent",
      ),
      ...(typeof plans === "string"
        ? []
        : plans.filter((e) => PLAN_FILE_RE.test(e.name)).map((e) => join("plans", e.name))),
    ];
    unread += files.filter((rel) => readText(scope, rel) === undefined).length;
  }
  return unread;
}

/** The conversations a spec's working memory names, and what of it could not be read. */
export type StateConversations = {
  /**
   * Every one with a state of its own, a requirement, a frozen proof or a handoff here, and
   * every one the record of who wrote the files names, sorted.
   */
  readonly sessions: readonly string[];
  /** How many of its files are not in the form the store writes, so what they say can't be told. */
  readonly unread: number;
  /**
   * Whether what its conversations share has a file that nobody is on record for as it is now: a
   * focus, the goals or a plan. The rendered handoff, which has no row of its own, is one where
   * the record names nobody at all.
   */
  readonly isUnrecorded: boolean;
};

/** Whether a text of the store has its marker; an empty one says nothing. */
const isMarked = (text: string, marker: string): boolean =>
  text.trim() === "" || text.trimStart().startsWith(marker);

/** The conversations a proof list names. */
function proofSessions(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((proof) => {
    const session = (proof as { sessionId?: unknown } | null)?.sessionId;
    return typeof session === "string" && SESSION_ID_RE.test(session) ? [session] : [];
  });
}

/**
 * A plan's or the goals' proofs by step or by goal, each a list; `undefined` when the file is
 * not one the store reads.
 */
function proofLists(rel: string, text: string): readonly unknown[] | undefined {
  const yaml = rel === "goals.yaml" ? text : /^---\n([\s\S]*?)\n---\n?/.exec(text)?.[1];
  if (yaml === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = YAML.parse(yaml);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { goals, proofs } = parsed as { goals?: unknown; proofs?: unknown };
  if (rel !== "goals.yaml") return Object.values((proofs ?? {}) as object);
  return Array.isArray(goals)
    ? goals.map((goal) => (goal as { proofs?: unknown } | null)?.proofs)
    : undefined;
}

/** Whether a goal map is one: each of the store's goal ids with the id it has elsewhere. */
function isGoalMap(text: string): boolean {
  try {
    const map: unknown = JSON.parse(text);
    if (typeof map !== "object" || map === null || Array.isArray(map)) return false;
    return Object.entries(map).every(
      ([goal, id]) =>
        GOAL_ID_REGEX.test(goal) && typeof id === "string" && /^[\w-]{1,128}$/.test(id),
    );
  } catch {
    return false;
  }
}

/**
 * Which conversations left something in this spec's working memory. Reads only. What can't be
 * opened at all is {@link stateUnread}'s to count.
 *
 * First consumer: the erasure door's filter for a copy of a state directory, which leaves out
 * what any conversation left when it can't be told which of them used a person's profile.
 */
export function stateConversations(at: ContinuityErasureAt): StateConversations {
  const specDir = specDirOf(at);
  if (!existsSync(specDir)) return { sessions: [], unread: 0, isUnrecorded: false };
  const scopes = scopeDirs(specDir);
  const named = new Set<string>(scopes.sessions);
  let unread = 0;
  for (const dir of scopes.dirs) {
    const scope = join(specDir, dir);
    const writers = readWriters(scope);
    if (isWritersUntold(writers)) unread += 1;
    for (const id of allWriters(rowsOf(writers))) if (id !== UNNAMED_SESSION) named.add(id);
    // Each as the store writes it: nobody can say of another text whose it is.
    const focus = readText(scope, "focus.md") ?? "";
    const handoff = readText(scope, "handoff.md") ?? "";
    const goalMap = readText(scope, THREDZ_GOAL_MAP_FILE);
    if (!isMarked(focus, FOCUS_MARKER)) unread += 1;
    if (!isMarked(handoff, HANDOFF_MARKER)) unread += 1;
    if (goalMap !== undefined ? !isGoalMap(goalMap) : found(scope, THREDZ_GOAL_MAP_FILE)) {
      unread += 1;
    }
    for (const line of focus.split("\n")) {
      const session = REQ_LINE_REGEX.exec(line.trim())?.[4];
      if (session !== undefined) named.add(session);
    }
    const plans = found(scope, "plans");
    const files = plans?.stats.isDirectory() === true ? readdirSync(plans.real) : [];
    for (const rel of [
      "goals.yaml",
      ...files.filter((name) => PLAN_FILE_RE.test(name)).map((name) => join("plans", name)),
    ]) {
      const text = readText(scope, rel);
      const lists = text === undefined || text.trim() === "" ? [] : proofLists(rel, text);
      if (lists === undefined) unread += 1;
      for (const list of lists ?? []) for (const id of proofSessions(list)) named.add(id);
    }
    // The store writes a handoff out of the rest, in words: an id in it is one it names.
    for (const [id] of handoff.matchAll(SESSION_IDS_RE)) named.add(id);
  }
  return { sessions: [...named].sort(), unread, isUnrecorded: hasUnrecorded(specDir) };
}

/** Whether a file of this scope has nobody on record ({@link StateConversations.isUnrecorded}). */
function hasUnrecorded(scope: string): boolean {
  const rows = rowsOf(readWriters(scope));
  const now = currentWriters(rows);
  return filesInScope(scope).some((rel) => {
    const file = writtenFileOf(rel);
    if (file === undefined) return false;
    const wrote = file === "handoff" ? allWriters(rows) : now.get(file);
    return wrote === undefined || wrote.size === 0;
  });
}

const rowsOf = (read: WritersRead) => (read.state === "read" ? read.rows : []);

/** The store's files in one scope, by path in it, slash-separated: each that is there. */
function filesInScope(scope: string): readonly string[] {
  const plans = found(scope, "plans");
  const names = plans?.stats.isDirectory() === true ? readdirSync(plans.real).sort() : [];
  return [
    ...["focus.md", "goals.yaml", "handoff.md", THREDZ_GOAL_MAP_FILE].filter(
      (name) => found(scope, name) !== undefined,
    ),
    ...names.filter((name) => PLAN_FILE_RE.test(name)).map((name) => `plans/${name}`),
  ];
}

/** Which files of one scope `wrote` picks, by who wrote each as it is now. */
function writtenInScope(scope: string, wrote: (session: string) => boolean): readonly string[] {
  const rows = rowsOf(readWriters(scope));
  const now = currentWriters(rows);
  const there = filesInScope(scope);
  const own = there.filter((rel) => {
    const file = writtenFileOf(rel);
    return file !== undefined && [...(now.get(file) ?? [])].some(wrote);
  });
  const going = new Set(own);
  // The ids in it are those of the goals that go.
  if (going.has("goals.yaml")) going.add(THREDZ_GOAL_MAP_FILE);
  // It is rendered out of the rest, as the rest was when it was written.
  if (going.size > 0 || [...allWriters(rows)].some(wrote)) going.add("handoff.md");
  return there.filter((rel) => going.has(rel));
}

/**
 * The files of this spec's working memory that one of these conversations wrote, relative to
 * the spec's directory, sorted: focus, a plan or the goals when the record names one of them
 * for the file as it is now, the goals with their map of Thredz ids, and a scope's handoff with
 * any of its files, or when the record names one of them at all. With `unnamed`, a file that a
 * run wrote without saying which conversation it was counts as theirs. A file the record says
 * nothing of is none of them. The state of a conversation in `sessions` itself is
 * {@link purgeSessions}' to take whole. Reads only.
 */
export function stateWrittenBy(
  at: ContinuityErasureAt,
  sessions: readonly string[],
  options: { readonly unnamed: boolean },
): readonly string[] {
  const specDir = specDirOf(at);
  if (!existsSync(specDir)) return [];
  const wanted = new Set(sessions);
  const wrote = (id: string) => wanted.has(id) || (options.unnamed && id === UNNAMED_SESSION);
  return scopeDirs(specDir)
    .dirs.filter((dir) => !wanted.has(dir.slice("sessions/".length)))
    .flatMap((dir) => {
      const under = dir === "" ? "" : `${dir.split("\\").join("/")}/`;
      return writtenInScope(join(specDir, dir), wrote).map((rel) => `${under}${rel}`);
    })
    .sort();
}

/** Remove what {@link stateWrittenBy} names, each scope under its lock. Answers how many files. */
export async function purgeWrittenState(
  at: ContinuityErasureAt,
  sessions: readonly string[],
  grant: ErasureGrant,
  options: { readonly unnamed: boolean },
): Promise<number> {
  assertCovers(at, sessions, grant);
  const specDir = specDirOf(at);
  const scopeOf = (rel: string): string => /^sessions\/[^/]+/.exec(rel)?.[0] ?? "";
  let removed = 0;
  for (const scope of new Set(stateWrittenBy(at, sessions, options).map(scopeOf))) {
    await withLock(join(specDir, scope, ".lock"), async () => {
      for (const rel of stateWrittenBy(at, sessions, options)) {
        if (scopeOf(rel) !== scope) continue;
        const file = found(specDir, rel);
        if (file === undefined) continue;
        if (!file.stats.isFile()) {
          throw new ContinuityStoreError(
            `continuity-store: refusing to erase ${rel}: it is not a regular file`,
          );
        }
        unlinkSync(file.real);
        removed += 1;
      }
    });
  }
  return removed;
}

/** Refuse a grant that is not for this store, or does not name each of these conversations. */
function assertCovers(at: ContinuityErasureAt, ids: readonly string[], grant: ErasureGrant): void {
  const root = resolve(at.rootDir);
  const targets = erasureTargets(grant, {
    store: "continuity",
    spec: at.specName,
    sameRoot: (given) => sameDir(given, root),
  });
  if (targets === undefined) {
    throw new ContinuityStoreError(
      "continuity-store: this erasure does not cover this spec's working memory",
    );
  }
  for (const id of ids) {
    if (!SESSION_ID_RE.test(id) || !targets.has(id)) {
      throw new ContinuityStoreError(
        "continuity-store: this erasure does not name every conversation it was given",
      );
    }
  }
}

/** Remove what these conversations left in this spec's working memory. */
export async function purgeSessions(
  at: ContinuityErasureAt,
  ids: readonly string[],
  grant: ErasureGrant,
): Promise<ContinuityErasure> {
  assertCovers(at, ids, grant);
  const specDir = specDirOf(at);
  const wanted = new Set(ids);
  // The spec's directory may itself be a link (state kept on another disk); what is
  // contained is everything below it.
  if (wanted.size === 0 || !existsSync(specDir)) {
    return { sessions: 0, requirements: 0, proofs: 0 };
  }
  let sessions = 0;
  for (const id of wanted) {
    if (removeDirectory(specDir, join("sessions", id))) sessions += 1;
  }
  let requirements = 0;
  let proofs = 0;
  for (const dir of scopeDirs(specDir).dirs) {
    const scopeDir = join(specDir, dir);
    const before = scopeEdits(scopeDir, wanted);
    if (before.files.length === 0 && !before.handoff) continue;
    await withLock(join(scopeDir, ".lock"), async () => {
      const edits = scopeEdits(scopeDir, wanted);
      for (const { rel, text } of edits.files) write(scopeDir, rel, text);
      if (edits.handoff) {
        const handoff = found(scopeDir, "handoff.md");
        if (handoff?.stats.isFile() === true) unlinkSync(handoff.real);
      }
      requirements += edits.requirements;
      proofs += edits.proofs;
    });
  }
  return { sessions, requirements, proofs };
}
