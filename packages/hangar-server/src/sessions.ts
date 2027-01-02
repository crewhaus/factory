/**
 * TTL-safe session browsing — the non-eviction guarantee lives here.
 *
 * This module NEVER constructs a SessionStore and NEVER calls its `list()`
 * (whose TTL eviction unlinks expired transcripts as a side-effect). All
 * reads are raw directory scans plus capped, torn-tolerant JSONL parsing:
 * rendering a session browser must not delete a single byte, which the
 * regression tests assert file-by-file.
 *
 * Layout read (the session-store on-disk contract, consumed read-only):
 *   <sessionRoot>/sess_<16hex>.json    — live session metadata
 *   <sessionRoot>/sess_<16hex>.jsonl   — the durable event log (transcript)
 *   <parent>/sessions-index/sess_*.json — durable summaries that outlive the
 *     raw transcript's TTL; ids present ONLY here render `evicted: true`.
 *
 * The session root defaults to `<harness>/.crewhaus/sessions` and may be
 * relocated by `CREWHAUS_SESSION_DIR` in the harness's own `.env` (resolved
 * relative to the harness dir). An override that escapes the harness dir is
 * IGNORED — the manager only ever reads inside registered roots — and the
 * response says so instead of silently reading the default.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { SESSION_ID_PATTERN } from "@crewhaus/control-contract";
import {
  type RowlessId,
  controlPaths,
  holdsPeopleRecords,
  readTouchedSessions,
  touchedUndetermined,
} from "@crewhaus/control-records";
import {
  containedSessionRoot,
  harnessHoldsPeople,
  harnessSessionPlaces,
  harnessSessionRoots,
  resolveHarnessSessionRoot,
} from "@crewhaus/session-store";
import type { RequestAccess } from "./access";
import { MAX_RAW_LINES, SESSION_ID_RE, SESSION_JSON_RE } from "./constants";
import { readHarnessEnvFiles } from "./env-file";
import { realOr } from "./harness-paths";
import { readJsonCapped, readJsonlCapped } from "./jsonl";
import { type TextScrubber, homeAnswer, maskDeep, maskText } from "./mask";
import { resolveContained } from "./safety";

export type SessionRootInfo = {
  /** Absolute directory session files are read from. */
  readonly root: string;
  /** True when a `CREWHAUS_SESSION_DIR` override from the harness `.env`
   *  is in effect. */
  readonly overrideActive: boolean;
  /** True when an override was present but escaped the harness dir and was
   *  therefore ignored (the default root is used instead). */
  readonly overrideIgnored: boolean;
  /** True when `root` lies inside the harness dir once every link is
   *  followed. Approvals are read and decided only through a contained root. */
  readonly contained: boolean;
};

/** Resolve where a harness's sessions live, honoring the `.env` override
 *  when (and only when) it stays inside the harness dir. One rule for every
 *  reader: `@crewhaus/session-store`'s `resolveHarnessSessionRoot`. */
export function resolveSessionRoot(harnessDir: string): SessionRootInfo {
  return resolveHarnessSessionRoot(harnessDir, readHarnessEnvFiles(harnessDir).vars);
}

/** Why a harness's sessions read as empty when its sessions folder is not its own. */
export const SESSIONS_UNREACHABLE_NOTE =
  "this harness's sessions folder is unreachable: once every link is followed it lies outside the harness, or inside another harness nested in it, so nothing in it is read or written here";

/** The harness's own session root, or why there is none to read. */
export type SessionRootRead =
  | { readonly reachable: true; readonly root: string; readonly info: SessionRootInfo }
  | {
      readonly reachable: false;
      readonly reason: "unreachable";
      readonly note: string;
      readonly info: SessionRootInfo;
    };

/**
 * The session root every session reader and writer in Home uses: the harness's own
 * when it lies inside the harness, and not inside another harness nested in it, once
 * every link is followed; otherwise unreachable, with the reason. An unreachable root
 * is never opened.
 *
 * First consumers: the sessions list and transcript, activity, costs, model routes,
 * the rollups, search, and the review verdict's write.
 */
export function reachableSessionRoot(harnessDir: string): SessionRootRead {
  const info = resolveSessionRoot(harnessDir);
  return info.contained
    ? { reachable: true, root: info.root, info }
    : { reachable: false, reason: "unreachable", note: SESSIONS_UNREACHABLE_NOTE, info };
}

/** The session root approvals are read from and decided in: the harness's own
 *  when it lies inside the harness dir once every link is followed, else
 *  `undefined` (unreachable). */
export function approvalsRootOf(harnessDir: string): string | undefined {
  return containedSessionRoot(harnessDir, readHarnessEnvFiles(harnessDir).vars);
}

/**
 * The folders that hold this harness's session logs, for a question about all of its
 * conversations (which used private profile notes, and who started which): the one it uses
 * and the usual one, where something is there. `undefined` when one of them can't be read,
 * so it can't be told. These two are all there are: a folder that no environment file names
 * is outside every answer here. One rule for every reader: `@crewhaus/session-store`'s
 * `harnessSessionRoots`.
 */
export function sessionLogRootsOf(harnessDir: string): readonly string[] | undefined {
  return harnessSessionRoots(harnessDir, readHarnessEnvFiles(harnessDir).vars);
}

/**
 * Whether this harness holds people records, or that can't be told: its people directory, or
 * a mark in one of the folders its session logs can be in. One rule for every reader:
 * `@crewhaus/session-store`'s `harnessHoldsPeople`.
 *
 * First consumers: {@link touchedOf}, and the reads of a run's people mark, which withhold
 * what an unreadable line of the run ledger may have been about only then.
 */
export function holdsPeople(harnessDir: string): boolean {
  return harnessHoldsPeople(harnessDir, () => readHarnessEnvFiles(harnessDir).vars);
}

export type SessionRow = {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly target: string;
  readonly updatedAt: string;
  readonly lastTurnIndex: number;
  readonly ageDays: number;
  readonly evicted: false;
  /**
   * Why something is left out for this caller: `people`, the name and model of a conversation
   * kept from them; `content`, those of one that is content to them (`people-marks.ts`
   * `sessionsListed`).
   */
  readonly hidden?: readonly string[];
};

export type EvictedSessionRow = {
  readonly id: string;
  readonly evicted: true;
  /** As on a {@link SessionRow}: `people`, the summary; `content`, all of it but its counts. */
  readonly hidden?: readonly string[];
  /** The durable sessions-index summary, passed through tolerantly. */
  readonly summary: Record<string, unknown>;
  readonly summarizedAt: string;
};

export type SessionListing = {
  readonly sessionRoot: SessionRootInfo;
  readonly sessions: ReadonlyArray<SessionRow | EvictedSessionRow>;
  /** Why the list is empty when the sessions folder is unreachable; null otherwise. */
  readonly note: string | null;
};

/** What a legacy route answers for a conversation that used private profile notes. */
export const PEOPLE_WITHHELD_MESSAGE =
  "This conversation used private profile notes. It can't be shown here yet.";

/** What a legacy route answers when which conversations used profile notes can't be told. */
export const PEOPLE_UNDETERMINED_MESSAGE =
  "This conversation may have used private profile notes, and that couldn't be checked. It can't be shown here yet.";

/** The listing's note when which conversations used profile notes can't be told. */
export const PEOPLE_UNDETERMINED_NOTE =
  "Which conversations used private profile notes couldn't be checked, so each is shown by id, times and counts only.";

/** The listing's note when Home has not caught up with the harness's run records. */
export const PEOPLE_UNVOUCHED_NOTE =
  "Home hasn't caught up with this harness's run records, so which conversations used private profile notes couldn't be checked. Each that may have is shown by id, times and counts only.";

/** The listing's note when whether some of its rows used profile notes can't be told. */
export const PEOPLE_UNPLACED_NOTE =
  "Whether some of these conversations used private profile notes couldn't be checked, so each of those is shown by id, times and counts only.";

/** The same two for a list of what is quoted from conversations: ratings, or mined cases. */
export const QUOTED_UNVOUCHED_NOTE =
  "Home hasn't caught up with this harness's run records, so which conversations used private profile notes couldn't be checked. What is quoted from each that may have is left out.";
export const QUOTED_UNDETERMINED_NOTE =
  "Whether each of these conversations used private profile notes couldn't be checked. What is quoted from one that may have is left out.";

/**
 * Which of a harness's conversations used private profile notes, and the runs of those.
 * `undetermined` when the records could not all be read: then every conversation, and every
 * run, counts as one that did.
 */
export type PeopleTouchedRead = {
  readonly touched: ReadonlySet<string>;
  readonly runs: ReadonlySet<string>;
  /**
   * Those of both whose run rows don't say where they ran with a profile, with what the records
   * say of when each first did and which run started it (control-records `TouchedSessions`).
   */
  readonly rowless: ReadonlyMap<string, Omit<RowlessId, "id">>;
  /** Conversations of which the records can't say whether one of `touched` started them. */
  readonly untold: ReadonlySet<string>;
  readonly undetermined: boolean;
};

/** An answer with no names in it, each its own object: a reader keeps things by it. */
const namesNone = (undetermined: boolean): PeopleTouchedRead => ({
  touched: new Set(),
  runs: new Set(),
  rowless: new Map(),
  untold: new Set(),
  undetermined,
});

/**
 * The read each holder has kept, by harness folder, and what it was read at: for a harness
 * with no people records, the session folders that were asked for its mark.
 */
const keptReads = new WeakMap<
  object,
  Map<string, { readonly mark: string | readonly string[]; readonly read: PeopleTouchedRead }>
>();

/** What `touched.jsonl` is now: another answer means it changed. One `lstat`, no file opened. */
function touchedMark(harnessDir: string): string {
  try {
    const { dev, ino, size, mtimeMs, ctimeMs } = lstatSync(
      join(harnessDir, controlPaths(harnessDir).peopleTouchedFile),
    );
    return [dev, ino, size, mtimeMs, ctimeMs].join(":");
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : `unread:${String(code)}`;
  }
}

/**
 * Which conversations of a harness used private profile notes, read once per `holder` and
 * again only when `touched.jsonl` changed since. A request's holder is its access; a feed or a
 * stream passes an object of its own, so it follows the file for as long as it is open.
 *
 * A harness with no people records ({@link holdsPeople}) has none, and is asked no more than
 * that. The session logs are read in every folder that holds some ({@link sessionLogRootsOf});
 * one that is there and can't be read, or lies outside the harness, makes the answer
 * `undetermined`, and is never opened. Never writes.
 *
 * The same object is answered until the records are read again, so what is worked out from
 * one read can be kept by it.
 *
 * First consumers: the people check every route that serves a conversation asks
 * (`people-marks.ts`), and the sessions list.
 */
export function touchedOf(
  holder: object,
  harnessDir: string,
  readTouched: typeof readTouchedSessions = readTouchedSessions,
): PeopleTouchedRead {
  let reads = keptReads.get(holder);
  if (reads === undefined) {
    reads = new Map();
    keptReads.set(holder, reads);
  }
  const kept = reads.get(harnessDir);
  // One that held none is asked again in the same folders, without its environment files.
  if (kept !== undefined && typeof kept.mark !== "string") {
    if (!holdsPeopleRecords(harnessDir, { sessionRoot: kept.mark })) return kept.read;
  }
  const { vars } = readHarnessEnvFiles(harnessDir);
  if (!harnessHoldsPeople(harnessDir, () => vars)) {
    const none = { mark: harnessSessionPlaces(harnessDir, vars), read: namesNone(false) };
    reads.set(harnessDir, none);
    return none.read;
  }
  const sessionRoot = harnessSessionRoots(harnessDir, vars);
  if (sessionRoot === undefined) return namesNone(true);
  // The mark first: a row that lands while the records are read is read by the next question.
  const mark = [touchedMark(harnessDir), ...sessionRoot].join("\n");
  if (kept?.mark === mark) return kept.read;
  const found = readTouched(harnessDir, { sessionRoot });
  const read: PeopleTouchedRead = {
    touched: new Set(found.sessions),
    runs: new Set(found.runs),
    rowless: new Map(found.rowless.map(({ id, ...rest }) => [id, rest])),
    untold: new Set(found.untold),
    // One conversation that can't be placed is withheld by its id, and leaves the others as they are.
    undetermined: touchedUndetermined({ unread: found.unread, truncated: found.truncated }),
  };
  reads.set(harnessDir, { mark, read });
  return read;
}

/** Why a conversation or a run counts as one that used private profile notes. */
export type TouchedWhy = "touched" | "undetermined";

/** What {@link touchedKept} is asked about, and for whom. */
type TouchedAbout = { readonly session?: string; readonly run?: string };
type TouchedCaller = { readonly access: RequestAccess | undefined; readonly harness: string };

/**
 * Whether what a conversation or a run holds is kept from this caller because the
 * conversation used private profile notes, and why; `undefined` when it is not. A conversation
 * the records can't place counts as one that may have. Every reader asks here, so this is the
 * one place a release of such a conversation is decided. There is none yet: the caller is not
 * looked at, and it is kept from everyone.
 */
export function touchedKept(
  read: PeopleTouchedRead,
  about: TouchedAbout,
  caller: TouchedCaller,
): TouchedWhy | undefined {
  const why = touchedKeptBeforePlacing(read, about, caller);
  if (why !== undefined || about.session === undefined) return why;
  return read.untold.has(about.session) ? "undetermined" : undefined;
}

/**
 * {@link touchedKept} for the one reader that places each conversation itself, by the logs and
 * the saved summaries: it says nothing of one the records can't place.
 *
 * First consumer: the people check (`people-marks.ts`), and no other.
 */
export function touchedKeptBeforePlacing(
  read: PeopleTouchedRead,
  about: TouchedAbout,
  _caller: TouchedCaller,
): TouchedWhy | undefined {
  if (read.undetermined) return "undetermined";
  if (about.session !== undefined && read.touched.has(about.session)) return "touched";
  if (about.run !== undefined && read.runs.has(about.run)) return "touched";
  return undefined;
}

/** The 403 message for a withheld conversation. */
export function peopleWithheldMessage(read: Pick<PeopleTouchedRead, "undetermined">): string {
  return read.undetermined ? PEOPLE_UNDETERMINED_MESSAGE : PEOPLE_WITHHELD_MESSAGE;
}

const SESSION_FILE_RE = new RegExp(`^(${SESSION_ID_PATTERN})(?:\\.|$)`);

/**
 * The conversation a harness file belongs to, when it is one of its session files (a log,
 * or anything else named for it, in a folder its sessions can be in or in the sessions
 * index), else undefined. `real` is the file's real path. Nothing is opened, so a folder
 * that can't be is one of them too.
 */
export function sessionOfFile(harnessDir: string, real: string): string | undefined {
  const roots = [
    ...harnessSessionPlaces(harnessDir, readHarnessEnvFiles(harnessDir).vars),
    join(harnessDir, ".crewhaus", "sessions-index"),
  ];
  for (const root of roots) {
    const rel = relative(realOr(root), real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    const first = rel.split(sep)[0] ?? "";
    const match = SESSION_FILE_RE.exec(first);
    if (match !== null) return match[1];
  }
  return undefined;
}

function listDirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Session metadata, read only from a regular file and capped; torn or garbage
 *  metadata degrades the row, and the scan survives. */
function readJsonSafe(path: string): Record<string, unknown> | undefined {
  const parsed = readJsonCapped(path);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return undefined;
}

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: unknown, fallback = 0): number => (typeof v === "number" ? v : fallback);

/** Raw-scan the session root + durable index into newest-first rows. */
export function listSessions(harnessDir: string, nowMs: number): SessionListing {
  const reach = reachableSessionRoot(harnessDir);
  if (!reach.reachable) return { sessionRoot: reach.info, sessions: [], note: reach.note };
  const rootInfo = reach.info;
  const live = new Map<string, { row: SessionRow; sortTs: number }>();
  for (const file of listDirSafe(rootInfo.root)) {
    if (!SESSION_JSON_RE.test(file)) continue;
    const id = file.slice(0, -".json".length);
    // Shape-checked above; still containment-checked because a session file
    // can be a symlink planted inside the (possibly overridden) root.
    const path = resolveContained(rootInfo.root, file);
    if (path === undefined) continue;
    const meta = readJsonSafe(path) ?? {};
    let mtimeMs = nowMs;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      // vanished mid-scan — keep the row with a zero age
    }
    const updatedAt = str(meta["updatedAt"], new Date(mtimeMs).toISOString());
    const sortTs = Number.isNaN(Date.parse(updatedAt)) ? mtimeMs : Date.parse(updatedAt);
    live.set(id, {
      sortTs,
      row: {
        id,
        name: str(meta["name"]),
        model: str(meta["model"]),
        target: str(meta["target"]),
        updatedAt,
        lastTurnIndex: num(meta["lastTurnIndex"]),
        ageDays: Math.max(0, Math.floor((nowMs - mtimeMs) / 86_400_000)),
        evicted: false,
      },
    });
  }

  // Fall-through merge: durable summaries for ids with no live metadata.
  // Derived from the HARNESS dir, never from dirname(sessionRoot): an
  // overridden session root can sit anywhere, and its parent is not ours to
  // read. Summaries are masked like every other served payload.
  const indexDir = resolveContained(harnessDir, join(".crewhaus", "sessions-index"));
  const evicted: Array<{ row: EvictedSessionRow; sortTs: number }> = [];
  for (const file of indexDir === undefined ? [] : listDirSafe(indexDir)) {
    if (!SESSION_JSON_RE.test(file)) continue;
    const id = file.slice(0, -".json".length);
    if (live.has(id)) continue;
    const summaryPath = indexDir === undefined ? undefined : resolveContained(indexDir, file);
    if (summaryPath === undefined) continue;
    const summary = readJsonSafe(summaryPath);
    if (summary === undefined) continue;
    const summarizedAt = str(summary["summarizedAt"]);
    const parsed = Date.parse(summarizedAt);
    evicted.push({
      sortTs: Number.isNaN(parsed) ? 0 : parsed,
      row: {
        id,
        evicted: true,
        summary: maskDeep(summary) as Record<string, unknown>,
        summarizedAt,
      },
    });
  }

  const rows = [...live.values(), ...evicted].sort((a, b) => b.sortTs - a.sortTs);
  return { sessionRoot: rootInfo, sessions: rows.map((r) => r.row), note: null };
}

// ---------------------------------------------------------------------------
// Transcript envelope
// ---------------------------------------------------------------------------

/**
 * Session-log side-channel kinds surfaced in the metadata gutter.
 *
 * 0.6.0 (design §8.1, §8.3) — the hybrid kinds join it. They can only join
 * it because they are EVENT-LOG kinds with durable `logEvent` calls: this
 * reader walks the session JSONL, never the trace bus, so a trace-only kind
 * would silently never appear. `model_stage` is the shape of a hybrid turn
 * (draft → verify → escalate), `sub_agent_start`/`sub_agent_end` bracket a
 * child run whose spend re-appears as one roll-up accrual inside the
 * bracket, and `judge_verdict` is the gate that decided between them.
 */
export const GUTTER_KINDS: ReadonlySet<string> = new Set([
  "cost_accrual",
  "model_route",
  "permission",
  "user_feedback",
  "recovery",
  "compaction",
  "model_stage",
  "sub_agent_start",
  "sub_agent_end",
  "judge_verdict",
]);

export type TranscriptTurn = {
  readonly role: "user" | "assistant";
  readonly text: string;
  /** 0-based line index in the read window (stable anchor for the UI). */
  readonly line: number;
};

export type TranscriptToolCall = {
  readonly toolUseId: string;
  readonly name: string;
  readonly input: unknown;
  readonly line: number;
  readonly result?: unknown;
  readonly isError: boolean;
};

export type TranscriptGutterItem = {
  readonly kind: string;
  readonly line: number;
  readonly payload: unknown;
};

/** What a synthetic user message the runtime or an operator wrote is. */
export type TranscriptMarkerKind =
  | "wake"
  | "eval-nudge"
  | "provability-nudge"
  | "toolset"
  | "other";

/**
 * A synthetic user message: never a turn, so it is marked instead. `text` is masked like
 * a turn's and flattened onto one line.
 */
export type TranscriptMarker = {
  readonly line: number;
  readonly kind: TranscriptMarkerKind;
  readonly text: string;
};

export type TranscriptView = {
  readonly id: string;
  readonly evicted: boolean;
  readonly turns: readonly TranscriptTurn[];
  readonly tools: readonly TranscriptToolCall[];
  /** The synthetic user messages, in line order. */
  readonly markers: readonly TranscriptMarker[];
  readonly gutter: readonly TranscriptGutterItem[];
  /** Tally of kinds seen but not rendered (unknown/future kinds tolerated). */
  readonly otherKinds: Record<string, number>;
  readonly truncated: boolean;
  readonly lineCount: number;
  readonly tornCount: number;
};

type ContentBlock = {
  type?: string;
  text?: string;
  name?: string;
  id?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as ContentBlock[])
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n");
  }
  return "";
}

/** The lines that are the conversation itself; every other line is side-channel. */
const CONVERSATIONAL_KINDS: ReadonlySet<string> = new Set([
  "user_message",
  "assistant_message",
  "tool_use",
  "tool_result",
]);

/** Free text on one line: controls, format characters and line breaks are spaces. */
function flatText(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * What a synthetic user message is: an operator's wake (`control.synthetic`), the
 * toolset the runtime announced (`toolset`), a nudge answering the nearest earlier
 * side-channel line since the model's last answer when that is an eval or proof verdict
 * or grade, or other.
 */
function markerKindOf(
  payload: Readonly<Record<string, unknown>>,
  side: { readonly kind: string; readonly payload: unknown } | undefined,
): TranscriptMarkerKind {
  const control = payload["control"];
  if (typeof control === "object" && control !== null) {
    if ((control as Record<string, unknown>)["synthetic"] === true) return "wake";
  }
  if (payload["toolset"] !== undefined) return "toolset";
  if (side !== undefined) {
    const gate = (side.payload as { gate?: unknown } | null | undefined)?.gate;
    if (side.kind === "provability_graded" || side.kind === "proof_checked") {
      return "provability-nudge";
    }
    if (side.kind === "judge_verdict" || side.kind === "eval_graded") return "eval-nudge";
    if (side.kind === "verdict" && gate === "provability") return "provability-nudge";
    if (side.kind === "verdict" && gate === "eval") return "eval-nudge";
  }
  return "other";
}

/** For a reader that is given no scrubber. */
const asItIs: TextScrubber = (text) => text;

/** True when a session id string has the on-disk shape. */
export function isSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

/**
 * Parse a transcript `.jsonl` into the per-kind envelope the UI renders:
 * conversational turns, tool_use/tool_result pairs (with `isError`), and a
 * metadata gutter of side-channel kinds. Capped + torn-tolerant; text and
 * payloads pass the credential masker (defense in depth — transcripts are
 * the harness's own data, but a pasted key must still never render), each
 * read whole by `scrub`, the harness's own scrubber, before it is masked.
 */
export function readTranscript(
  sessionRoot: string,
  id: string,
  scrub: TextScrubber = asItIs,
): TranscriptView | undefined {
  // Containment even though `id` is shape-checked upstream: either file may
  // be a symlink pointing out of the session root.
  const logPath = resolveContained(sessionRoot, `${id}.jsonl`);
  const metaPath = resolveContained(sessionRoot, `${id}.json`);
  if (logPath === undefined || metaPath === undefined) return undefined;
  if (!existsSync(logPath) && !existsSync(metaPath)) return undefined;
  const read = readJsonlCapped(logPath);

  const turns: TranscriptTurn[] = [];
  const tools: TranscriptToolCall[] = [];
  const byToolUseId = new Map<string, number>(); // toolUseId → index into tools
  const gutter: TranscriptGutterItem[] = [];
  const markers: TranscriptMarker[] = [];
  const otherKinds: Record<string, number> = {};
  // The latest line that is not part of the conversation, since the model last answered:
  // what a nudge answers.
  let lastSide: { readonly kind: string; readonly payload: unknown } | undefined;

  read.objects.forEach((obj, line) => {
    if (typeof obj !== "object" || obj === null) return;
    const { kind, payload } = obj as { kind?: unknown; payload?: unknown };
    if (typeof kind !== "string") return;
    if (kind === "assistant_message") lastSide = undefined;
    else if (!CONVERSATIONAL_KINDS.has(kind)) lastSide = { kind, payload };

    if (kind === "user_message") {
      const p = (payload ?? {}) as { synthetic?: unknown; content?: unknown };
      const blocks = Array.isArray(p.content) ? (p.content as ContentBlock[]) : [];
      for (const b of blocks) {
        if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const at = byToolUseId.get(b.tool_use_id);
        if (at === undefined) continue;
        const call = tools[at] as TranscriptToolCall;
        tools[at] = {
          ...call,
          result: maskDeep(b.content, scrub),
          isError: b.is_error === true,
        };
      }
      if (p.synthetic === true) {
        markers.push({
          line,
          kind: markerKindOf(p as Readonly<Record<string, unknown>>, lastSide),
          // Masked as it was written, then put on one line.
          text: flatText(String(homeAnswer(textOfContent(p.content), scrub))),
        });
        return;
      }
      const text = textOfContent(p.content);
      const toolResultOnly = blocks.length > 0 && blocks.every((b) => b.type === "tool_result");
      if (!toolResultOnly && (typeof p.content === "string" || text !== "")) {
        turns.push({ role: "user", text: maskText(scrub(text)), line });
      }
      return;
    }

    if (kind === "assistant_message") {
      const content = (payload as { content?: unknown } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const b of content as ContentBlock[]) {
          if (b.type === "tool_use" && typeof b.name === "string") {
            const toolUseId = typeof b.id === "string" ? b.id : `tool_${line}_${tools.length}`;
            byToolUseId.set(toolUseId, tools.length);
            tools.push({
              toolUseId,
              name: b.name,
              input: maskDeep(b.input, scrub),
              line,
              isError: false,
            });
          }
        }
      }
      const text = textOfContent(content);
      if (text !== "") turns.push({ role: "assistant", text: maskText(scrub(text)), line });
      return;
    }

    if (GUTTER_KINDS.has(kind)) {
      gutter.push({ kind, line, payload: maskDeep(payload, scrub) });
      return;
    }

    otherKinds[kind] = (otherKinds[kind] ?? 0) + 1;
  });

  return {
    id,
    evicted: false,
    turns,
    tools,
    markers,
    gutter,
    otherKinds,
    truncated: read.truncated,
    lineCount: read.lineCount,
    tornCount: read.tornCount,
  };
}

/** A block of model thinking inside a raw line: which line, where in it, and what kind. */
export type RawAnnotation = {
  readonly line: number;
  readonly path: readonly (string | number)[];
  readonly label: "thinking" | "redacted-thinking";
};

export type RawTranscript = {
  readonly id: string;
  readonly raw: readonly string[];
  /** The model's thinking blocks the raw lines hold, labelled so a reader knows them. */
  readonly annotations: readonly RawAnnotation[];
  readonly truncated: boolean;
};

/** The thinking blocks of one parsed raw line, at its index. */
function thinkingBlocks(obj: unknown, line: number): RawAnnotation[] {
  if (typeof obj !== "object" || obj === null) return [];
  const { kind, payload } = obj as { kind?: unknown; payload?: unknown };
  if (kind !== "assistant_message") return [];
  const content = (payload as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const out: RawAnnotation[] = [];
  content.forEach((block, i) => {
    const type = (block as { type?: unknown } | null)?.type;
    if (type === "thinking" || type === "redacted_thinking") {
      out.push({
        line,
        path: ["payload", "content", i],
        label: type === "thinking" ? "thinking" : "redacted-thinking",
      });
    }
  });
  return out;
}

/** The `?raw=1` escape hatch: capped raw lines, still masked, with thinking labelled. */
export function readTranscriptRaw(
  sessionRoot: string,
  id: string,
  scrub: TextScrubber = asItIs,
): RawTranscript | undefined {
  const logPath = resolveContained(sessionRoot, `${id}.jsonl`);
  if (logPath === undefined) return undefined;
  if (!existsSync(logPath)) return undefined;
  const read = readJsonlCapped(logPath, MAX_RAW_LINES);
  const annotations = read.rawLines.flatMap((raw, line) => {
    try {
      return thinkingBlocks(JSON.parse(raw), line);
    } catch {
      return [];
    }
  });
  return {
    id,
    raw: read.rawLines.map((l) => maskText(scrub(l))),
    annotations,
    truncated: read.truncated,
  };
}
