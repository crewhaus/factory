/**
 * Which conversations of a harness used a person's profile, asked in each folder it keeps
 * session files in.
 *
 * Reads only: it follows no link inside a state directory and opens no file but the ones
 * {@link readTouchedSessions} opens.
 */
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  type TouchedAnswer,
  type TouchedLayout,
  holdsPeopleRecords,
  readTouchedSessions,
  realOr,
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
  const state = realOr(layout === "state" ? root : join(root, ".crewhaus"));
  const found = sessionFoldersWithin(state);
  // Each folder once, by its real path: a folder may have two names.
  const roots = new Map<string, string>();
  for (const folder of [...named, ...found.folders.map((rel) => join(state, rel))]) {
    const real = realOr(folder);
    if (!roots.has(real)) roots.set(real, folder);
  }
  const sessionRoot = [...roots.values()];
  // The records are read where the state is, also when that is kept elsewhere and linked to.
  const summaries = () => summaryFoldersWithin(state, found);
  const at = { layout: "state", sessionRoot, summaries } as const;
  const told = touchedAnswerOf(readTouchedSessions(state, at));
  const closed = found.closed.length > 0 && holdsPeopleRecords(state, at);
  return { sessions: told.sessions, undetermined: told.undetermined || closed };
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
  const at = resolve(workDir, folder);
  const own = realOr(workDir);
  const harness = harnessOver(at) ?? harnessOver(realOr(at)) ?? own;
  const setting = realOr(harness) === own ? env["CREWHAUS_SESSION_DIR"]?.trim() : undefined;
  const set = setting === undefined || setting === "" ? undefined : resolve(workDir, setting);
  return touchedInHarness(harness, [
    at,
    join(harness, ".crewhaus", "sessions"),
    ...(set !== undefined && existsSync(set) ? [set] : []),
  ]);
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
 * it says of itself is the tool's to ask (`saysPeopleUse` of `@crewhaus/event-log`), before it
 * goes by either.
 *
 * First consumers: those of {@link touchedForLogsIn}, and {@link conversationsLeftOut}.
 */
export function leavesConversation(people: TouchedAnswer, id: string): boolean {
  if (people.undetermined || people.sessions.has(id)) return true;
  return people.sessions.size > 0 && !isSessionId(id);
}

/** What a tool that hands on what is in session logs leaves out of them. */
export type ConversationsLeftOut = {
  /** Which conversations used a person's profile can't be told, so every one is left out. */
  readonly undetermined: boolean;
  /** Whether the file `name` of the folder, a log or the trace beside one, is left out. */
  leaves(name: string): boolean;
  /** How many conversations were, of those asked about so far. */
  count(): number;
};

/**
 * Which files of the logs in `folder` a tool leaves out, asked as {@link touchedForLogsIn}
 * asks. A conversation is its log and the trace beside it: both go when the records name it,
 * or when either of them says it, which `says` answers for a file of the folder by its name
 * (`saysPeopleUse` of `@crewhaus/event-log`, on what the tool may read; `false` for a file that
 * is not there). Reads only.
 *
 * First consumers: `PermissionsSuggest`, `EventQuery` and the tools that read the same logs as
 * it does, `SessionSummarize` and `TraceQuery`.
 */
export function conversationsLeftOut(
  folder: string,
  workDir: string,
  env: Readonly<Record<string, string | undefined>>,
  says: (name: string) => boolean,
): ConversationsLeftOut {
  const people = touchedForLogsIn(folder, workDir, env);
  const decided = new Map<string, boolean>();
  return {
    undetermined: people.undetermined,
    leaves(name) {
      const id = name.replace(/(?:\.events)?\.jsonl$/, "");
      const known = decided.get(id);
      if (known !== undefined) return known;
      const left =
        leavesConversation(people, id) || [`${id}.events.jsonl`, `${id}.jsonl`].some(says);
      decided.set(id, left);
      return left;
    },
    count: () => [...decided].filter(([id, left]) => left && !isBesideLogs(`${id}.jsonl`)).length,
  };
}
