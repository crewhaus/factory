/**
 * Which conversations of a harness used a person's profile, asked in each folder it keeps
 * session files in.
 *
 * Reads only: it follows no link inside a state directory and opens no file but the ones
 * {@link readTouchedSessions} opens, and a log it is asked about by name.
 */
import { existsSync, lstatSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  type TouchedAnswer,
  type TouchedLayout,
  holdsPeopleRecords,
  readTouchedSessions,
  realOr,
  scanLog,
  touchedAnswerOf,
} from "./people";
import {
  isBesideLogs,
  isSessionId,
  sessionFoldersWithin,
  summaryFoldersWithin,
} from "./session-folders";

/**
 * Which conversations of the harness at `root` a reader leaves out: asked in each folder
 * of `named`, where the caller knows logs to be, and in each folder of its state that holds
 * session files, and of the saved summaries there. One conversation that can't be placed is left
 * out by itself ({@link touchedAnswerOf}). A folder of its state that can't be listed leaves
 * all of it untold where the harness holds people records. `layout` is {@link readTouchedSessions}'s. Reads only.
 *
 * First consumers: the learning verbs, `knowledge sync --push`, the summaries of conversations,
 * and {@link touchedForLogsIn}.
 */
export function touchedInHarness(
  root: string,
  named: readonly string[],
  layout: TouchedLayout = "harness",
): TouchedAnswer {
  const { state, found, sessionRoot } = foldersOf(root, named, layout);
  // The records are read where the state is, also when that is kept elsewhere and linked to.
  const summaries = () => summaryFoldersWithin(state, found);
  const at = { layout: "state", sessionRoot, summaries } as const;
  const told = touchedAnswerOf(readTouchedSessions(state, at));
  const closed = found.closed.length > 0 && holdsPeopleRecords(state, at);
  return { ...told, undetermined: told.undetermined || closed };
}

/** The state directory of the harness at `root`, and each folder that holds session files of it. */
function foldersOf(root: string, named: readonly string[], layout: TouchedLayout) {
  const state = realOr(layout === "state" ? root : join(root, ".crewhaus"));
  const found = sessionFoldersWithin(state);
  // Each folder once, by its real path: a folder may have two names.
  const roots = new Map<string, string>();
  for (const folder of [...named, ...found.folders.map((rel) => join(state, rel))]) {
    const real = realOr(folder);
    if (!roots.has(real)) roots.set(real, folder);
  }
  return { state, found, sessionRoot: [...roots.values()] };
}

/**
 * Whether the harness at `root` holds people records, asked in the folders
 * {@link touchedInHarness} asks. Opens no file.
 *
 * First consumers: the readers that go by {@link ownFilesLeaveOut}, for a log that can't be
 * read whole.
 */
export function peopleHeldInHarness(
  root: string,
  named: readonly string[],
  layout: TouchedLayout = "harness",
): boolean {
  const { state, sessionRoot } = foldersOf(root, named, layout);
  return holdsPeopleRecords(state, { layout: "state", sessionRoot });
}

/** The harness whose `.crewhaus` a path is in, by the path alone. */
function harnessOver(path: string): string | undefined {
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    if (basename(at) === ".crewhaus") return dirname(at);
  }
  return undefined;
}

/**
 * Which conversations a tool that learns from the logs in `folder` leaves out. They are the
 * harness's whose `.crewhaus` the folder is in, and otherwise the one's that runs in
 * `workDir`, whose own setting for its logs (`CREWHAUS_SESSION_DIR` in `env`) is asked too.
 * Reads only.
 *
 * First consumers: `DatasetMine`, `EvalCoverage` and `SpecAdvise`.
 */
export function touchedForLogsIn(
  folder: string,
  workDir: string,
  env: Readonly<Record<string, string | undefined>>,
): TouchedAnswer {
  const { harness, named } = harnessOfLogs(folder, workDir, env);
  return touchedInHarness(harness, named);
}

/** The harness {@link touchedForLogsIn} asks, and the folders it knows its logs to be in. */
function harnessOfLogs(
  folder: string,
  workDir: string,
  env: Readonly<Record<string, string | undefined>>,
): { readonly harness: string; readonly named: readonly string[] } {
  const at = resolve(workDir, folder);
  const own = realOr(workDir);
  const harness = harnessOver(at) ?? harnessOver(realOr(at)) ?? own;
  const setting = realOr(harness) === own ? env["CREWHAUS_SESSION_DIR"]?.trim() : undefined;
  const set = setting === undefined || setting === "" ? undefined : resolve(workDir, setting);
  const named = [
    at,
    join(harness, ".crewhaus", "sessions"),
    ...(set !== undefined && existsSync(set) ? [set] : []),
  ];
  return { harness, named };
}

/** What a tool's call says of the conversation it was made in, as the runtime hands it over. */
type ToolCaller = {
  readonly runContext?: { readonly sessionId: string };
  readonly bridge?: unknown;
};

/**
 * Why a tool writes nothing for the conversation that calls it, where what it keeps of the
 * caller's own words outlives the conversation, is copied and is learned from: that one used a
 * person's profile, or was started by one that did, or that can't be told. `undefined` when it
 * may write. It is asked of the harness that runs in `workDir`, as {@link touchedForLogsIn}
 * asks. Reads only.
 *
 * It decides for a store a call may keep outside the state directory (`registryDir`,
 * `experimentsDir`), for one it adds to there through a format of its own, and where the records
 * can't tell. For any other place in that directory the runtime's floor decides, whichever tool
 * writes (permission-engine's `notesKeptOut`), so no other tool has to ask this.
 *
 * First consumers: `DatasetPut`, `SpecPin`, `HooksManage`, `RouteControl` and
 * `ExperimentLedger`.
 */
export function callerLeftOut(
  caller: ToolCaller | undefined,
  workDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const people = touchedForLogsIn(join(".crewhaus", "sessions"), workDir, env);
  if (!people.undetermined && people.sessions.size === 0) return undefined;
  const bridge = caller?.bridge as ToolCaller | undefined;
  const session = (caller?.runContext ?? bridge?.runContext)?.sessionId;
  if (people.undetermined || session === undefined) {
    return "nothing was written: whether this conversation used a person's profile can't be told, and this would outlive it";
  }
  if (!leavesConversation(people, session)) return undefined;
  return "nothing was written: this conversation used a person's profile, or one that did may have started it, and this would outlive it";
}

/**
 * Whether a tool that learns leaves the conversation of a log named `<id>.jsonl` out, by what
 * {@link touchedForLogsIn} answers. Where any conversation used a profile, so is a log under a
 * name that is no conversation's: nobody can say whose it is. What a log or the trace beside
 * it says of itself is the tool's to ask ({@link logMaySayUse}), before it goes by either.
 *
 * First consumers: those of {@link touchedForLogsIn}, and {@link conversationsLeftOut}.
 */
export function leavesConversation(people: TouchedAnswer, id: string): boolean {
  if (people.undetermined || people.sessions.has(id)) return true;
  return people.sessions.size > 0 && !isSessionId(id);
}

/** The kinds that say a profile was used, as `@crewhaus/event-log` lists them for a log's writers. */
const USE_KINDS = ["people_projected", "people_context"] as const;

/**
 * An event's text as far as its own kind: only plain values stand before that, so the kind of
 * something inside it is never taken for it.
 */
const KIND_AT_START =
  /^\s*\{(?:\s*"(?!kind")[^"\\{}]*"\s*:\s*(?:"(?:[^"\\]|\\.)*"|[\d.eE+-]+|true|false|null)\s*,)*\s*"kind"\s*:\s*"[a-z][\w.:-]*"/i;

/** Where an event may start in a line: one that was cut off may have the next one's text on its end. */
const EVENT_START = /(?=\{\s*"(?:ts|kind)"\s*:)/;

/** What a line that does not parse may say of a use: it names one, or what it is can't be read. */
function saidByDamaged(line: string): "yes" | "no" | "untold" {
  if (USE_KINDS.some((kind) => line.includes(kind))) return "yes";
  return line.split(EVENT_START).every((part) => KIND_AT_START.test(part)) ? "no" : "untold";
}

/** Whether an event is one that says a profile was used. */
const isUse = (event: { readonly kind?: unknown } | null): boolean =>
  (USE_KINDS as readonly unknown[]).includes(event?.kind);

/**
 * Whether the file `name` in `folder`, a session log or the trace beside one, may say that a
 * person's profile was used. `"no"` only when it is not there, or was read to its end without
 * a line that says it. `"yes"` when a line does, or one that is damaged or cut off names a use.
 * `"untold"` when it can't be read whole: it is too large, a link, no regular file, can't be
 * opened, was changed while it was read, or has a damaged line, wherever it stands, whose kind
 * can't be read. Reads only, in parts, and follows no link at `name`.
 *
 * First consumers: {@link ownFilesLeaveOut}, and through it each reader that hands on what is
 * in session logs or learns from it.
 */
export function logMaySayUse(folder: string, name: string): "yes" | "no" | "untold" {
  let says = false;
  let isUntold = false;
  const damaged = (line: string): boolean => {
    const said = saidByDamaged(line);
    says ||= said === "yes";
    isUntold ||= said === "untold";
    return true;
  };
  // Every line is parsed: one that names no use may be damaged where it would.
  const read = scanLog(
    folder,
    name,
    [""],
    (event) => {
      says ||= isUse(event);
      return says;
    },
    damaged,
  );
  if (read.cutOff !== undefined) damaged(read.cutOff);
  if (says) return "yes";
  if (read.absent) return isAbsent(join(folder, name)) ? "no" : "untold";
  if (read.unread > 0 || read.truncated || read.file === undefined) return "untold";
  return isUntold ? "untold" : "no";
}

/** The text a reader took out of a log, asked as {@link logMaySayUse} asks the file. */
function textSaysUse(text: string): boolean {
  const names = (part: string): boolean => USE_KINDS.some((kind) => part.includes(kind));
  if (!names(text)) return false;
  return text.split("\n").some((line) => {
    if (!names(line)) return false;
    try {
      return isUse(JSON.parse(line) as { readonly kind?: unknown } | null);
    } catch {
      return true;
    }
  });
}

/** The name of a conversation by a file of it: its log, or the trace beside that. */
const conversationOf = (name: string): string => name.replace(/(?:\.events)?\.jsonl$/, "");

const filesOf = (id: string): readonly string[] => [`${id}.events.jsonl`, `${id}.jsonl`];

/**
 * {@link logMaySayUse}, and where `name` is a link, which a reader may follow, also of the file
 * it leads to and the one beside that: `"yes"` when one of them says it.
 */
function saidThroughLink(folder: string, name: string): "yes" | "no" | "untold" {
  const said = logMaySayUse(folder, name);
  if (said !== "untold") return said;
  const path = join(folder, name);
  const real = realOr(path);
  if (real === join(realOr(dirname(path)), basename(path))) return said;
  const behind = new Set([basename(real), ...filesOf(conversationOf(basename(real)))]);
  return [...behind].some((file) => logMaySayUse(dirname(real), file) === "yes") ? "yes" : said;
}

/** Whether nothing is at `path`; anything but a plain "not there" is no such answer. */
function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (cause) {
    return (cause as { code?: unknown } | null)?.code === "ENOENT";
  }
}

/**
 * Whether the files of conversation `id` in `folder`, its log and the trace beside it, put it
 * out of a reader's reach: `"used"` when either may say that a profile was used, one that is a
 * link by what it leads to, and
 * `"untold"` when one can't be read whole and the harness holds people records, as `held`
 * answers ({@link peopleHeldInHarness}). `undefined` when neither: where no profile was ever
 * used, a log that can't be read is the reader's own to give a reason for. Reads only.
 *
 * First consumers: {@link conversationsLeftOut}, the learning verbs, the summaries of
 * conversations and `crewhaus watchme`.
 */
export function ownFilesLeaveOut(
  folder: string,
  id: string,
  held: () => boolean,
): "used" | "untold" | undefined {
  const says = filesOf(id).map((name) => saidThroughLink(folder, name));
  if (says.includes("yes")) return "used";
  return says.includes("untold") && held() ? "untold" : undefined;
}

/**
 * Why a conversation is left out: which ones used a profile can't be told at all, this one
 * did or was started by one that did, one did and this log's name is no conversation's, or its
 * log can't be read whole.
 */
export type LeftOutWhy = "undetermined" | "used" | "unnamed" | "untold";

/** What a tool that hands on what is in session logs leaves out of them. */
export type ConversationsLeftOut = {
  /** Which conversations used a person's profile can't be told, so every one is left out. */
  readonly undetermined: boolean;
  /**
   * Whether the file `name` of the folder, a log or the trace beside one, is left out. `text`
   * is what the caller has read of it, which is asked too.
   */
  leaves(name: string, text?: string): boolean;
  /** Why it is, when it is. */
  why(name: string, text?: string): LeftOutWhy | undefined;
  /** How many conversations were, of those asked about so far. */
  count(): number;
};

/**
 * Which files of the logs in `folder` a tool leaves out, asked as {@link touchedForLogsIn}
 * asks. A conversation is its log and the trace beside it: both go when the records name it,
 * or by what either of them says ({@link ownFilesLeaveOut}). A tool reads a log before it asks
 * about it, so what it has read is no newer than the answer, and hands on what it read. Reads only.
 *
 * First consumers: `PermissionsSuggest`, `EventQuery` and the tools that read the same logs as
 * it does, `SessionSummarize`, `TraceQuery`, `DatasetMine`, `EvalCoverage` and `SpecAdvise`.
 */
export function conversationsLeftOut(
  folder: string,
  workDir: string,
  env: Readonly<Record<string, string | undefined>>,
): ConversationsLeftOut {
  const { harness, named } = harnessOfLogs(folder, workDir, env);
  const people = touchedInHarness(harness, named);
  let held: boolean | undefined;
  const isHeld = (): boolean => {
    held ??= peopleHeldInHarness(harness, named);
    return held;
  };
  const decided = new Map<string, LeftOutWhy | undefined>();
  const why = (name: string, text?: string): LeftOutWhy | undefined => {
    const id = conversationOf(name);
    if (!decided.has(id)) {
      decided.set(
        id,
        whyLeft(people, id) ?? ownFilesLeaveOut(resolve(workDir, folder), id, isHeld),
      );
    }
    if (text !== undefined && decided.get(id) === undefined && textSaysUse(text)) {
      decided.set(id, "used");
    }
    return decided.get(id);
  };
  return {
    undetermined: people.undetermined,
    leaves: (name, text) => why(name, text) !== undefined,
    why,
    count: () =>
      [...decided].filter(([id, left]) => left !== undefined && !isBesideLogs(`${id}.jsonl`))
        .length,
  };
}

/** Why the records leave a conversation out, as {@link leavesConversation} decides it. */
function whyLeft(people: TouchedAnswer, id: string): LeftOutWhy | undefined {
  if (people.undetermined) return "undetermined";
  if (people.sessions.has(id)) return "used";
  return leavesConversation(people, id) ? "unnamed" : undefined;
}
