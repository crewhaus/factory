/**
 * Which evidence the owner's accept policy counts as observed: only a person's own words,
 * quoted exactly, from a conversation a person started outside the proposer's family. A
 * label is the writer's say-so, so an `observed` entry counts only when all of these hold:
 *
 * - its `ref` is `session:<session id>#<line>`, exactly: a session id as the session log
 *   names it (`sess_` and 16 lowercase hex) and the 1-based line of that log, numbered as
 *   `EventQuery` numbers it. Every other ref is evidence for people to read and never
 *   accepts on its own (a run, a session without a line, an adopted item);
 * - its `quote` is 12 to 500 characters with one that is not a space;
 * - the proposer is known: its top run has a row in the runs ledger, and the ledger reads
 *   whole. A ledger that cannot be read whole counts nothing;
 * - the proposer's session root is known: the directory the runtime writes the proposing
 *   run's session logs to and keeps that run's file tools from writing
 *   (`Proposer.sessionRoot`). Without one, nothing counts;
 * - that line, read from `<session root>/<id>.jsonl` (contained, a regular file, never
 *   through a link, within {@link EVIDENCE_LOG_MAX_BYTES}), is a person's message: a
 *   `user_message` the runtime wrote, at the top level of the conversation (outside every
 *   sub-agent and crew turn), with text content only, no synthetic or toolset mark, and a
 *   `source` of `api` or `channel`. The runtime writes those on a job's input, on every
 *   managed turn's message and on every channel turn's message the classifier did not
 *   replace, a heartbeat's and an MCP caller's included, so the source alone never shows
 *   that a person sent it: the run's rows, below, do. A line with no `source`, or any other,
 *   never counts, and neither does text that starts as the boundary classifier's redaction
 *   notice does. Every line before it is a log line, so nothing is skipped to reach it;
 * - the line names its run, and that run is in the ledger with a row naming this session;
 * - a person started that run through a door that knows who they are: one of its rows came
 *   through Home or Slack (a linked member, `prn_…`), none came through any other door, and
 *   none names a work item (a work item's first message is composed by the runtime);
 * - when that run starts an earlier run again (`attemptOf`), the earlier run passes the same
 *   test, all the way back, and is in the ledger: a run started again carries the earlier
 *   run's input, so it counts only when a person wrote that input;
 * - a run that resumes a reply after an approval never counts: it repeats the parked run's
 *   message, and the parked run's own line, with its own rows, is the one to quote;
 * - the run and the session are outside the proposer's family (below);
 * - the quote is found, character for character, in the message's text.
 *
 * Only the message a person sent through a door counts: a Home run's input as the runtime
 * took it, or a linked member's channel message. A harness turn, a runtime notice, a judge's
 * feedback, another loop's seed, a tool result, a sub-agent's conversation (it has no ledger
 * row), a service- or system-started run, and a quote that differs by a single character
 * never count. It shows the words came from that person, not that they justify the proposal.
 *
 * The proposer's family is never evidence, a run citing itself being the label again:
 *
 * - the top run, the run it continues, and the runs those continue or belong to;
 * - every run that belongs to the top run, or to the same root as the top run;
 * - the proposer's own session, and every run whose rows name one of the family's sessions,
 *   with that run's sessions in turn;
 * - every run started again from a run of the family, and every run a run of the family
 *   starts again.
 *
 * Ids are compared as exact strings against the ledger's values, whatever the filesystem.
 * Reads only, and nothing read leaves this module: it answers a boolean.
 */
import { closeSync, readSync } from "node:fs";
import { buildRedactionNotice } from "@crewhaus/boundary-classifier";
import {
  CANONICAL_RUN_ID_RE,
  type CursorPosition,
  SESSION_ID_PATTERN,
  type WorkAssessment,
  isId,
  starterOf,
} from "@crewhaus/control-contract";
import { readPage, runsLedger } from "@crewhaus/control-records";
import { openForReadFd } from "@crewhaus/tool-safety/fs";
import { isHypothesis } from "./assessment";

/** A quoted message: its session (the contract's session-id grammar) and its 1-based line. */
const SESSION_REF_RE = new RegExp(`^session:(${SESSION_ID_PATTERN})#([1-9][0-9]{0,8})$`);

/** The shortest quote that counts: a word or two proves nothing. */
export const EVIDENCE_QUOTE_MIN = 12;
/** The longest quote, as the evidence schema caps it. */
export const EVIDENCE_QUOTE_MAX = 500;

/**
 * The most bytes of session log one check reads, across every ref it is given. A line past
 * it counts nothing.
 */
export const EVIDENCE_LOG_MAX_BYTES = 32 * 1024 * 1024;

const PAGE = 1000;
const CHUNK = 64 * 1024;

/** The payload keys a person's message carries; any other key means the runtime wrote it. */
const PERSON_PAYLOAD_KEYS: ReadonlySet<string> = new Set(["content", "source", "directive"]);
/**
 * The `source` a person's message carries: `api` (a job's input or a managed turn's message)
 * or `channel` (a channel turn's message the classifier did not replace). It is needed and
 * never enough: the run's rows say whether a person sent it. A message with no `source` (a
 * later loop's seed, a direct chat, the classifier's notice) never counts.
 */
const PERSON_SOURCES: ReadonlySet<unknown> = new Set(["api", "channel"]);
/**
 * The start of the notice the boundary classifier puts in place of a message it redacts: the
 * notice for no rules, without its closing `]`. A message that starts with it is the
 * classifier's text, never a person's.
 */
export const REDACTION_NOTICE_PREFIX = buildRedactionNotice([]).slice(0, -1);
/** Kinds that open and close a nested transcript (a sub-agent's or a crew turn's). */
const NEST_OPEN: ReadonlySet<string> = new Set(["sub_agent_start", "a2a_turn_start"]);
const NEST_CLOSE: ReadonlySet<string> = new Set(["sub_agent_end", "a2a_turn_end"]);

/** What the runs ledger says about each run, from all its rows. */
type RunFacts = {
  readonly sessions: Set<string>;
  readonly related: Set<string>;
  /** The runs this one starts again (`attemptOf`). */
  readonly attempts: Set<string>;
  /** A row came through a door that knows the person (Home, Slack). */
  person: boolean;
  /**
   * A row came through any other door, resumed a reply after an approval, or carried a
   * trigger that cannot be read.
   */
  otherDoor: boolean;
  /** A channel row with no linked member as its sender. */
  unlinkedChannel: boolean;
  /** A row names a work item. */
  workItem: boolean;
};

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One page of the runs ledger, newest first: `readPage`'s shape. */
export type LedgerPageReader = typeof readPage;

/**
 * Every run row, folded per run. A page that throws or reports a gap answers `undefined`:
 * a ledger read in part could leave out the very row that makes a run the proposer's own.
 */
function readRuns(
  harnessDir: string,
  read: LedgerPageReader,
  pageSize: number,
): ReadonlyMap<string, RunFacts> | undefined {
  const out = new Map<string, RunFacts>();
  const ledger = runsLedger(harnessDir);
  let before: CursorPosition | undefined;
  try {
    for (;;) {
      const page = read(ledger, {
        limit: pageSize,
        ...(before !== undefined ? { before } : {}),
      });
      if (page.gaps.length > 0) return undefined;
      for (const { record } of page.items) {
        const id = record["id"];
        if (typeof id !== "string" || !CANONICAL_RUN_ID_RE.test(id)) continue;
        let facts = out.get(id);
        if (facts === undefined) {
          facts = {
            sessions: new Set(),
            related: new Set(),
            attempts: new Set(),
            person: false,
            otherDoor: false,
            unlinkedChannel: false,
            workItem: false,
          };
          out.set(id, facts);
        }
        foldRow(facts, record);
      }
      if (page.next === undefined) break;
      before = page.next;
    }
  } catch {
    return undefined;
  }
  return out;
}

function foldRow(facts: RunFacts, record: Readonly<Record<string, unknown>>): void {
  const session = record["session"];
  if (typeof session === "string") facts.sessions.add(session);
  for (const key of ["continues", "parent", "attemptOf"] as const) {
    const other = record[key];
    if (typeof other === "string") facts.related.add(other);
  }
  const attemptOf = record["attemptOf"];
  if (attemptOf !== undefined) {
    if (typeof attemptOf === "string") facts.attempts.add(attemptOf);
    else facts.otherDoor = true;
  }
  if (record["workItem"] !== undefined) facts.workItem = true;
  const trigger = record["trigger"];
  if (trigger === undefined) return;
  if (!isRecord(trigger)) {
    facts.otherDoor = true;
    return;
  }
  if (trigger["workItem"] !== undefined) facts.workItem = true;
  const via = trigger["via"];
  // A person's door that names who they are: Home or Slack. Any process running as the
  // harness's user can reach the CLI's, so it proves no person here.
  if (starterOf(via) === "person" && via !== "cli") facts.person = true;
  else if (via !== undefined) facts.otherDoor = true;
  // A resumed reply repeats the parked run's message: only the parked run's rows say who wrote it.
  if (trigger["kind"] === "approval-resume") facts.otherDoor = true;
  if (trigger["kind"] === "channel") {
    const source = trigger["source"];
    if (!isRecord(source) || !isId("prn", source["senderRef"])) facts.unlinkedChannel = true;
  }
}

/**
 * A person started `run` through Home or Slack, it is not a work item's, and every run it
 * starts again passes the same test, is in the ledger and is outside `self`.
 */
function personStarted(
  run: string,
  all: ReadonlyMap<string, RunFacts>,
  self: ReadonlySet<string>,
  seen: Set<string> = new Set(),
): boolean {
  if (seen.has(run) || self.has(run)) return false;
  seen.add(run);
  const facts = all.get(run);
  if (facts === undefined) return false;
  if (!facts.person || facts.otherDoor || facts.unlinkedChannel || facts.workItem) return false;
  for (const earlier of facts.attempts) {
    if (!personStarted(earlier, all, self, seen)) return false;
  }
  return true;
}

/**
 * The runs and sessions a proposal may not cite: the proposer's whole run family, grown to a
 * fixed point over the ledger's `continues`, `parent`, `attemptOf` and `session` facts, both
 * ways.
 */
function selfOf(
  proposer: Proposer,
  runs: ReadonlyMap<string, RunFacts>,
): {
  readonly runs: ReadonlySet<string>;
  readonly sessions: ReadonlySet<string>;
} {
  const selfRuns = new Set<string>([proposer.run]);
  const sessions = new Set<string>();
  if (proposer.continues !== undefined) selfRuns.add(proposer.continues);
  if (proposer.session !== undefined) sessions.add(proposer.session);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [id, facts] of runs) {
      const mine =
        selfRuns.has(id) ||
        [...facts.related].some((r) => selfRuns.has(r)) ||
        [...facts.sessions].some((s) => sessions.has(s));
      if (!mine) continue;
      for (const r of [id, ...facts.related]) {
        if (!selfRuns.has(r)) {
          selfRuns.add(r);
          grew = true;
        }
      }
      for (const s of facts.sessions) {
        if (!sessions.has(s)) {
          sessions.add(s);
          grew = true;
        }
      }
    }
  }
  return { runs: selfRuns, sessions };
}

/** A log line parsed as a JSON object, else `undefined`. */
function parseObject(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** How many bytes of session log this check may still read. */
type Budget = { left: number };

/**
 * Line `n` of a session log, as `EventQuery` numbers it (split on `\n`, 1-based, a blank
 * line numbered and skipped), when it ends in `\n`, sits at nesting depth 0, and every
 * non-blank line before it is a JSON object with a string `kind`. Streamed through a
 * contained descriptor: no link at the leaf, a regular file, at most `budget.left` bytes.
 */
function readLogLine(
  sessionRoot: string,
  sid: string,
  n: number,
  budget: Budget,
): Readonly<Record<string, unknown>> | undefined {
  const opened = openForReadFd(sessionRoot, `${sid}.jsonl`, {
    maxBytes: "in-parts",
    followLeafSymlink: false,
  });
  if (!opened.ok) return undefined;
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = [];
    let position = 0;
    let lineNo = 0;
    let depth = 0;
    for (;;) {
      if (budget.left <= 0) return undefined;
      const got = readSync(opened.fd, buf, 0, Math.min(CHUNK, budget.left), position);
      if (got === 0) return undefined;
      position += got;
      budget.left -= got;
      const chunk = buf.subarray(0, got);
      let start = 0;
      for (let nl = chunk.indexOf(0x0a, start); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
        const piece = chunk.subarray(start, nl);
        const text = (pending.length === 0 ? piece : Buffer.concat([...pending, piece])).toString(
          "utf8",
        );
        pending = [];
        start = nl + 1;
        lineNo += 1;
        if (lineNo === n) return depth === 0 ? parseObject(text) : undefined;
        if (text.trim() === "") continue;
        const record = parseObject(text);
        const kind = record?.["kind"];
        if (typeof kind !== "string") return undefined;
        if (NEST_OPEN.has(kind)) depth += 1;
        else if (NEST_CLOSE.has(kind)) depth = Math.max(0, depth - 1);
      }
      if (start < got) pending.push(Buffer.from(chunk.subarray(start)));
    }
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * The text of a person's message, when `line` is one: a `user_message` at version 1, with
 * a payload of only `content`, `source` and `directive`, a person's `source`, content that
 * is a string or text blocks only, and no text that starts with
 * {@link REDACTION_NOTICE_PREFIX}. Else `undefined`.
 */
function personText(line: Readonly<Record<string, unknown>>): readonly string[] | undefined {
  if (line["kind"] !== "user_message" || line["version"] !== 1) return undefined;
  const payload = line["payload"];
  if (!isRecord(payload)) return undefined;
  if (Object.keys(payload).some((k) => !PERSON_PAYLOAD_KEYS.has(k))) return undefined;
  if (!PERSON_SOURCES.has(payload["source"])) return undefined;
  const directive = payload["directive"];
  if (directive !== undefined && typeof directive !== "boolean") return undefined;
  const content = payload["content"];
  if (typeof content === "string") return withoutNotice([content]);
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const texts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block["type"] !== "text" || typeof block["text"] !== "string") {
      return undefined;
    }
    if (Object.keys(block).some((k) => k !== "type" && k !== "text")) return undefined;
    texts.push(block["text"]);
  }
  return withoutNotice(texts);
}

/** `texts`, or `undefined` when any of them starts as the classifier's redaction notice. */
function withoutNotice(texts: string[]): string[] | undefined {
  return texts.some((text) => text.startsWith(REDACTION_NOTICE_PREFIX)) ? undefined : texts;
}

/** Who proposes: a run, as its context names it. */
export type Proposer = {
  /** The top run: a sub-agent's parent, else the run itself. */
  readonly run: string;
  /** The session the proposing call ran in. */
  readonly session?: string;
  /** The parked run the top run continues. */
  readonly continues?: string;
  /**
   * The directory the runtime writes the proposing run's session logs to, and keeps that
   * run's file tools from writing (a shell is not stopped): the only place a cited message is
   * read. Absent, nothing counts.
   */
  readonly sessionRoot?: string;
};

export type EvidenceContext = {
  readonly harnessDir: string;
  /** The run proposing. Absent, nothing counts. */
  readonly proposer?: Proposer;
  /** Reads one page of the runs ledger. Default: `readPage`. */
  readonly ledgerReader?: LedgerPageReader;
  /** Rows per ledger page. Default 1000. */
  readonly ledgerPageSize?: number;
  /** The session-log bytes one check may read. Default {@link EVIDENCE_LOG_MAX_BYTES}. */
  readonly logMaxBytes?: number;
};

/**
 * The place in the evidence list of the first `observed` entry that quotes a person's own
 * message exactly, from a run a person started outside the proposer's family: the one thing
 * that lets a feature or a speculative proposal be accepted by the owner's policy.
 * `undefined` when no entry does. It says nothing about any other entry.
 */
export function verifiedObservedEvidence(
  assessment: WorkAssessment | undefined,
  ctx: EvidenceContext,
): number | undefined {
  const quoted: {
    readonly index: number;
    readonly sid: string;
    readonly line: number;
    readonly quote: string;
  }[] = [];
  for (const [index, e] of (assessment?.evidence ?? []).entries()) {
    if (e.label !== "observed" || isHypothesis(e) || typeof e.ref !== "string") continue;
    const m = SESSION_REF_RE.exec(e.ref);
    const quote = e.quote;
    if (
      m === null ||
      typeof quote !== "string" ||
      quote.length < EVIDENCE_QUOTE_MIN ||
      quote.length > EVIDENCE_QUOTE_MAX ||
      !/\S/.test(quote)
    ) {
      continue;
    }
    quoted.push({ index, sid: m[1] as string, line: Number(m[2]), quote });
  }
  if (quoted.length === 0) return undefined;
  // Who the proposer is decides which runs and sessions are its own: unknown, none count.
  const { proposer } = ctx;
  if (proposer === undefined || !CANONICAL_RUN_ID_RE.test(proposer.run)) return undefined;
  const sessionRoot = proposer.sessionRoot;
  if (sessionRoot === undefined || sessionRoot === "") return undefined;
  const all = readRuns(ctx.harnessDir, ctx.ledgerReader ?? readPage, ctx.ledgerPageSize ?? PAGE);
  if (all === undefined || !all.has(proposer.run)) return undefined;
  const self = selfOf(proposer, all);
  const budget: Budget = { left: ctx.logMaxBytes ?? EVIDENCE_LOG_MAX_BYTES };
  for (const { index, sid, line: n, quote } of quoted) {
    if (self.sessions.has(sid)) continue;
    const startedBy = (run: string): boolean =>
      all.get(run)?.sessions.has(sid) === true && personStarted(run, all, self.runs);
    // Read the log only when some run a person started outside the family names the session.
    if (![...all.keys()].some(startedBy)) continue;
    const line = readLogLine(sessionRoot, sid, n, budget);
    if (line === undefined) continue;
    const run = line["run"];
    if (typeof run !== "string" || !startedBy(run)) continue;
    const texts = personText(line);
    if (texts?.some((t) => t.includes(quote))) return index;
  }
  return undefined;
}
