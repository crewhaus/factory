/**
 * Delegation rules and what each one did, as files: an owner's rule that lets the control
 * plane decide one narrow kind of decision on its own (#517, #513, module brief 324).
 *
 * | Scope | Rules | Application lines |
 * |---|---|---|
 * | a harness (`merge`, `rollout`, `adopt`) | `.crewhaus/run/control/delegations.jsonl` | `.crewhaus/run/control/delegation-log/` |
 * | the workspace (`assistant`) | `<hangarRoot>/control/delegations.jsonl` | `<hangarRoot>/control/delegation-log/` |
 *
 * Both sit under the runtime-state floor, so no agent tool can write a rule. A rule row is
 * on control-contract's `delegation` machine and restates the whole rule; its keys are a
 * closed set of ids, keyed digests, counts, times and closed codes. Application lines are
 * in size segments on no machine, never compacted, with a closed key set of their own.
 * Each pair shares its root's control lock and claims, so a writer that holds the lock for
 * one compare-and-sets on the decisions and the rules together.
 *
 * Reads take no lock, write nothing and repair nothing: a row with a key outside the
 * closed set, or a move the machine refuses, is left out and reported as an anomaly.
 */
import { join } from "node:path";
import {
  DELEGATION_ACTIONS,
  DELEGATION_LOG_EVENTS,
  DELEGATION_LOG_KEYS,
  DELEGATION_RULE_KEYS,
  DELEGATION_RULE_REASONS,
  DELEGATION_RULE_STATES,
  type DelegationLogLine,
  type DelegationRuleRow,
  HARNESS_ID_RE,
  type SuspendReason,
  type WorkMergeGate,
  type WorkNotMerged,
  isId,
  isRef,
  isStoredActor,
  parseActor,
} from "@crewhaus/control-contract";
import type { SafeFsFailure } from "@crewhaus/tool-safety/fs";
import { type CachedReader, cachedPerPath } from "./fail-closed";
import { type AppendAnswer, type LedgerRecord, foldStanding, withLedgerLock } from "./ledger";
import { type Ledger, controlPaths, harnessLedger } from "./paths";
import type { ActionDecisionRow, LedgerRead } from "./standing-rules";
import { readPage } from "./tail";

/** Where a rule lives: in a harness, or in the workspace (`<hangarRoot>/control/`). */
export type DelegationScopeChoice = "harness" | "workspace";

function workspaceLedger(hangarRoot: string, records: Ledger["records"], machine?: "delegation") {
  return {
    root: hangarRoot,
    records,
    lock: join("control", "lock"),
    claims: join("control", "claims"),
    ...(machine !== undefined ? { machine } : {}),
  } as Ledger;
}

/**
 * The delegation rules of a harness (or of the workspace), on the `delegation` machine.
 *
 * First consumer: control-service's delegation service.
 */
export function delegationsLedger(root: string, scope: DelegationScopeChoice = "harness"): Ledger {
  return scope === "workspace"
    ? workspaceLedger(root, { file: join("control", "delegations.jsonl") }, "delegation")
    : harnessLedger(root, { file: controlPaths(root).delegationsFile }, { machine: "delegation" });
}

/**
 * The application lines of a harness's (or the workspace's) delegation rules: size
 * segments, no machine, never compacted.
 *
 * First consumer: control-service's delegation service.
 */
export function delegationLogLedger(
  root: string,
  scope: DelegationScopeChoice = "harness",
): Ledger {
  return scope === "workspace"
    ? workspaceLedger(root, { dir: join("control", "delegation-log") })
    : harnessLedger(root, { dir: controlPaths(root).delegationLogDir });
}

const BOOKKEEPING = new Set(["claim", "gen", "repaired"]);
const RULE_KEYS: ReadonlySet<string> = new Set(DELEGATION_RULE_KEYS);
const LOG_KEYS: ReadonlySet<string> = new Set(DELEGATION_LOG_KEYS);

/** A value from a closed list, a count, a digest or a name: what a content-free row holds. */
const CODE_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const REVISION_RE = /^sha256:[0-9a-f]{64}$/;
/** A narrowing value of a rule's scope: a binding name, a glob or a branch. Never prose. */
const SCOPE_TEXT_RE = /^[A-Za-z0-9._*?/{}[\],!@:+=-]{1,200}$/;
const SUBJECT_REVISION_RE = /^[A-Za-z0-9:_.-]{1,200}$/;

const isInstant = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
};
const isPositive = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const optional = (value: unknown, check: (v: unknown) => boolean): boolean =>
  value === undefined || check(value);
const oneOf =
  (list: readonly string[]) =>
  (value: unknown): boolean =>
    typeof value === "string" && list.includes(value);

function withoutBookkeeping(row: LedgerRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    if (!BOOKKEEPING.has(name)) out[name] = value;
  }
  return out;
}

function onlyKeys(record: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => keys.has(key));
}

function isScopeValue(value: unknown): boolean {
  if (typeof value === "string") return SCOPE_TEXT_RE.test(value);
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  return (
    Array.isArray(value) &&
    value.length <= 50 &&
    value.every((item) => typeof item === "string" && SCOPE_TEXT_RE.test(item))
  );
}

/**
 * Whether rule terms hold only the closed fields, each content-free.
 *
 * First consumers: {@link delegationRuleOf} and a delegation request's reader.
 */
export function isDelegationTerms(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!onlyKeys(value, new Set(["days", "maxUses", "scope"]))) return false;
  if (!isPositive(value["days"]) || (value["days"] as number) > 90) return false;
  if (!optional(value["maxUses"], isPositive)) return false;
  const scope = value["scope"];
  if (scope === undefined) return true;
  if (!isRecord(scope)) return false;
  return Object.entries(scope).every(([name, item]) => CODE_RE.test(name) && isScopeValue(item));
}

function isScope(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  if (keys[0] === "harness") return HARNESS_ID_RE.test(String(value["harness"]));
  const many = value["harnesses"];
  return (
    keys[0] === "harnesses" &&
    Array.isArray(many) &&
    many.every((id) => typeof id === "string" && HARNESS_ID_RE.test(id))
  );
}

/** An owner is a person: a member's `prn_` or a local user's keyed digest, never a system actor. */
function isOwner(value: unknown): boolean {
  const form = parseActor(value)?.form;
  return form === "principal" || form === "stored-local";
}

/**
 * A row as a delegation rule, or `undefined` when it is not one: every key in the closed
 * set, every value of its declared shape.
 *
 * First consumer: {@link readDelegations}.
 */
export function delegationRuleOf(row: LedgerRecord): DelegationRuleRow | undefined {
  const r = withoutBookkeeping(row);
  const ok =
    onlyKeys(r, RULE_KEYS) &&
    r["v"] === 1 &&
    isInstant(r["at"]) &&
    isId("rule", r["id"]) &&
    oneOf(DELEGATION_RULE_STATES)(r["state"]) &&
    r["kind"] === "delegate" &&
    oneOf(DELEGATION_ACTIONS)(r["action"]) &&
    isPositive(r["revision"]) &&
    isScope(r["scope"]) &&
    isDelegationTerms(r["terms"]) &&
    HEX64_RE.test(String(r["termsDigest"])) &&
    REVISION_RE.test(String(r["ceilingDigest"])) &&
    REVISION_RE.test(String(r["policyRevision"])) &&
    HEX64_RE.test(String(r["consequencesDigest"])) &&
    optional(r["hostDigest"], (v) => HEX64_RE.test(String(v))) &&
    isInstant(r["expiresAt"]) &&
    optional(r["maxUses"], isPositive) &&
    isOwner(r["owner"]) &&
    optional(r["by"], isStoredActor) &&
    optional(r["decision"], (v) => isId("dec", v)) &&
    optional(r["reason"], oneOf(DELEGATION_RULE_REASONS)) &&
    isId("cmd", r["cmd"]);
  return ok ? (r as DelegationRuleRow) : undefined;
}

function isGateLine(value: unknown): boolean {
  return (
    isRecord(value) &&
    onlyKeys(
      value,
      new Set(["gate", "outcome", "boundTo", "evidence", "at", "freshUntil", "reason"]),
    ) &&
    CODE_RE.test(String(value["gate"])) &&
    CODE_RE.test(String(value["outcome"])) &&
    typeof value["boundTo"] === "string" &&
    SUBJECT_REVISION_RE.test(value["boundTo"]) &&
    Array.isArray(value["evidence"]) &&
    value["evidence"].length <= 20 &&
    value["evidence"].every(isRef) &&
    typeof value["at"] === "string" &&
    Number.isFinite(Date.parse(value["at"])) &&
    typeof value["freshUntil"] === "string" &&
    optional(value["reason"], (v) => CODE_RE.test(String(v)))
  );
}

/** A plan or a watch: a small object of ids, codes, digests, counts and times only. */
function isContentFree(value: unknown, depth = 0): boolean {
  if (depth > 3) return false;
  if (typeof value === "string") return SCOPE_TEXT_RE.test(value);
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) {
    return value.length <= 20 && value.every((item) => isContentFree(item, depth + 1));
  }
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= 20 &&
    entries.every(
      ([name, item]) => /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(name) && isContentFree(item, depth + 1),
    )
  );
}

/**
 * A row as an application line, or `undefined` when it is not one.
 *
 * First consumer: {@link readDelegationLog}.
 */
export function delegationLogLineOf(
  row: Readonly<Record<string, unknown>>,
): DelegationLogLine | undefined {
  const r = row as Record<string, unknown>;
  const subject = r["subject"];
  const ok =
    onlyKeys(r, LOG_KEYS) &&
    r["v"] === 1 &&
    isInstant(r["at"]) &&
    oneOf(DELEGATION_LOG_EVENTS)(r["event"]) &&
    isId("rule", r["rule"]) &&
    isPositive(r["revision"]) &&
    optional(r["decision"], (v) => isId("dec", v)) &&
    optional(
      subject,
      (v) =>
        isRecord(v) &&
        onlyKeys(v, new Set(["ref", "revision"])) &&
        isRef(v["ref"]) &&
        SUBJECT_REVISION_RE.test(String(v["revision"])),
    ) &&
    optional(r["gates"], (v) => Array.isArray(v) && v.length <= 11 && v.every(isGateLine)) &&
    optional(r["plan"], (v) => isRecord(v) && isContentFree(v)) &&
    optional(r["watch"], (v) => isRecord(v) && isContentFree(v)) &&
    optional(r["cmd"], (v) => isId("cmd", v)) &&
    optional(r["appliedBy"], isStoredActor) &&
    optional(r["reason"], (v) => CODE_RE.test(String(v)));
  return ok ? (r as DelegationLogLine) : undefined;
}

/**
 * Every delegation rule of a harness (or of the workspace), as its newest legal move leaves it,
 * also while that move has no line yet: a tolerant fold that takes no lock and writes nothing. A
 * row with a key outside the closed set, or of another shape, and a rule whose newest move cannot
 * be read, is left out and reported, the last by id in `unread` too; an illegal move is kept on
 * disk and reported, never applied.
 *
 * First consumers: the delegation service, `crewhaus delegations`, Home.
 */
export function readDelegations(
  root: string,
  scope: DelegationScopeChoice = "harness",
): LedgerRead<DelegationRuleRow> {
  const fold = foldStanding(delegationsLedger(root, scope));
  if (!fold.ok) {
    return fold.code === "not-found"
      ? { state: "absent" }
      : { state: "unreadable", reason: fold.reason };
  }
  if (fold.records === 0 && fold.gaps.length === 0) return { state: "absent" };
  const rows: DelegationRuleRow[] = [];
  const anomalies: string[] = [];
  for (const object of fold.objects.values()) {
    const row = delegationRuleOf(object.record);
    if (fold.unread.has(object.id)) anomalies.push(`${object.id}: its newest move cannot be read`);
    else if (row !== undefined) rows.push(row);
    else anomalies.push(`${object.id}: the row is not a delegation rule`);
  }
  for (const anomaly of fold.anomalies) {
    anomalies.push(
      `${anomaly.id}: a row moving ${anomaly.from ?? "nothing"} to ${anomaly.to ?? "nothing"} is not a move its machine allows`,
    );
  }
  if (fold.gaps.length > 0) anomalies.push(`${fold.gaps.length} line(s) cannot be read`);
  const unread = fold.unread.size > 0 ? { unread: fold.unread } : {};
  return { state: "present", rows, anomalies, ...unread };
}

/**
 * {@link readDelegations} behind a one-second cache per path, by the injected clock: what
 * every application reads. The effect reads uncached, so a revoke between a check and
 * the effect always wins. Synchronous, no lock, nothing created.
 *
 * First consumer: the delegation service's sweep.
 */
export function createDelegationReader(
  options: { readonly now?: () => number; readonly scope?: DelegationScopeChoice } = {},
): CachedReader<LedgerRead<DelegationRuleRow>> {
  const scope = options.scope ?? "harness";
  return cachedPerPath((root) => readDelegations(root, scope), options.now ?? (() => Date.now()));
}

/**
 * Append one application line, under the root's control lock, after checking it against
 * the closed key set: a line that is not one is refused and nothing is written.
 *
 * First consumer: the delegation service.
 */
export async function appendDelegationLog(
  root: string,
  line: DelegationLogLine,
  scope: DelegationScopeChoice = "harness",
): Promise<AppendAnswer> {
  if (delegationLogLineOf(line as unknown as Record<string, unknown>) === undefined) {
    throw new TypeError("control-records: an application line outside its closed key set");
  }
  return withLedgerLock(delegationLogLedger(root, scope), (lockedAppend) =>
    lockedAppend(line as unknown as LedgerRecord),
  );
}

/** What {@link withDelegationLog} hands its body: the log whole, and an append that holds the lock. */
export type DelegationLogSection = {
  /** Every application line, oldest first, read under the lock; a landed append joins it. */
  readonly lines: readonly DelegationLogLine[];
  /**
   * `false` when a whole segment of the log could not be read, so a claimed use may be
   * missing from `lines`: a caller that counts uses acts on nothing then. One line that
   * could not be read (a torn last line, sealed) leaves it `true`.
   */
  readonly complete: boolean;
  /** What could not be read, one sentence each, never a value from a line. */
  readonly anomalies: readonly string[];
  /**
   * Append one line inside the section, checked against the closed key set as
   * {@link appendDelegationLog} checks it (a line outside it throws `TypeError` and writes
   * nothing).
   */
  readonly append: (line: DelegationLogLine) => AppendAnswer;
};

/**
 * Run `fn` holding the application log's lock, over the log read whole under that lock,
 * so a check of the log and the line it writes are one step: no other writer's line lands
 * between them. Answers what `fn` answers, or the lock's `SafeFsFailure`.
 *
 * The lock is the root's one control lock, which the decisions and the rules share, and it
 * is not re-entrant: inside `fn` nothing may take it again. No `casAppend` or
 * `casAppendLocked` on another ledger, no {@link appendDelegationLog}, nothing that opens or
 * supersedes a decision: write through `append` only. Lock-free reads of the root's own
 * records are fine inside `fn` (their writers take this same lock, so a read here is
 * ordered with them); a host call or any other slow read is not.
 *
 * First consumer: control-service's delegated executor, which claims a rule's use here.
 */
export async function withDelegationLog<T>(
  root: string,
  fn: (section: DelegationLogSection) => Promise<T> | T,
  scope: DelegationScopeChoice = "harness",
): Promise<T | SafeFsFailure> {
  return withLedgerLock(delegationLogLedger(root, scope), (lockedAppend) => {
    const read = readDelegationLog(root, { scope });
    const lines: DelegationLogLine[] = read.state === "present" ? [...read.lines] : [];
    const anomalies = read.state === "present" ? read.anomalies : [];
    const append = (line: DelegationLogLine): AppendAnswer => {
      if (delegationLogLineOf(line as unknown as Record<string, unknown>) === undefined) {
        throw new TypeError("control-records: an application line outside its closed key set");
      }
      const answer = lockedAppend(line as unknown as LedgerRecord);
      if (answer.ok) lines.push(line);
      return answer;
    };
    return fn({ lines, append, complete: logComplete(anomalies), anomalies });
  });
}

/**
 * The anomaly a log read reports for a segment it could not read at all.
 *
 * First consumer: {@link logComplete}.
 */
export const SEGMENT_UNREADABLE = "a segment of the application log cannot be read";

/**
 * Whether a log read is whole enough to count uses from: no segment of it was unreadable.
 * A single unreadable line (a sealed torn line) does not make it incomplete. Pure.
 *
 * First consumers: the delegated executor's claim and the apply pass.
 */
export function logComplete(anomalies: readonly string[]): boolean {
  return !anomalies.includes(SEGMENT_UNREADABLE);
}

export type DelegationLogRead =
  | { readonly state: "absent" }
  | {
      readonly state: "present";
      /** Oldest first. */
      readonly lines: readonly DelegationLogLine[];
      /** Lines left out, one sentence each, never a value from a line. */
      readonly anomalies: readonly string[];
      /** Older lines lie past the cap. */
      readonly truncated: boolean;
    };

/** Lines read per page. */
const LOG_PAGE = 512;

/**
 * The application lines, oldest first: a raw read, page by page from the newest end,
 * with no lock and no write. `maxLines` caps a view, and `truncated` says so; the write
 * path reads whole (no cap). A line outside the closed key set is left out and reported.
 *
 * First consumers: the sweep (whole) and `delegations.get` (capped).
 */
export function readDelegationLog(
  root: string,
  options: { readonly scope?: DelegationScopeChoice; readonly maxLines?: number } = {},
): DelegationLogRead {
  const ledger = delegationLogLedger(root, options.scope ?? "harness");
  const cap = options.maxLines ?? Number.POSITIVE_INFINITY;
  const newestFirst: DelegationLogLine[] = [];
  const anomalies: string[] = [];
  let before: Parameters<typeof readPage>[1]["before"];
  let truncated = false;
  let any = false;
  for (;;) {
    const page = readPage(ledger, { limit: LOG_PAGE, ...(before !== undefined ? { before } : {}) });
    for (const gap of page.gaps) {
      if (gap.reason === "unreadable" && gap.bytes === 0 && "detail" in gap) {
        anomalies.push(SEGMENT_UNREADABLE);
      } else {
        anomalies.push("a line of the application log cannot be read");
      }
    }
    for (const item of page.items) {
      any = true;
      if (newestFirst.length >= cap) {
        truncated = true;
        break;
      }
      const line = delegationLogLineOf(item.record);
      if (line === undefined) anomalies.push("a line is not an application line");
      else newestFirst.push(line);
    }
    if (truncated || page.next === undefined) break;
    before = page.next;
  }
  if (!any && anomalies.length === 0) return { state: "absent" };
  return { state: "present", lines: newestFirst.reverse(), anomalies, truncated };
}

/**
 * How many times a rule has acted: its `acted` lines, every revision counted.
 *
 * First consumer: the sweep's use cap.
 */
export function ruleUses(lines: readonly DelegationLogLine[], rule: string): number {
  let uses = 0;
  for (const line of lines) if (line.event === "acted" && line.rule === rule) uses += 1;
  return uses;
}

/** The lines that close a claim: the action ran, or it was refused. */
const CLOSES_CLAIM: ReadonlySet<string> = new Set(["acted", "refused"]);

/** A claim no line has settled: where its `decided` line is, and the command that wrote it. */
export type OpenClaim = { readonly at: number; readonly cmd: string | undefined };

/**
 * The claims still in flight, by decision. A decision's last `decided` line is open
 * until an `acted` or `refused` line after it settles it, and only a line its own
 * command wrote (the same `cmd`) settles it: a line any other writer logs for that
 * decision leaves the claim counted. Pure.
 *
 * First consumers: {@link claimedLog}, and the delegated executor, which acts on no
 * decision that already holds an open claim.
 */
export function openClaims(lines: readonly DelegationLogLine[]): Map<string, OpenClaim> {
  const open = new Map<string, OpenClaim>();
  lines.forEach((line, at) => {
    if (line.decision === undefined) return;
    if (line.event === "decided") {
      open.set(line.decision, { at, cmd: line.cmd });
      return;
    }
    if (!CLOSES_CLAIM.has(line.event)) return;
    const claim = open.get(line.decision);
    if (claim !== undefined && claim.cmd === line.cmd) open.delete(line.decision);
  });
  return open;
}

/**
 * The application log as a use cap and a one-at-a-time condition read it: every claimed
 * use counts. A decision with an open claim ({@link openClaims}) is in flight; its
 * `decided` line reads here as `acted` (in this view only, never written), and an
 * `outcome-unknown` line of an in-flight decision is left out, so each claim counts
 * once. Settled lines are as they are. Pure.
 *
 * First consumers: the delegated executor's claim and the apply pass's checks.
 */
export function claimedLog(lines: readonly DelegationLogLine[]): DelegationLogLine[] {
  const open = openClaims(lines);
  const out: DelegationLogLine[] = [];
  lines.forEach((line, at) => {
    const claim = line.decision !== undefined ? open.get(line.decision) : undefined;
    if (claim !== undefined && line.event === "outcome-unknown") return;
    out.push(claim !== undefined && claim.at === at ? { ...line, event: "acted" } : line);
  });
  return out;
}

/**
 * The events that end the watch of an action a rule took, each with why the rule is paused then
 * when a rollback had begun: how it ended, or that a person kept the change.
 */
const ENDS_WATCH: Readonly<Record<string, SuspendReason>> = Object.freeze({
  kept: "paused-by-member",
  "rolled-back": "rolled-back",
  "rollback-failed": "rollback-failed",
  "superseded-by-person": "paused-by-member",
});

/**
 * The commands whose watch the log says is over: kept, rolled back, a rollback that could not
 * finish, or taken over by a person. A rollback under way ends none.
 *
 * First consumers: the apply pass, the merge gates, and the inbox's rollback alert.
 */
export function endedWatches(lines: readonly DelegationLogLine[]): Set<string> {
  const ended = new Set<string>();
  for (const line of lines) {
    if (line.cmd !== undefined && Object.hasOwn(ENDS_WATCH, line.event)) ended.add(line.cmd);
  }
  return ended;
}

/**
 * Why the end of a command's watch pauses its rule; `undefined` while the watch is open.
 *
 * First consumers: {@link rollbackPauseOf}, and the apply pass.
 */
export function pauseOfEnd(
  lines: readonly DelegationLogLine[],
  cmd: string,
): SuspendReason | undefined {
  const end = lines.find((line) => line.cmd === cmd && Object.hasOwn(ENDS_WATCH, line.event));
  return end === undefined ? undefined : ENDS_WATCH[end.event];
}

/**
 * Why a rule is paused by a rollback, as the log has it, and since when (epoch ms, when the
 * newest one began): `rollback-pending` while one of them is under way, else how the newest one
 * ended. A row of the rule written later is its owner's word, and stands. `undefined` when no
 * rollback of the rule was followed.
 *
 * First consumers: the apply pass, the delegated executor, and the inbox's paused-rule alert.
 */
export function rollbackPauseOf(
  lines: readonly DelegationLogLine[],
  rule: string,
): { readonly reason: SuspendReason; readonly since: number } | undefined {
  const begun = lines.filter(
    (line) => line.rule === rule && line.event === "rollback-pending" && line.cmd !== undefined,
  );
  const newest = begun.at(-1);
  if (newest === undefined) return undefined;
  const ends = begun.map((line) => pauseOfEnd(lines, line.cmd as string));
  const isOpen = ends.includes(undefined);
  return {
    reason: isOpen ? "rollback-pending" : (ends.at(-1) as SuspendReason),
    since: Date.parse(newest.at),
  };
}

/** One gate's answer, as an application line holds it. */
type DelegationLogGate = NonNullable<DelegationLogLine["gates"]>[number];

/**
 * The commit a merge gate judged, as its evidence names it.
 *
 * First consumers: the merge gates, and {@link refusingGateOf}.
 */
export const commitRefOf = (harnessId: string, sha: string): string => `${harnessId}/commit/${sha}`;

/** Whether a gate says that a held-out check failed. */
const isFailedCheck = (g: DelegationLogGate): boolean =>
  g.gate === "held_out" && g.outcome === "fail" && g.reason === "checks_failed";

/** Whether a gate says that Home's own checks ran: they all passed, or one of them failed. */
const ranChecks = (g: DelegationLogGate): boolean =>
  isFailedCheck(g) || (g.gate === "held_out" && g.outcome === "pass");

/**
 * What a person is told before a merge by hand: why a rule did not merge it, or `undefined` when
 * no gate stood in the way. Pure.
 *
 * The facts are those of the newest line that holds gates and is about this decision's subject at
 * its head commit. A line without gates says why a rule did not act, and ends no search. A line
 * about this very revision counts before any for an earlier base, and `earlierBase` says which it
 * was. `head` is the item's published commit; without it, only this revision's lines count.
 *
 * A held-out check that failed on that commit comes first, until a later pass runs Home's checks
 * and they pass: a pass that ran none takes nothing back. The gate that stops the rule is then in
 * `also`.
 *
 * `passed` is whether the item's own record holds a whole pass for this revision, of exactly the
 * held-out checks in force. Without it, nothing here says that the change was checked.
 *
 * First consumers: the Work card's merge, the inbox's reason and `crewhaus workspace show`.
 */
export function refusingGateOf(
  lines: readonly DelegationLogLine[],
  decision: Pick<ActionDecisionRow, "id" | "subject">,
  head: string | undefined,
  passed = false,
): WorkNotMerged | undefined {
  const { id, subject } = decision;
  const commit =
    head === undefined ? undefined : commitRefOf(subject.ref.split("/")[0] as string, head);
  const isPresent = (l: DelegationLogLine): boolean =>
    l.decision === id ||
    (l.subject?.ref === subject.ref && l.subject.revision === subject.revision);
  const isOfHead = (l: DelegationLogLine): boolean =>
    commit !== undefined &&
    l.subject?.ref === subject.ref &&
    l.gates?.some((g) => g.evidence.includes(commit)) === true;
  const about = lines.filter((l) => l.gates !== undefined && (isPresent(l) || isOfHead(l)));
  const newest = (among: readonly DelegationLogLine[]): DelegationLogLine | undefined =>
    among.findLast(isPresent) ?? among.at(-1);
  const last = newest(about);
  const ran = newest(about.filter((l) => l.gates?.some(ranChecks)));
  const said = (g: DelegationLogGate, line: DelegationLogLine | undefined): WorkMergeGate => ({
    gate: g.gate,
    ...(g.reason !== undefined ? { reason: g.reason } : {}),
    ...(line !== undefined && !isPresent(line) ? { earlierBase: true as const } : {}),
  });
  const failed = ran?.gates?.find(isFailedCheck);
  const stops = last?.gates?.find(
    (g) => g.outcome !== "pass" && (failed === undefined || g.gate !== "held_out"),
  );
  if (failed !== undefined) {
    return {
      ...said(failed, ran),
      ...(stops !== undefined ? { also: said(stops, last) } : {}),
      ran: true,
    };
  }
  if (last === undefined || stops === undefined) return undefined;
  const isChecked = passed && ran === last && isPresent(last);
  return {
    ...said(stops, last),
    ...(isChecked ? { checked: true as const } : ran !== undefined ? { ran: true as const } : {}),
  };
}
