/**
 * The conversations a learning verb leaves out: each that used a person's profile (its log
 * or the trace beside it holds a `people_projected` line, or the harness's people records name it), and each whose
 * log could not be read, since nobody can say what it holds. Nothing derived (a distilled
 * sample, a ratings sample, a few-shot example, a FAQ entry, a mined case, a lesson, an
 * intent, a grader, a judge's calibration, a watch-me observation) is made from one.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type TouchedAnswer,
  holdsPeopleRecords,
  isSessionId,
  peopleHeldInHarness,
  touchedInHarness,
} from "@crewhaus/control-records";
import {
  type FeedbackRecord,
  ownFileNames,
  readFeedbackDir,
  readOwnConversation,
  readOwnFile,
  sessionFolderOf,
} from "@crewhaus/feedback-distill";
import {
  type CopyAnswer,
  type SessionFolders,
  stateHoldsPeople,
  touchedForCopy,
} from "@crewhaus/harness-lifecycle";
import { readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import {
  SESSION_DIR_ENV,
  harnessSessionPlaces,
  harnessSessionRoots,
} from "@crewhaus/session-store";

/**
 * Every folder the session logs of the harness at `harnessDir` are in: those its environment
 * files leave it (`harnessSessionRoots`), and the one this command's own environment names,
 * which is the choice of whoever runs it. `"unreadable"` when the first can't all be read.
 */
export function sessionFoldersOf(
  harnessDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SessionFolders {
  const roots = harnessSessionRoots(harnessDir, readHarnessEnvFiles(harnessDir).vars);
  if (roots === undefined) return "unreadable";
  const named = env[SESSION_DIR_ENV]?.trim();
  if (named === undefined || named === "") return roots;
  const own = resolve(harnessDir, named);
  return roots.includes(own) || !existsSync(own) ? roots : [...roots, own];
}

/**
 * Which conversations of the harness at `harnessDir` used a person's profile, for a copy of
 * its state (`touchedForCopy`): asked of the live harness, in every folder its settings or
 * this command's environment name and in each folder of session files its state has. None when nothing is
 * there, a link that leads to nothing among it. Reads only.
 */
export function touchedForCopyOf(
  harnessDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CopyAnswer {
  const state = join(harnessDir, ".crewhaus");
  if (!existsSync(state)) {
    return { sessions: new Set(), undetermined: false, runs: [], startedBy: [] };
  }
  const named = env[SESSION_DIR_ENV]?.trim();
  return touchedForCopy(realpathSync(state), {
    sessionRoots: sessionFoldersOf(harnessDir, env),
    marks: [
      ...harnessSessionPlaces(harnessDir, readHarnessEnvFiles(harnessDir).vars),
      ...(named !== undefined && named !== "" ? [resolve(harnessDir, named)] : []),
    ],
  });
}

/**
 * Which conversations of a harness used a person's profile, for a verb that reads its logs in
 * `sessionsDir`: asked of every folder that holds some, those of its state that no setting
 * names any more too. Reads only.
 */
export function touchedIn(harnessDir: string, sessionsDir: string): TouchedAnswer {
  const folders = sessionFoldersOf(harnessDir);
  if (typeof folders === "string") {
    // Without all of them it can't be told, where there is anything to tell.
    const state = join(harnessDir, ".crewhaus");
    const undetermined =
      holdsPeopleRecords(harnessDir, { sessionRoot: sessionsDir }) ||
      (existsSync(state) && stateHoldsPeople(realpathSync(state)));
    return { sessions: new Set(), undetermined };
  }
  return touchedInHarness(harnessDir, [
    resolve(sessionsDir),
    ...folders.map((dir) => resolve(dir)),
  ]);
}

/** What {@link withoutTouched} answers. */
export type LearningSessions = {
  readonly kept: string[];
  /** How many used a profile, or may have. */
  readonly leftOut: number;
  readonly undetermined: boolean;
  /** Those whose log could not be read. */
  readonly refused: readonly string[];
  /** How many files that was; one when it is the folder they are in. */
  readonly unread: number;
  /** Whether nothing may be learned from what names this conversation. */
  readonly leaves: (sessionId: string) => boolean;
};

const NONE: LearningSessions = {
  kept: [],
  leftOut: 0,
  undetermined: false,
  refused: [],
  unread: 0,
  leaves: () => true,
};

/**
 * `sessionIds` without the ones that used a profile and the ones whose log could not be read,
 * and how many of each were left out. When the harness's people records cannot be read whole,
 * every conversation is left out (`undetermined`): any of them may have used one. The id that
 * is asked about names the files too, so another spelling of one is refused with those that
 * could not be read. Reads only.
 */
export function withoutTouched(
  harnessDir: string,
  sessionsDir: string,
  sessionIds: readonly string[],
): LearningSessions {
  const people = touchedIn(harnessDir, sessionsDir);
  const held = () => peopleHeldInHarness(harnessDir, [sessionsDir]);
  if (people.undetermined) {
    const leftOut = sessionIds.length;
    return { ...NONE, leftOut, undetermined: true };
  }
  const own = sessionFolderOf(harnessDir, sessionsDir);
  if (ownFileNames(own, ".jsonl") === undefined) {
    return { ...NONE, refused: [...sessionIds], unread: 1 };
  }
  const gone = new Set(people.sessions);
  const kept: string[] = [];
  const refused: string[] = [];
  let leftOut = 0;
  for (const id of sessionIds) {
    const { says } = gone.has(id)
      ? ({ says: "used" } as const)
      : isSessionId(id)
        ? readOwnConversation(own, id, held)
        : ({ says: "unread" } as const);
    // One whose log is not there says nothing of a profile.
    if (says === "plain" || says === "absent") kept.push(id);
    else gone.add(id);
    if (says === "used") leftOut += 1;
    if (says === "unread") refused.push(id);
  }
  const unread = refused.length;
  const leaves = (id: string): boolean => !isSessionId(id) || gone.has(id);
  return { kept, leftOut, undetermined: false, refused, unread, leaves };
}

/** The line a verb prints when it left conversations out. */
export function leftOutLine(verb: string, leftOut: number, undetermined = false): string {
  return undetermined
    ? `[${verb}] left out all ${leftOut} conversation(s): .crewhaus/run/control/people/touched.jsonl could not be read whole, so any of them may have used a person's profile\n`
    : `[${verb}] left out ${leftOut} conversation(s) that used a person's profile, or may have\n`;
}

/** The line a verb prints when files could not be read. */
export function filesLeftOutLine(verb: string, files: number): string {
  return `[${verb}] left out ${files} file(s) that could not be read\n`;
}

/**
 * What a verb says that was asked about conversations and may learn from none of them, before
 * it writes or concludes anything; `undefined` when there is one left, or none was asked for.
 */
export function nothingLeft(verb: string, asked: number, left: number): string | undefined {
  if (asked === 0 || left > 0) return undefined;
  return `${verb}: nothing was learned, since every conversation it was asked about (${asked}) was left out`;
}

/** What a learning verb goes on from. */
export type Learnable = {
  /** The conversations whose logs it may read, in the order they were given. */
  readonly ids: readonly string[];
  /** The ratings in the harness's feedback files, none about a conversation that is left out. */
  readonly filed: readonly FeedbackRecord[];
  /** Those of them whose log could not be read. */
  readonly refused: readonly string[];
  readonly leaves: (sessionId: string) => boolean;
  /** What the log of one of `ids` says, or its trace beside it; empty for one that has gone. */
  readonly text: (sessionId: string, kind?: "log" | "trace") => string;
};

/**
 * What `verb` may learn from, of these conversations in `sessionsDir` and of the harness's
 * feedback files, saying through `say` what it left out: how many conversations used a
 * profile, and how many files could not be read, each once. The one place a verb asks.
 */
export function learnable(
  verb: string,
  sessionsDir: string,
  sessionIds: readonly string[],
  say: (line: string) => void,
): Learnable {
  // `<harness>/.crewhaus/sessions`: each verb reads the usual folder of the harness it is in.
  const harnessDir = dirname(dirname(sessionsDir));
  const { kept, leftOut, undetermined, refused, unread, leaves } = withoutTouched(
    harnessDir,
    sessionsDir,
    sessionIds,
  );
  const feedback = readFeedbackDir(harnessDir);
  if (leftOut > 0) say(leftOutLine(verb, leftOut, undetermined));
  const files = unread + feedback.filesLeftOut;
  if (files > 0) say(filesLeftOutLine(verb, files));
  const filed = feedback.records.filter((record) => !leaves(record.sessionId));
  const own = sessionFolderOf(harnessDir, sessionsDir);
  const text: Learnable["text"] = (id, kind = "log") => {
    if (leaves(id)) return "";
    const name = `${id}${kind === "trace" ? ".events" : ""}.jsonl`;
    const read = readOwnFile(own.folder, join(own.within, name));
    return read.ok ? read.text : "";
  };
  return { ids: kept, filed, refused, leaves, text };
}
