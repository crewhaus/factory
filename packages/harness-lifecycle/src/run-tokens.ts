/**
 * A daemon's run bearer secrets, a harness's people records and what the conversations that
 * used a person's profile left in files of their own, and what a copy of a state directory
 * keeps of them: nothing, unless the person who makes it includes them. `crewhaus state
 * backup` uses it on the files it staged, and `crewhaus retire` on the state it archived. What
 * such a conversation saved among a store's other items is `@crewhaus/knowledge-index/erasure`'s
 * `leaveOutConversations` to leave out; which places a copy may keep is `./copy-places`.
 * The copies its rehearsals ran in are never kept.
 */
import { lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SESSION_ID_RE, classifyRunId } from "@crewhaus/control-contract";
import {
  PEOPLE_MARKER,
  REHEARSAL_COPIES_DIR,
  type SessionFoldersFound,
  type TouchedAnswer,
  holdsPeopleRecords,
  isLeftBehind,
  readTouchedSessions,
  sessionFoldersWithin,
  sessionOfFile,
  summaryFoldersWithin,
  touchedUndetermined,
} from "@crewhaus/control-records";
import { type ReviewQueueEntry, quotedConversationOf } from "@crewhaus/feedback-distill";
import { callsLeftOut, leaveOutCalls } from "./copy-calls";
import { outOfPlaceIn, storeBases } from "./copy-places";
import {
  addAll,
  entryAt,
  filesBelow,
  namesIn,
  realDirChain,
  realOr,
  stateDirectoryAt,
  within,
} from "./state-directory";

export { COPY_FILTERED_PLACES } from "./copy-places";
export { type StateDirectoryCode, StateDirectoryError } from "./state-directory";
export { REHEARSAL_COPIES_DIR };

/**
 * A daemon's run bearer secrets, relative to the state directory. A daemon
 * makes each again at every start, so a restore loses nothing without them.
 */
export const RUN_TOKEN_FILES: readonly string[] = [
  "run/control-token",
  "run/gateway-jwt-secret",
  "run/mcp-token",
];

/**
 * Remove {@link RUN_TOKEN_FILES} from a state directory that is no longer
 * live (the copy `crewhaus retire` and the `HarnessRetire` tool keep in the
 * archive), so it holds no run token. A daemon makes each again at start.
 * Only a file under a real `run/` directory is removed (a link is removed,
 * never followed). Returns the removed paths, sorted. Throws a
 * `StateDirectoryError` when `stateDir` is itself a link, or no directory.
 */
export function removeRunTokens(stateDir: string): string[] {
  if (!stateDirectoryAt(stateDir)) return [];
  const removed: string[] = [];
  for (const rel of RUN_TOKEN_FILES) {
    const parent = join(stateDir, dirname(rel));
    const path = join(stateDir, rel);
    try {
      if (!lstatSync(parent).isDirectory()) continue;
      const st = lstatSync(path);
      if (!st.isFile() && !st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    rmSync(path, { force: true });
    removed.push(rel);
  }
  return removed.sort();
}

/**
 * Remove {@link REHEARSAL_COPIES_DIR} from a state directory that is no longer live. A link,
 * at its name or below it, is removed and never followed. Returns the names it held, sorted.
 *
 * First consumers: `crewhaus retire` and the `HarnessRetire` tool.
 */
export function removeRehearsalCopies(stateDir: string): string[] {
  const at = join(stateDir, REHEARSAL_COPIES_DIR);
  let names: string[];
  try {
    names = lstatSync(at).isDirectory() ? readdirSync(at).sort() : [REHEARSAL_COPIES_DIR];
  } catch {
    return [];
  }
  rmSync(at, { recursive: true, force: true });
  return names;
}

/**
 * The state directory's people records, relative to it: which conversations used a
 * person's profile, and the suggestions sealed to a person. Every file under each is left
 * out of a backup and of the state a retire keeps, unless the person includes them.
 */
export const PEOPLE_ARTIFACT_DIRS: readonly string[] = ["run/control/people"];

/** The state directory's people files outside those: the mark in its session folder. */
export const PEOPLE_ARTIFACT_FILES: readonly string[] = [`sessions/${PEOPLE_MARKER}`];

/**
 * What was printed while such a conversation ran, and what rehearsals showed: whoever's words
 * those are, a rehearsal reads the files the harness's conversations wrote.
 */
const CAPTURED_OUTPUT_DIRS: readonly string[] = ["run/logs", "run/rehearsals", "logs"];
/** The inputs runs were started with, one file a run. */
const RUN_INPUTS_DIR = "run/control/inputs";

/** The files that hold the input a run was started with, relative to the state directory. */
const inputFilesFor = (run: string): readonly string[] => [
  `${RUN_INPUTS_DIR}/${run}.json`,
  `${RUN_INPUTS_DIR}/${run}.txt`,
];

/**
 * The input files of a touched conversation's runs and of the runs that started them,
 * relative to the state directory, whether or not they are there: a job's input is kept under
 * its root run, whose own loop is another run. `runs` and `startedBy` are control-records'
 * `TouchedSessions`.
 *
 * First consumer: {@link peopleArtifactsIn}.
 */
export function inputFilesOf(read: {
  readonly runs: readonly string[];
  readonly startedBy?: readonly string[];
}): readonly string[] {
  return [...read.runs, ...(read.startedBy ?? [])].flatMap(inputFilesFor);
}

/**
 * Every folder a harness's session logs are in (session-store `harnessSessionRoots`), or
 * that they can't all be read: `"unreadable"`, never left out, which means the usual folder.
 */
export type SessionFolders = readonly string[] | "unreadable";

/**
 * Which conversations a copy of a state directory leaves out, and their runs: what
 * {@link touchedForCopy} asks of the live harness once, and every step on the copy goes by.
 */
export type CopyAnswer = TouchedAnswer & {
  readonly runs: readonly string[];
  /** The runs that started one of them, all the way back. */
  readonly startedBy: readonly string[];
  /**
   * Those of `sessions` whose own record of their runs can't be read whole. A run of one may
   * have left files under its id alone, so any there is leaves the answer `undetermined`.
   */
  readonly untold?: readonly string[];
};

const NOTHING_USED: CopyAnswer = {
  sessions: new Set(),
  undetermined: false,
  runs: [],
  startedBy: [],
};

/** Whether a copy goes by its filters: there is such a conversation, or it can't be told. */
export function leavesOut(touched: TouchedAnswer): boolean {
  return touched.undetermined || touched.sessions.size > 0;
}

/** Whether {@link PEOPLE_MARKER} is in a folder that can be listed. */
function isMarked(folder: string): boolean {
  try {
    return readdirSync(folder).includes(PEOPLE_MARKER);
  } catch {
    return false;
  }
}

/**
 * Whether a harness whose state directory is `stateDir` holds people records, as a copy asks:
 * its people directory is there, or a folder of logs that can be listed is marked. `marks` are
 * folders asked beside those inside it, and `found` what a walk through it already said. One
 * that can't be listed says nothing by itself.
 *
 * First consumers: {@link touchedForCopy}, and `HarnessRetire`, which leaves such a harness to
 * a person.
 */
export function stateHoldsPeople(
  stateDir: string,
  marks: readonly string[] = [],
  found: SessionFoldersFound | undefined = undefined,
): boolean {
  if (!stateDirectoryAt(stateDir)) return false;
  return (
    holdsPeopleRecords(stateDir, { layout: "state", sessionRoot: [] }) ||
    (found ?? sessionFoldersWithin(stateDir)).marked ||
    [join(stateDir, "sessions"), ...marks].some(isMarked)
  );
}

/**
 * Which conversations of the live harness at `stateDir` used a person's profile, for a copy
 * of it. Asked before the copy is made, or the state moves: a copy says less of where its logs
 * were. A conversation whose log is gone is known by its saved summary, the harness's own and
 * each customer's. The folders of logs are those inside `stateDir`, found by what is in them, and
 * `sessionRoots`, where the harness's settings put them; `marks` are folders to ask for the
 * people mark as well, however they are reached.
 *
 * A harness that holds no people records ({@link stateHoldsPeople}) has none, whatever else
 * can't be opened. On one that does, a folder that can't be listed, `"unreadable"` and records
 * that can't be read whole leave it `undetermined`, with those that were found. Reads only.
 * Throws a `StateDirectoryError` when `stateDir` is itself a link, or no directory.
 */
export function touchedForCopy(
  stateDir: string,
  options: { readonly sessionRoots?: SessionFolders; readonly marks?: readonly string[] } = {},
): CopyAnswer {
  if (!stateDirectoryAt(stateDir)) return NOTHING_USED;
  const found = sessionFoldersWithin(stateDir);
  if (!stateHoldsPeople(stateDir, options.marks, found)) return NOTHING_USED;
  const { sessionRoots } = options;
  const named = typeof sessionRoots === "object" ? sessionRoots : [];
  // Each folder once, by its real path: a folder may have two names.
  const roots = new Map<string, string>();
  const usual = ["sessions", ...storeBases(stateDir).map((base) => `${base}sessions`)];
  for (const root of [
    ...[...found.folders, ...usual].map((rel) => join(stateDir, rel)),
    ...named,
  ]) {
    roots.set(realOr(root), root);
  }
  const read = readTouchedSessions(stateDir, {
    layout: "state",
    sessionRoot: [...roots.values()],
    summaries: () => summaryFoldersWithin(stateDir, found),
    // A copy reads every file of the state anyway, so how much there is decides nothing here.
    summariesMaxBytes: Number.POSITIVE_INFINITY,
  });
  const { untold = [] } = read;
  return {
    sessions: new Set([...read.sessions, ...untold].filter((id) => SESSION_ID_RE.test(id))),
    undetermined:
      touchedUndetermined(read) || sessionRoots === "unreadable" || found.closed.length > 0,
    runs: read.runs,
    startedBy: read.startedBy ?? [],
    ...(untold.length > 0 ? { untold } : {}),
  };
}

/** What {@link peopleArtifactsIn} found in a state directory: a {@link CopyAnswer}, and the files. */
export type PeopleArtifacts = CopyAnswer & {
  /** Every people file, relative to the state directory, sorted. */
  readonly files: readonly string[];
  /** The places among them that nothing filters and nobody vouches for, sorted. */
  readonly unplaced: readonly string[];
  /** The incident folders among them that don't say whose they are, sorted. */
  readonly unread: readonly string[];
  /**
   * Locks and what a system leaves in a folder, sorted, not among `files`: a copy that leaves
   * these conversations out needs none of them, whatever they hold.
   */
  readonly leftBehind: readonly string[];
};

/**
 * Every file of a state directory that a copy leaves out for `touched`: each file under
 * {@link PEOPLE_ARTIFACT_DIRS}, the people mark in each folder of session files, and, where a
 * conversation used a person's profile, each file of its own: its session files and summary in
 * whatever folder they are, its proof bundles, its runs' spilled tool results and inputs, and
 * the incidents that name it. The output captured from the harness's runs and what rehearsals
 * showed go with them, and
 * every place that is on neither list of `./copy-places`, whole (`unplaced`). A file named for
 * a conversation or a run is decided as that one's; then a lock, or what a system left in a
 * folder, goes without being one of them (`leftBehind`). When it can't be
 * told which conversations did, every conversation's files. A customer's
 * (`tenants/<customer>/`) are among them. A link is listed, never followed. Reads only. Throws
 * a `StateDirectoryError` when `stateDir` is itself a link, or no directory; nothing there is
 * no people file.
 *
 * `stateDir` may be the live directory or the copy: the answer is the live harness's, asked
 * once ({@link touchedForCopy}).
 */
export function peopleArtifactsIn(
  stateDir: string,
  touched: CopyAnswer = touchedForCopy(stateDir),
): PeopleArtifacts {
  const { sessions, undetermined, runs, startedBy, untold = [] } = touched;
  const answer = {
    sessions,
    undetermined,
    runs,
    startedBy,
    ...(untold.length > 0 ? { untold } : {}),
  };
  const nothing = { unplaced: [], unread: [], leftBehind: [] };
  if (!stateDirectoryAt(stateDir)) return { ...answer, ...nothing, files: [] };
  const out: string[] = [];
  for (const dir of PEOPLE_ARTIFACT_DIRS) {
    // A link at the directory's own name is listed, so it is removed, never followed.
    if (realDirChain(stateDir, dirname(dir))) addAll(stateDir, dir, out);
  }
  const { folders } = sessionFoldersWithin(stateDir);
  for (const folder of folders) {
    if (namesIn(stateDir, folder).includes(PEOPLE_MARKER)) {
      addAll(stateDir, within(folder, PEOPLE_MARKER), out);
    }
  }
  if (!leavesOut(touched)) {
    return { ...answer, ...nothing, files: [...new Set(out)].sort() };
  }
  const goes = (session: string | undefined): boolean =>
    session !== undefined && (undetermined || sessions.has(session));
  const theirRuns = new Set(runs);
  const listed = outOfPlaceIn(stateDir, folders);
  const unplaced = [...listed.unplaced];
  const leftBehind = [...listed.leftBehind];
  const unread: string[] = [];
  const isRun = (run: string): boolean => classifyRunId(run).family !== "unknown";
  /** Whether a lock or the like is at `rel`: it goes, as the conversation's or run's it names. */
  const isNoRecord = (rel: string, name: string): boolean => {
    if (!isLeftBehind(name) || entryAt(join(stateDir, rel))?.isFile() !== true) return false;
    const run = name.slice(0, Math.max(0, name.indexOf(".")));
    const isTheirs =
      goes(sessionOfFile(name)) || theirRuns.has(run) || (undetermined && isRun(run));
    if (isTheirs) addAll(stateDir, rel, out);
    else leftBehind.push(rel);
    return true;
  };
  /** Decide each entry of a folder: it goes, it stays, or nobody can say whose it is. */
  const each = (folder: string, decide: (name: string) => boolean | undefined): void => {
    for (const name of namesIn(stateDir, folder)) {
      const rel = within(folder, name);
      if (isNoRecord(rel, name)) continue;
      const verdict = decide(name);
      if (verdict === undefined) unplaced.push(rel);
      if (verdict === true) addAll(stateDir, rel, out);
    }
  };
  for (const folder of folders) {
    each(folder, (name) => {
      // Who decided what is ids and codes; without knowing whose, it goes as well.
      if (name === "approvals.d") return undetermined;
      return goes(sessionOfFile(name));
    });
  }
  for (const base of storeBases(stateDir)) {
    for (const spec of namesIn(stateDir, `${base}proofs`)) {
      if (isNoRecord(`${base}proofs/${spec}`, spec)) continue;
      if (entryAt(join(stateDir, `${base}proofs`, spec))?.isDirectory() !== true) {
        unplaced.push(`${base}proofs/${spec}`);
        continue;
      }
      each(`${base}proofs/${spec}`, (name) => (SESSION_ID_RE.test(name) ? goes(name) : undefined));
    }
    each(`${base}tool-results`, (run) =>
      isRun(run) ? undetermined || theirRuns.has(run) : undefined,
    );
    each(`${base}incidents`, (name) => {
      const about = incidentOf(join(stateDir, `${base}incidents`, name));
      if (about === undefined) unread.push(`${base}incidents/${name}`);
      return (
        about === undefined || undetermined || about.some((id) => goes(id) || theirRuns.has(id))
      );
    });
  }
  const inputs = new Set(inputFilesOf(touched));
  each(RUN_INPUTS_DIR, (name) => {
    if (!isRun(name.replace(/\.(?:json|txt)$/, ""))) return undefined;
    return undetermined || inputs.has(`${RUN_INPUTS_DIR}/${name}`);
  });
  for (const base of storeBases(stateDir)) {
    for (const dir of CAPTURED_OUTPUT_DIRS) filesBelow(stateDir, `${base}${dir}`, out);
  }
  for (const rel of unplaced) addAll(stateDir, rel, out);
  const files = new Set(out);
  return {
    ...answer,
    files: [...files].sort(),
    unplaced: [...new Set(unplaced)].sort(),
    unread: unread.sort(),
    leftBehind: [...new Set(leftBehind)].filter((rel) => !files.has(rel)).sort(),
  };
}

/** The most of an incident's own record that is read. */
const INCIDENT_MAX_BYTES = 1024 * 1024;

/**
 * The conversation and the run an incident's folder names, by the record the runtime wrote or
 * the one of a collected bundle; `undefined` when neither says one, or one can't be read.
 */
function incidentOf(folder: string): readonly string[] | undefined {
  if (entryAt(folder)?.isDirectory() !== true) return undefined;
  const named: string[] = [];
  for (const name of ["incident.json", "bundle.json"]) {
    const at = join(folder, name);
    const st = entryAt(at);
    if (st === undefined) continue;
    if (!st.isFile() || st.size > INCIDENT_MAX_BYTES) return undefined;
    try {
      const { sessionId, runId } = JSON.parse(readFileSync(at, "utf8")) as Record<string, unknown>;
      if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return undefined;
      named.push(sessionId, ...(typeof runId === "string" ? [runId] : []));
    } catch {
      return undefined;
    }
  }
  return named.length > 0 ? named : undefined;
}

/** Every people file in a state directory, relative to it, sorted ({@link peopleArtifactsIn}). */
export function peopleArtifactsOf(stateDir: string): string[] {
  return [...peopleArtifactsIn(stateDir).files];
}

/** The kinds of record file whose lines each name a conversation in their own way. */
export type ConversationLines = "approvals" | "feedback" | "review";

/**
 * The conversation a line is about: `undefined` for none, `{}` for one it does not name. A
 * rating, a comment, a correction and a joins line name it in `sessionId`, and so does an
 * approval request, which is always about one; a review entry in what it quotes.
 */
function conversationOf(
  kind: ConversationLines,
  value: unknown,
): { readonly session?: string } | undefined {
  if (typeof value !== "object" || value === null) return kind === "approvals" ? {} : undefined;
  if (kind === "review") return quotedConversationOf(value as ReviewQueueEntry);
  const session = (value as { sessionId?: unknown }).sessionId;
  if (typeof session === "string") return { session };
  return kind === "approvals" ? {} : undefined;
}

/**
 * A record file's text without the lines about a conversation that used a person's profile:
 * the approval requests of a session folder, the ratings and joins under `feedback/`, or the
 * review queue. When which ones did can't be told, without every line about a conversation. A
 * line that is about a conversation it does not name goes with them, and so does one that does
 * not parse, since nobody can say whose it is. Every other line is kept as it was written.
 * `leftOut` counts the lines that went, and `damaged` those of them that do not parse.
 *
 * First consumer: the copies of a state directory.
 */
export function withoutConversationLines(
  kind: ConversationLines,
  text: string,
  touched: TouchedAnswer,
): { readonly text: string; readonly leftOut: number; readonly damaged: number } {
  if (!leavesOut(touched)) return { text, leftOut: 0, damaged: 0 };
  let damaged = 0;
  // Each with the end it has, so that the next line written to the file starts on its own.
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const kept = lines.filter((line) => {
    if (line.trim() === "") return true;
    let about: ReturnType<typeof conversationOf>;
    try {
      about = conversationOf(kind, JSON.parse(line));
    } catch {
      damaged += 1;
      return false;
    }
    if (about === undefined) return true;
    if (about.session === undefined || touched.undetermined) return false;
    return !touched.sessions.has(about.session);
  });
  const leftOut = lines.length - kept.length;
  return { text: leftOut === 0 ? text : kept.join(""), leftOut, damaged };
}

/** One record file of a state directory whose lines name conversations. */
type LineFile = {
  readonly rel: string;
  readonly kind: ConversationLines;
  readonly field: "approvals" | "ratings" | "reviews";
};

/** Every such file: in each folder of session files, and in the stores of each customer too. */
function lineFilesIn(stateDir: string): readonly LineFile[] {
  const named = (folder: string, ending: string) =>
    namesIn(stateDir, folder)
      .filter((name) => name.endsWith(ending) && !isLeftBehind(name))
      .map((name) => within(folder, name));
  const approvals = sessionFoldersWithin(stateDir).folders.flatMap((folder) =>
    named(folder, "approvals.jsonl").filter((rel) => rel === within(folder, "approvals.jsonl")),
  );
  const [ratings, reviews] = [["feedback", "feedback/joins"], ["review"]].map((folders) =>
    storeBases(stateDir).flatMap((base) =>
      folders.flatMap((folder) => named(`${base}${folder}`, ".jsonl")),
    ),
  ) as [string[], string[]];
  return [
    ...approvals.map((rel) => ({ rel, kind: "approvals", field: "approvals" }) as const),
    ...ratings.map((rel) => ({ rel, kind: "feedback", field: "ratings" }) as const),
    ...reviews.map((rel) => ({ rel, kind: "review", field: "reviews" }) as const),
  ];
}

/**
 * What is left of one of them; `undefined` when it is no file of its own, or can't be read.
 * Read a byte a character, so that a line which is kept keeps every byte it had; what a line
 * is about is said in plain ids, which read the same.
 */
function filtered(stateDir: string, { rel, kind }: LineFile, touched: TouchedAnswer) {
  const at = join(stateDir, rel);
  if (entryAt(at)?.isFile() !== true) return undefined;
  try {
    return withoutConversationLines(kind, readFileSync(at, "latin1"), touched);
  } catch {
    return undefined;
  }
}

/** What {@link leaveOutConversationLines} left out of a copy. */
export type LeftOutLines = {
  /** Approval requests, with the tool input each held. */
  readonly approvals: number;
  /** Ratings, comments, corrections, and the records that join a reply to its conversation. */
  readonly ratings: number;
  readonly reviews: number;
  /** Standing rules that name a call of theirs, and requests for one. */
  readonly rules: number;
  /** Questions of theirs that a start was given. */
  readonly questions: number;
  /** Drafts of the spec that a run left, whoever it was. */
  readonly drafts: number;
  /** The files in which lines went that nobody could read, and any that went whole, sorted. */
  readonly damaged: readonly string[];
};

/**
 * Take the lines about these conversations out of a state directory that is a copy: their
 * approval requests in whatever folder of session files, their ratings and joins, their
 * review entries ({@link withoutConversationLines}), the standing rules and starts that hold a
 * call or a question of theirs, and the drafts of the spec that runs left ({@link callsLeftOut}).
 * A file that can't be read goes whole. `live` is the state directory the copy was made of, for
 * a copy whose harness is still there: which rules those are is asked of it too.
 * With `unreadPart: "refuse"`, for a copy that is the only one left, it throws at such a file,
 * and at one with a line nobody can read, before it writes. Never for a live one: a writer
 * could append meanwhile. Throws a `StateDirectoryError` when `stateCopy` is a link, or no
 * directory.
 *
 * First consumers: `crewhaus state backup` and `crewhaus retire`.
 */
export function leaveOutConversationLines(
  stateCopy: string,
  touched: TouchedAnswer,
  options: { readonly unreadPart?: "leave-out" | "refuse"; readonly live?: string } = {},
): LeftOutLines {
  const count = { approvals: 0, ratings: 0, reviews: 0 };
  const damaged: string[] = [];
  if (!stateDirectoryAt(stateCopy) || !leavesOut(touched)) {
    return { ...count, rules: 0, questions: 0, drafts: 0, damaged };
  }
  const files = lineFilesIn(stateCopy);
  // While the approval requests are all there: they say whose call a rule names.
  const calls = callsLeftOut(stateCopy, touched, options.live);
  const [unreadable] = options.unreadPart === "refuse" ? calls.damaged : [];
  if (unreadable !== undefined) throw new Error(`${unreadable} could not be read`);
  for (const { rel, damaged: lines } of options.unreadPart === "refuse"
    ? files.map((file) => ({ ...file, damaged: filtered(stateCopy, file, touched)?.damaged ?? 1 }))
    : []) {
    if (lines > 0) throw new Error(`${rel} could not be read`);
  }
  for (const file of files) {
    const left = filtered(stateCopy, file, touched);
    const at = join(stateCopy, file.rel);
    if (left === undefined) rmSync(at, { recursive: true, force: true });
    else if (left.leftOut > 0) {
      writeFileSync(at, left.text, { mode: 0o600, encoding: "latin1" });
      count[file.field] += left.leftOut;
    }
    if (left === undefined || left.damaged > 0) damaged.push(file.rel);
  }
  leaveOutCalls(stateCopy, calls);
  const { rules, questions, drafts } = calls;
  return { ...count, rules, questions, drafts, damaged: [...damaged, ...calls.damaged].sort() };
}

/**
 * What a copy without these conversations could not decide about, sorted: the places on
 * neither list, incidents and lines that don't say whose they are, and files and folders that
 * can't be read. Where it is empty, leaving them out takes nothing else. What the knowledge
 * stores hold of that kind is `@crewhaus/knowledge-index/erasure`'s `unreadForConversations`
 * to say. Reads only.
 *
 * First consumer: `crewhaus retire`, whose archive is the only copy left: it asks before the
 * state moves.
 */
export function undecidedIn(stateDir: string, touched: CopyAnswer): readonly string[] {
  if (!leavesOut(touched) || !stateDirectoryAt(stateDir)) return [];
  const { unplaced, unread } = peopleArtifactsIn(stateDir, touched);
  const damaged = lineFilesIn(stateDir)
    .filter((file) => (filtered(stateDir, file, touched)?.damaged ?? 1) > 0)
    .map(({ rel }) => rel);
  damaged.push(...callsLeftOut(stateDir, touched).damaged);
  const { closed } = sessionFoldersWithin(stateDir);
  return [...new Set([...unplaced, ...unread, ...damaged, ...closed])].sort();
}

/**
 * Remove every file {@link peopleArtifactsIn} names from a state directory that is no
 * longer live (the copy `crewhaus retire` keeps in the archive), and the people directories
 * it emptied. A link is removed, never followed; a linked parent is never descended. `found`
 * is the answer to go by, for a caller that has asked already. What it names as `leftBehind`
 * goes too. Returns the removed people files, sorted. Throws a `StateDirectoryError` when `stateDir` is itself a link, or no directory.
 */
export function removePeopleArtifacts(
  stateDir: string,
  found: PeopleArtifacts = peopleArtifactsIn(stateDir),
): string[] {
  if (!stateDirectoryAt(stateDir)) return [];
  const removed = [...found.files];
  for (const rel of [...removed, ...found.leftBehind]) rmSync(join(stateDir, rel), { force: true });
  for (const dir of PEOPLE_ARTIFACT_DIRS) {
    if (realDirChain(stateDir, dir)) rmSync(join(stateDir, dir), { recursive: true, force: true });
  }
  return removed;
}
