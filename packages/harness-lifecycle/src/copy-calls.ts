/**
 * What a conversation said that a harness keeps among its rules, its starts and its drafts: a
 * standing rule names the very call it allows, a start in a terminal the question it began
 * with, and a draft of the spec is what a run wanted to write when the file had changed.
 * A copy leaves out those of the conversations that used a person's profile, and those nobody
 * can tell the conversation of. A rule goes whole, from its record, from the request an owner
 * was asked, from the claims that repeat either, and from the settings that allow it, so an
 * entry there goes with its record. Which rules those are is asked of the live harness as well
 * as of the copy, whose files were taken one by one and may be only some.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type TouchedAnswer,
  argvWithoutWords,
  mayHaveLostRecords,
  sessionFoldersWithin,
} from "@crewhaus/control-records";
import { entryAt, isOpenOrAbsent, namesIn, realDirChain, within } from "./state-directory";

const RULES_FILE = "run/control/standing-rules.jsonl";
/** Among other decisions, an owner's answer to a request for a rule. */
const DECISIONS_DIR = "run/control/decisions";
/** One folder an object, with each of its moves, whole. */
const MOVES_DIR = "run/control/claims/gen";
const STARTS_FILE = "run/runs.jsonl";
const DRAFTS_DIR = "run/spec/drafts";
const SETTINGS_FILES: readonly string[] = ["settings.json", "settings.json.bak"];

type Row = Readonly<Record<string, unknown>>;

/** What {@link callsLeftOut} would do to a state directory. */
export type CallsLeftOut = {
  /**
   * The files that change, each with what is left of it, a byte a character; `undefined` for
   * one that goes.
   */
  readonly edits: readonly { readonly rel: string; readonly text: string | undefined }[];
  /** Standing rules, and requests for one, that the copy held in any of those places. */
  readonly rules: number;
  /** Starts that lost words of their command: a question they were given, say. */
  readonly questions: number;
  /** Drafts of the spec that a run left: none says which conversation it was. */
  readonly drafts: number;
  /** The files with a part that nobody can read, which goes too, sorted. */
  readonly damaged: readonly string[];
};

/**
 * A file's text, a byte a character, so that what stays keeps every byte it had; `undefined`
 * when it is no regular file, `null` when it can't be read.
 */
function textOf(stateDir: string, rel: string): string | null | undefined {
  const folder = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  const at = join(stateDir, rel);
  if (!realDirChain(stateDir, folder) || entryAt(at)?.isFile() !== true) return undefined;
  try {
    return readFileSync(at, "latin1");
  } catch {
    return null;
  }
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The object in a text of bytes ({@link textOf}); `undefined` when it holds none, or no UTF-8. */
function rowIn(text: string): Row | undefined {
  try {
    const value: unknown = JSON.parse(UTF8.decode(Buffer.from(text, "latin1")));
    const isRow = typeof value === "object" && value !== null && !Array.isArray(value);
    return isRow ? (value as Row) : undefined;
  } catch {
    return undefined;
  }
}

/** An object as text, a byte a character, as {@link textOf} reads what was there. */
const textIn = (value: unknown, indent?: number): string =>
  `${Buffer.from(JSON.stringify(value, null, indent)).toString("latin1")}\n`;

/** The lines of a record file, each with its end and its row; `undefined` for one with none. */
function linesOf(
  text: string,
): readonly { readonly line: string; readonly row: Row | undefined }[] {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return lines
    .filter((line) => /[^ \t\r\n]/.test(line))
    .map((line) => ({ line, row: rowIn(line) }));
}

const word = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A file of rules or decisions, or one claim of either, in a state directory. */
type RuleFile = {
  readonly rel: string;
  /** The object a claim is of; absent for a record file. */
  readonly object?: string;
  /** Each line with its row, a claim's being the record it repeats; `undefined` when it can't be read. */
  readonly lines: readonly { readonly line: string; readonly row: Row | undefined }[] | undefined;
};

/** The record a claim repeats, when it can be read. */
function claimedIn(text: string): Row | undefined {
  const record = rowIn(text)?.["record"];
  return typeof record === "object" && record !== null ? (record as Row) : undefined;
}

/** Every file of a state directory that says what a rule, or a request for one, allows. */
function ruleFilesIn(stateDir: string): readonly RuleFile[] {
  const decisions = namesIn(stateDir, DECISIONS_DIR)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => within(DECISIONS_DIR, name));
  const records = [RULES_FILE, ...decisions].flatMap((rel) => {
    const text = textOf(stateDir, rel);
    return text === undefined ? [] : [{ rel, lines: text === null ? undefined : linesOf(text) }];
  });
  const objects = namesIn(stateDir, MOVES_DIR).filter((name) => /^(?:rule|dec)_/.test(name));
  const claims = objects.flatMap((object) => {
    const folder = within(MOVES_DIR, object);
    return namesIn(stateDir, folder).flatMap((name) => {
      const rel = within(folder, name);
      const text = textOf(stateDir, rel);
      if (text === undefined) return [];
      const row = claimedIn(text ?? "");
      return [{ rel, object, lines: row && [{ line: text ?? "", row }] }];
    });
  });
  return [...records, ...claims];
}

/**
 * Where the harness at `stateDir` may have a rule that `files` don't name, since it can't be
 * read there: none when each rule's row is in the one record of them, or in a claim that is not
 * on record yet.
 */
function unreadRulesIn(stateDir: string, files: readonly RuleFile[]): readonly string[] {
  const known = new Set(files.flatMap(({ lines = [] }) => lines.map(({ row }) => row?.["id"])));
  const moves = namesIn(stateDir, MOVES_DIR)
    .filter((name) => name.startsWith("rule_") && !known.has(name))
    .map((name) => within(MOVES_DIR, name));
  const closed = [MOVES_DIR, ...moves].filter((rel) => !isOpenOrAbsent(stateDir, rel, "folder"));
  const damaged = files.filter(({ rel, object, lines }) => {
    if (object?.startsWith("dec_") === true || rel.startsWith(DECISIONS_DIR)) return false;
    if (object !== undefined && known.has(object)) return false;
    return lines?.every(({ row }) => row !== undefined) !== true;
  });
  return [
    ...(isOpenOrAbsent(stateDir, RULES_FILE, "file") ? [] : [RULES_FILE]),
    ...closed,
    ...damaged.map(({ rel }) => rel),
  ];
}

/** What the approval requests of any of `places` say, by the request's id. */
function approvalsIn(places: readonly string[]): {
  /** The conversation that asked. */
  readonly sessions: ReadonlyMap<string, string>;
  /** Those an owner allowed for good: a rule was made of each. */
  readonly always: ReadonlySet<string>;
} {
  const sessions = new Map<string, string>();
  const always = new Set<string>();
  for (const stateDir of places) {
    for (const folder of sessionFoldersWithin(stateDir).folders) {
      for (const { row } of linesOf(textOf(stateDir, within(folder, "approvals.jsonl")) ?? "")) {
        const [id, session] = [word(row?.["id"]), word(row?.["sessionId"])];
        if (id === undefined) continue;
        if (session !== undefined) sessions.set(id, session);
        if (row?.["always"] === true) always.add(id);
      }
    }
  }
  return { sessions, always };
}

const isProposal = (row: Row): boolean => row["kind"] === "standing-rule-proposal";

/** What a rule or a request for one allows: the call it was made from, as it was written. */
const patternOf = (row: Row): string | undefined =>
  word(row["pattern"]) ?? word((row["terms"] as Row | undefined)?.["pattern"]);

/**
 * What a copy of a state directory at `stateDir` leaves out of its rules, starts and drafts,
 * for `touched`. Reads only, and follows no link. It is asked before the approval requests
 * are filtered: they say which conversation a rule was made in.
 *
 * `live` is the state directory the copy was made of, asked once its last file was copied:
 * a rule that only the harness has on record, since the copy was asked to leave that record
 * out or the rule was made meanwhile, goes from the copy's settings too. Where the harness can't
 * say every rule it made for one of them, each call the copy's settings allow that no rule which
 * stays names goes, and the file is named, with what could not be read: its record of the rules
 * is damaged, a call was allowed for good and no rule is on record for it, or which
 * conversations used a profile can't be told (one that lost that record may have lost the
 * rules' too). Without `live`, `stateDir` is the whole harness.
 *
 * First consumers: `leaveOutConversationLines` and `undecidedIn`.
 */
export function callsLeftOut(
  stateDir: string,
  touched: TouchedAnswer,
  live: string = stateDir,
): CallsLeftOut {
  const edits: { rel: string; text: string | undefined }[] = [];
  const damaged = new Set<string>();
  const lose = (rel: string, text?: string): void => {
    damaged.add(rel);
    edits.push({ rel, text });
  };
  const isLost = mayHaveLostRecords(touched);
  // One that no approval request or decision names any more goes too.
  const goes = (session: string | undefined): boolean =>
    isLost || session === undefined || touched.sessions.has(session);

  const files = ruleFilesIn(stateDir);
  const there = live === stateDir ? files : ruleFilesIn(live);
  const rows = [...new Set([...files, ...there])].flatMap(({ lines = [] }) =>
    lines.flatMap(({ row }) => (row === undefined ? [] : [row])),
  );
  const { sessions, always } = approvalsIn([...new Set([stateDir, live])]);
  const requested = new Map(
    rows.filter(isProposal).map((row) => [word(row["id"]), word(row["derivedFrom"])]),
  );
  /** Whether a rule, or a request for one, was made from a call of a conversation that goes. */
  const isTheirs = (row: Row): boolean => {
    const proposal = word(row["proposal"]);
    const isAsked = isProposal(row) && (row["terms"] as Row | undefined)?.["ruleKind"] === "allow";
    const from = word(row["derivedFrom"]) ?? requested.get(proposal);
    if (from === undefined && proposal === undefined && !isAsked) return false;
    return goes(from === undefined ? undefined : sessions.get(from));
  };
  const going = new Set(rows.filter(isTheirs).map((row) => word(row["id"])));
  const hasGone = (row: Row): boolean => isTheirs(row) || going.has(word(row["id"]));
  /** Those of `going` the copy held something of. */
  const held = new Set<string | undefined>();
  for (const { rel, object, lines } of files) {
    if (lines === undefined) {
      lose(rel);
      continue;
    }
    const left = lines.filter(({ row }) => row !== undefined && !hasGone(row));
    for (const { row } of lines) if (row !== undefined && hasGone(row)) held.add(word(row["id"]));
    const text = left.map(({ line }) => line).join("");
    if (lines.some(({ row }) => row === undefined)) lose(rel, text);
    else if (object !== undefined && (left.length === 0 || going.has(object))) {
      edits.push({ rel, text: undefined });
    } else if (left.length < lines.length) edits.push({ rel, text });
  }

  const stays = new Set(
    rows.filter((row) => !hasGone(row) && row["state"] === "active").map(patternOf),
  );
  const patterns = new Map<string | undefined, string | undefined>();
  for (const row of rows.filter(hasGone)) {
    const pattern = patternOf(row);
    if (pattern !== undefined && !stays.has(pattern)) patterns.set(pattern, word(row["id"]));
  }
  const unread = unreadRulesIn(live, there);
  const ruled = new Set(rows.map((row) => word(row["derivedFrom"])));
  const isGone = [...always].some((id) => !ruled.has(id) && goes(sessions.get(id)));
  const isWhole = !isLost && !isGone && unread.length === 0;
  for (const rel of patterns.size > 0 || !isWhole ? SETTINGS_FILES : []) {
    const text = textOf(stateDir, rel);
    if (text === undefined) continue;
    const root = rowIn(text ?? "");
    if (root === undefined) {
      lose(rel);
      continue;
    }
    const permissions = root["permissions"] as Row | undefined;
    const allowed = permissions?.["rules"];
    if (!Array.isArray(allowed)) continue;
    let isTold = true;
    const kept = (allowed as readonly (Row | null)[]).filter((rule) => {
      if (rule?.["type"] !== "alwaysAllow") return true;
      const pattern = word(rule["pattern"]);
      if (patterns.has(pattern)) {
        held.add(patterns.get(pattern));
        return false;
      }
      if (isWhole || stays.has(pattern)) return true;
      isTold = false;
      return false;
    });
    if (kept.length === allowed.length) continue;
    const next = { ...root, permissions: { ...permissions, rules: kept } };
    const left = textIn(next, 2);
    if (isTold) edits.push({ rel, text: left });
    else {
      lose(rel, left);
      for (const place of unread) damaged.add(place);
    }
  }

  const starts = startsWithout(textOf(stateDir, STARTS_FILE), goes);
  if (starts.isDamaged) lose(STARTS_FILE, starts.text);
  else if (starts.questions > 0) edits.push({ rel: STARTS_FILE, text: starts.text });

  let drafts = 0;
  for (const name of namesIn(stateDir, DRAFTS_DIR).filter((each) => each.endsWith(".json"))) {
    const rel = within(DRAFTS_DIR, name);
    const text = textOf(stateDir, rel);
    if (text === undefined) continue;
    const by = (rowIn(text ?? "")?.["actor"] as Row | undefined)?.["kind"];
    if (by === "person" || by === "process") continue;
    if (by === "agent") {
      drafts += 1;
      edits.push({ rel, text: undefined });
    } else lose(rel);
  }
  return {
    edits,
    rules: held.size,
    questions: starts.questions,
    drafts,
    damaged: [...damaged].sort(),
  };
}

/**
 * The record of what was started, without what a person wrote in the command of each start whose
 * conversation goes ({@link argvWithoutWords}). The rows of one start say together which
 * conversation it was. A line that can't be read goes: nobody can say what it lacks, or holds.
 */
function startsWithout(
  text: string | null | undefined,
  goes: (session: string | undefined) => boolean,
): { readonly text: string | undefined; readonly questions: number; readonly isDamaged: boolean } {
  if (typeof text !== "string") {
    return { text: undefined, questions: 0, isDamaged: text === null };
  }
  const lines = linesOf(text);
  const sessions = new Map<string | undefined, string>();
  for (const { row } of lines) {
    const session = word(row?.["sessionId"]);
    if (session !== undefined) sessions.set(word(row?.["runId"]), session);
  }
  let questions = 0;
  let isDamaged = false;
  const left = lines.map(({ line, row }) => {
    if (row === undefined) {
      isDamaged = true;
      return "";
    }
    const argv = row["argv"];
    if (argv === undefined || !goes(sessions.get(word(row["runId"])))) return line;
    const rest = argvWithoutWords(argv);
    if (rest === argv) return line;
    questions += 1;
    return textIn({ ...row, argv: rest });
  });
  return { text: left.join(""), questions, isDamaged };
}

/** Make the changes {@link callsLeftOut} found, in the copy it was asked of. */
export function leaveOutCalls(stateCopy: string, { edits }: CallsLeftOut): void {
  for (const { rel, text } of edits) {
    const at = join(stateCopy, rel);
    if (text === undefined) rmSync(at, { force: true });
    else writeFileSync(at, text, { mode: 0o600, encoding: "latin1" });
  }
}
