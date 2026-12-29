/**
 * Standing rules: a narrow allow for one tool, made from a decision, that ends on its own.
 *
 * A rule is two things kept together under the harness's control lock: a row in
 * `.crewhaus/run/control/standing-rules.jsonl` (control-records) and an `alwaysAllow`
 * entry in `.crewhaus/settings.json`, in the shape every release reads. The row comes
 * first: until the entry is written the rule allows nothing, and an entry the record
 * names stops matching once no row for its pattern is live (permission-engine's
 * `loadSettingsRules`). Only the harness's owner makes or ends one; the decision service
 * checks that before it calls here.
 *
 * Every rule write first ends the rules past their end: an `expired` row each, and the
 * settings entry of a pattern no live row still names is removed. A read never does.
 *
 * The pattern names exactly the call that was approved (`narrowPatternFor`): the call's
 * one operative value, read from the builtin manifest's declaration with the harness as
 * the workspace, glob-escaped, and checked to grant that call. A wider glob is the
 * owner's own, typed and confirmed at a terminal.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type LedgerRead,
  type ProposalRow,
  type StandingRuleReason,
  type StandingRuleRow,
  casAppendEachLocked,
  casAppendForLineLocked,
  casAppendLocked,
  moveRefusal,
  namedFromInside,
  proposalState,
  readProposals,
  readRecordFile,
  readStandingRules,
  ruleIsLive,
  standingRuleOf,
  standingRulesLedger,
  withLedgerLock,
  withLedgerLockOrRefusal,
} from "@crewhaus/control-records";
import { specRevision } from "@crewhaus/ir/policy";
import {
  type NarrowPattern,
  appendSettingsRule,
  emptyRuleSet,
  evaluate,
  holdsDisplayControl,
  loadSettingsRules,
  narrowPatternFor,
  parsePermissionsConfig,
  removeSettingsRule,
  removeSettingsRules,
  settingsFilePath,
  settingsWriteRefusal,
} from "@crewhaus/permission-engine";
import { CREDENTIAL_FORM_WORDS, type CredentialForm, credentialFormIn } from "@crewhaus/spec-patch";
import { lexicalPathValues, operativeValuesOf } from "@crewhaus/tool-executor";
import { TOOL_REGISTRY } from "@crewhaus/tool-registry-manifest";
import { RECORD_MAX_BYTES, readRegularText } from "@crewhaus/tool-safety/regular-file";
import type { DecisionActor, Decisions } from "./decisions";
import { isSpent } from "./unwritten";

export { carriesCredential } from "@crewhaus/spec-patch";

type OperativeArgs = NonNullable<Parameters<typeof operativeValuesOf>[0]>;

/** `withLedgerLock`'s own refusal, told apart from an answer the locked step gave. */
function lockRefused(
  answer: unknown,
): answer is { readonly code: string; readonly reason: string } {
  return typeof answer === "object" && answer !== null && "code" in answer && "path" in answer;
}

/** How long a standing rule lasts when no `--days` is given. */
export const DEFAULT_RULE_DAYS = 30;
/** The longest a standing rule may last. */
export const MAX_RULE_DAYS = 365;

const DAY_MS = 86_400_000;

/** Why `days` is refused, or `undefined` for a whole number of days from 1 to 365. */
export function ruleDaysProblem(days: unknown): string | undefined {
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_RULE_DAYS) {
    return `a standing rule lasts from 1 to ${MAX_RULE_DAYS} days (got ${String(days)})`;
  }
  return undefined;
}

/** The builtin manifest's row for a tool, by the name a session records. */
function manifestEntry(
  toolName: string,
): { readonly operativeArgs?: readonly unknown[] } | undefined {
  for (const entry of Object.values(TOOL_REGISTRY)) {
    if (entry.name === toolName) return entry;
  }
  return undefined;
}

/**
 * A path as the runtime's permission check reads it in this harness: one inside the
 * harness, written absolute, is read relative to it, then `..` is collapsed. Links
 * are not followed: a rule this writes for a path through a link grants nothing,
 * and the person is asked again.
 */
function harnessPathValues(
  harnessDir: string,
): (raw: string) => ReturnType<typeof lexicalPathValues> {
  const roots = [resolve(harnessDir)];
  try {
    const real = realpathSync(harnessDir);
    if (!roots.includes(real)) roots.push(real);
  } catch {
    // A harness that cannot be resolved is read as given.
  }
  return (raw) => {
    if (isAbsolute(raw)) {
      for (const root of roots) {
        const rel = relative(root, resolve(raw));
        if (rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)) {
          return lexicalPathValues(rel.split(sep).join("/"));
        }
      }
    }
    return lexicalPathValues(raw);
  };
}

/** The operative values a call carries, as the runtime reads them; `undefined` when the tool declares none. */
export function callValues(
  toolName: string,
  input: unknown,
  harnessDir: string,
): ReturnType<typeof operativeValuesOf> | "no-scoping-argument" {
  const declared = manifestEntry(toolName)?.operativeArgs as OperativeArgs | undefined;
  if (declared === undefined) return undefined;
  if (declared.length === 0) return "no-scoping-argument";
  return (
    operativeValuesOf(declared, input, { canonicalizePath: harnessPathValues(harnessDir) }) ?? []
  );
}

/** A standing rule's pattern, or why there is none. */
export type StandingPattern =
  | NarrowPattern
  | {
      /** The call's value carries a credential, which a rule must never hold. */
      readonly refused: "carries-credential";
      /** The form it takes (`CREDENTIAL_FORM_WORDS` names it); never the value. */
      readonly form: CredentialForm;
    };

/** The strings of a field as recorded: the field itself, or each string of an array. */
function recordedStrings(value: unknown): string[] {
  const all = Array.isArray(value) ? value : [value];
  return all.filter((v): v is string => typeof v === "string");
}

/**
 * The first credential form a call carries in any value a rule is read against, before
 * any narrowing: every `canonical` and `spellings` entry of its operative values, and
 * each declared field's own string as recorded. A tool the manifest does not declare is
 * read by every top-level string of its input, which holds the value the matcher's name
 * table reads.
 */
function callCredentialForm(
  toolName: string,
  input: unknown,
  values:
    | ReadonlyArray<{
        readonly canonical: readonly string[];
        readonly spellings?: readonly string[];
      }>
    | undefined,
): CredentialForm | undefined {
  for (const v of values ?? []) {
    for (const s of [...v.canonical, ...(v.spellings ?? [])]) {
      const form = credentialFormIn(s);
      if (form !== undefined) return form;
    }
  }
  if (input === null || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const declared = manifestEntry(toolName)?.operativeArgs as OperativeArgs | undefined;
  const fields = declared !== undefined ? declared.map((a) => a.field) : Object.keys(record);
  for (const field of fields) {
    if (!Object.hasOwn(record, field)) continue;
    for (const s of recordedStrings(record[field])) {
      const form = credentialFormIn(s);
      if (form !== undefined) return form;
    }
  }
  return undefined;
}

/**
 * The narrowest standing rule for an approved call, or why there is none. A tool the
 * manifest says takes no scoping argument is refused here; one it does not list falls
 * back to the matcher's name table, as `crewhaus permissions suggest` does. A rule's
 * pattern is the call's own value, so a call that carries a credential in any value a
 * rule is read against is refused, whatever its narrowing answers, with the form found:
 * the pattern would be written to `.crewhaus/settings.json` and the rule's record.
 */
export function standingPatternFor(
  toolName: string,
  input: unknown,
  harnessDir: string,
): StandingPattern {
  const values = callValues(toolName, input, harnessDir);
  if (values === "no-scoping-argument") return { refused: "no-scoping-argument" };
  const carried = callCredentialForm(toolName, input, values);
  if (carried !== undefined) return { refused: "carries-credential", form: carried };
  const narrow = narrowPatternFor(toolName, input, values);
  if ("pattern" in narrow) {
    const form = credentialFormIn(narrow.value);
    if (form !== undefined) return { refused: "carries-credential", form };
  }
  return narrow;
}

/** Why a rule's pattern is refused for the characters it holds. */
const DISPLAY_CONTROL_PROBLEM =
  "a rule's pattern cannot hold a control, bidirectional-text or other invisible character";

/**
 * Why a wider pattern the owner typed is refused: it must be a rule for the same tool,
 * hold no control, bidirectional-text or other invisible character, compile, and grant
 * the call it is made from.
 */
export function widenedPatternProblem(
  toolName: string,
  input: unknown,
  pattern: string,
  harnessDir: string,
): string | undefined {
  if (!pattern.startsWith(`${toolName}(`) || !pattern.endsWith(")")) {
    return `a wider rule names the same tool with an argument: ${toolName}(<glob>)`;
  }
  if (holdsDisplayControl(pattern)) return DISPLAY_CONTROL_PROBLEM;
  const form = credentialFormIn(pattern);
  if (form !== undefined) {
    return `a rule must not hold a credential (${CREDENTIAL_FORM_WORDS[form]})`;
  }
  const values = callValues(toolName, input, harnessDir);
  const operativeValues = values === "no-scoping-argument" ? undefined : values;
  // Read by the engine itself, as a settings allow and nothing else: a pattern that
  // does not compile is skipped there and grants nothing here either.
  const verdict = evaluate(
    {
      toolName,
      input,
      ...(operativeValues !== undefined ? { operativeValues } : {}),
      readOnly: false,
      destructive: false,
    },
    "default",
    { ...emptyRuleSet, settings: [{ type: "alwaysAllow", pattern, source: "settings" }] },
  );
  return verdict === "allow" ? undefined : `${pattern} does not cover the call it is made from`;
}

/** The largest spec read for its revision: the limit preflight and Home's views use. */
export const SPEC_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The spec's revision, when the harness's spec can be read: a regular file within the limit,
 * links followed, never waiting. It is read through control-records because a process that
 * answers an approval loads this module, and none of Home's packages.
 */
function policyRevisionOf(harnessDir: string): string | undefined {
  try {
    const real = realpathSync(join(harnessDir, "crewhaus.yaml"));
    const read = readRecordFile(dirname(real), basename(real), SPEC_MAX_BYTES);
    if (!read.ok || read.truncated) return undefined;
    return specRevision(Buffer.from(read.bytes).toString("utf8"));
  } catch {
    return undefined;
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * End every rule past its end, under the lock the caller holds: an `expired` row each,
 * then the settings entry of each pattern no live row still names.
 */
async function endExpiredLocked(harnessDir: string, nowMs: number): Promise<void> {
  const read = readStandingRules(harnessDir);
  if (read.state !== "present") return;
  const due = read.rows.filter((row) => row.state === "active" && !ruleIsLive(row, nowMs));
  const answers = await casAppendEachLocked(
    standingRulesLedger(harnessDir),
    due.map((row) => ({
      id: row.id,
      expectState: "active",
      next: { ...row, state: "expired", expiredAt: iso(nowMs) },
    })),
  );
  const patterns = new Set<string>();
  for (const [i, row] of due.entries()) {
    const answer = answers[i];
    if (answer !== undefined && isSpent(answer)) patterns.add(row.pattern);
  }
  for (const row of read.rows) if (ruleIsLive(row, nowMs)) patterns.delete(row.pattern);
  if (patterns.size > 0) removeSettingsRules(harnessDir, { type: "alwaysAllow", patterns });
}

/**
 * End the rules past their end in one harness, for Home's tick: the rules file is read
 * first, without a lock, and nothing happens unless an `active` row is past its end. Only
 * then is the control lock taken (as {@link createStandingRule} takes it) and each such
 * rule ended, with the rows read again under the lock: an `expired` row each, and the
 * settings entry of a pattern no live row still names is removed. A harness with no rules
 * file, or none past its end, is never touched. Answers how many patterns were looked at
 * under the lock (0 when nothing was due). A rule whose newest move can't be read may be due and
 * is not ended: once the others are, it throws with each of them and why.
 *
 * First consumer: Home's `standing-rules` sweep.
 */
export async function endExpiredRules(harnessDir: string, nowMs: number): Promise<number> {
  const read = readStandingRules(harnessDir);
  if (read.state !== "present") return 0;
  const due = read.rows.filter((row) => row.state === "active" && !ruleIsLive(row, nowMs));
  if (due.length > 0) {
    const answer = await withLedgerLock(standingRulesLedger(harnessDir), () =>
      endExpiredLocked(harnessDir, nowMs),
    );
    if (answer !== undefined) throw new Error(answer.reason);
  }
  const unread = [...(read.unread ?? [])].map(([id, why]) => `${id}: ${notStopped(why)}`);
  if (unread.length > 0) throw new Error(unread.join("; "));
  return due.length;
}

/** Throw unless the settings file reads: nothing is written beside a file that does not. */
function assertSettingsReadable(harnessDir: string): void {
  loadSettingsRules(harnessDir);
}

/**
 * The decision a rule is made from, if any. A rule named by a decision always carries
 * `derivesFrom`: asked under the rule lock, just before the row is written, it answers why
 * that decision does not stand, or `undefined` when it does.
 */
export type RuleDerivation =
  | { readonly derivedFrom?: undefined; readonly derivesFrom?: undefined }
  | {
      readonly derivedFrom: string;
      readonly derivesFrom: () => string | undefined;
    };

export type RuleWrite = {
  readonly harnessDir: string;
  /** The rule's id, when the caller names it first (a request that names the rule it made). */
  readonly id?: string;
  readonly tool: string;
  readonly pattern: string;
  readonly reason: StandingRuleReason;
  readonly proposal?: string;
  /** The stored actor that makes it. */
  readonly createdBy: string;
  readonly expiresAt: string;
  /** The receipt of the command that makes it. */
  readonly cmd?: string;
  readonly now: number;
} & RuleDerivation;

export type RuleWriteAnswer =
  | { readonly ok: true; readonly rule: StandingRuleRow; readonly settingsPath: string }
  | { readonly ok: false; readonly reason: string };

/** What an error says, with the harness's files named by their place in it. */
function reasonIn(harnessDir: string, err: unknown): string {
  return namedFromInside(harnessDir, err instanceof Error ? err.message : String(err));
}

/**
 * Why no standing rule can be made in the harness now, or `undefined`: its record can't be locked or
 * takes no line or claim, or the settings file its entry goes to can't be read or replaced. It is
 * asked before the yes a rule is made from. Nothing is written.
 *
 * First consumers: an owner's answer to a request for a rule, and an owner's `always`.
 */
export async function standingRuleRefusal(harnessDir: string): Promise<string | undefined> {
  const closed = await moveRefusal(standingRulesLedger(harnessDir), mintId("rule"));
  if (closed !== undefined) return closed.reason;
  try {
    assertSettingsReadable(harnessDir);
  } catch (err) {
    return reasonIn(harnessDir, err);
  }
  return settingsWriteRefusal(harnessDir);
}

/**
 * Make a standing rule, under the harness's control lock: end the expired ones, ask the
 * decision the rule is made from whether it still stands (`derivesFrom`), write the row,
 * then the settings entry. A decision that does not stand, or whose check throws, makes
 * no row and no entry. When the entry cannot be written the row is revoked again, so no
 * rule stands that allows nothing. The row of a rule an owner was asked for stays instead:
 * their yes is used, and granting the request again writes the entry. A pattern or tool
 * holding a control, bidirectional-text or other invisible character, and an end that is
 * not after `now` or is more than {@link MAX_RULE_DAYS} days after it, are refused before
 * anything is written.
 */
export async function createStandingRule(write: RuleWrite): Promise<RuleWriteAnswer> {
  const { harnessDir, now } = write;
  if (holdsDisplayControl(write.pattern) || holdsDisplayControl(write.tool)) {
    return { ok: false, reason: DISPLAY_CONTROL_PROBLEM };
  }
  const endProblem = ruleEndProblem(write.expiresAt, now);
  if (endProblem !== undefined) return { ok: false, reason: endProblem };
  const ledger = standingRulesLedger(harnessDir);
  const answer = await withLedgerLockOrRefusal(ledger, async (): Promise<RuleWriteAnswer> => {
    try {
      assertSettingsReadable(harnessDir);
      await endExpiredLocked(harnessDir, now);
    } catch (err) {
      return { ok: false, reason: reasonIn(harnessDir, err) };
    }
    if (write.derivedFrom !== undefined) {
      let gone: string | undefined;
      try {
        gone = write.derivesFrom();
      } catch (err) {
        gone = reasonIn(harnessDir, err);
      }
      if (gone !== undefined) return { ok: false, reason: gone };
    }
    const id = write.id ?? mintId("rule", { now });
    const policyRevision = policyRevisionOf(harnessDir);
    const row: StandingRuleRow = {
      id,
      kind: "allow",
      tool: write.tool,
      pattern: write.pattern,
      ...(write.derivedFrom !== undefined ? { derivedFrom: write.derivedFrom } : {}),
      ...(write.proposal !== undefined ? { proposal: write.proposal } : {}),
      createdBy: write.createdBy,
      reason: write.reason,
      ...(policyRevision !== undefined ? { policyRevision } : {}),
      createdAt: iso(now),
      expiresAt: write.expiresAt,
      ...(write.cmd !== undefined ? { cmd: write.cmd } : {}),
      state: "active",
    };
    const made = await casAppendForLineLocked(ledger, id, null, row);
    if (!made.ok) return { ok: false, reason: made.reason };
    let rule = row;
    if (!made.applied) {
      // The same rule, claimed by an earlier try that could not finish it: it is finished here.
      const earlier = made.current === null ? undefined : standingRuleOf(made.current);
      const same =
        write.proposal !== undefined &&
        earlier?.state === "active" &&
        earlier.proposal === write.proposal &&
        earlier.pattern === row.pattern;
      if (!same) return { ok: false, reason: "the rule's id was taken" };
      rule = earlier;
    }
    try {
      const written = appendSettingsRule(harnessDir, {
        type: "alwaysAllow",
        pattern: write.pattern,
      });
      return { ok: true, rule, settingsPath: written.path };
    } catch (err) {
      if (write.proposal !== undefined) {
        const reason = `the rule is recorded and allows nothing yet: ${reasonIn(harnessDir, err)}. Grant the request again to finish it`;
        return { ok: false, reason };
      }
      await casAppendLocked(ledger, id, "active", {
        ...rule,
        state: "revoked",
        revokedAt: iso(now),
        revokedBy: write.createdBy,
      });
      return { ok: false, reason: reasonIn(harnessDir, err) };
    }
  });
  return lockRefused(answer) ? { ok: false, reason: answer.reason } : answer;
}

/** Why a rule whose newest move can't be read was not ended. */
export const notStopped = (why: string): string =>
  `this rule was not stopped, since what was last changed about it can't be read: ${why}`;

export type RevokeAnswer =
  | {
      readonly outcome: "revoked";
      readonly rule: StandingRuleRow;
      /** The settings entry went with it; `false` while another live rule names the pattern. */
      readonly settingsRemoved: boolean;
    }
  | { readonly outcome: "not-found" }
  | { readonly outcome: "ended"; readonly rule: StandingRuleRow }
  | { readonly outcome: "unavailable"; readonly reason: string };

/**
 * End a standing rule, under the harness's control lock: the `revoked` row first, then
 * the settings entry, unless another live rule names the same pattern.
 */
export async function revokeStandingRule(input: {
  readonly harnessDir: string;
  readonly id: string;
  readonly revokedBy: string;
  readonly now: number;
}): Promise<RevokeAnswer> {
  const { harnessDir, id, now } = input;
  const answer = await withLedgerLockOrRefusal(
    standingRulesLedger(harnessDir),
    async (): Promise<RevokeAnswer> => {
      try {
        assertSettingsReadable(harnessDir);
        await endExpiredLocked(harnessDir, now);
      } catch (err) {
        return { outcome: "unavailable", reason: reasonIn(harnessDir, err) };
      }
      return revokeLocked(harnessDir, id, input.revokedBy, now);
    },
  );
  return lockRefused(answer) ? { outcome: "unavailable", reason: answer.reason } : answer;
}

/**
 * End standing rule `id` under the lock the caller holds: the `revoked` row first, then
 * the settings entry, unless another live rule names the same pattern. The rules are
 * read here, so a rule ended earlier under the same lock counts as ended.
 */
async function revokeLocked(
  harnessDir: string,
  id: string,
  revokedBy: string,
  now: number,
): Promise<RevokeAnswer> {
  const ledger = standingRulesLedger(harnessDir);
  const read = readStandingRules(harnessDir);
  if (read.state === "unreadable") return { outcome: "unavailable", reason: read.reason };
  const hidden = read.state === "present" ? read.unread?.get(id) : undefined;
  if (hidden !== undefined) return { outcome: "unavailable", reason: notStopped(hidden) };
  const rows = read.state === "present" ? read.rows : [];
  const current = rows.find((row) => row.id === id);
  if (current === undefined) return { outcome: "not-found" };
  if (current.state !== "active") return { outcome: "ended", rule: current };
  const revoked: StandingRuleRow = {
    ...current,
    state: "revoked",
    revokedAt: iso(now),
    revokedBy,
  };
  const moved = await casAppendLocked(ledger, id, "active", revoked);
  // One that is claimed is revoked, whatever happens to its line.
  if (!moved.ok && moved.claimed !== true) return { outcome: "unavailable", reason: moved.reason };
  if (moved.ok && !moved.applied) return { outcome: "ended", rule: current };
  const stillNamed = rows.some(
    (row) => row.id !== id && row.pattern === current.pattern && ruleIsLive(row, now),
  );
  if (stillNamed) return { outcome: "revoked", rule: revoked, settingsRemoved: false };
  try {
    const removed = removeSettingsRule(harnessDir, {
      type: "alwaysAllow",
      pattern: current.pattern,
    });
    return { outcome: "revoked", rule: revoked, settingsRemoved: removed.removed };
  } catch (err) {
    // The row stands revoked, and an entry the record names loads only while a row is live.
    return { outcome: "unavailable", reason: reasonIn(harnessDir, err) };
  }
}

/** What {@link endDerivedRules} found and did. */
export type DerivedRulesAnswer =
  | { readonly state: "unreadable"; readonly reason: string }
  | {
      readonly state: "read";
      /** Part of the rules file could not be read: a rule made from the decision may stand. */
      readonly anomalies: boolean;
      /** The rules whose newest move can't be read, by id: each may be made from it, and none is ended. */
      readonly unread: readonly string[];
      /** Each live rule made from the decision, and what ending it answered when it was ended. */
      readonly rules: ReadonlyArray<{
        readonly row: StandingRuleRow;
        readonly ended?: RevokeAnswer | { readonly outcome: "failed"; readonly reason: string };
      }>;
    };

/**
 * The live standing rules made from decision `ref`, read under the harness's control
 * lock (the one {@link createStandingRule} writes under), and, when `end` is set, each
 * ended under that same lock. `revokedBy` is asked only when a rule is ended; when it
 * throws, that rule's answer says so. A rule written before the lock is taken is seen
 * here; one whose write waits for the lock asks its decision again under it. A lock that
 * cannot be taken answers `unreadable`, never a rejection, so the caller can still name
 * the verb that lists the rules.
 */
export async function endDerivedRules(input: {
  readonly harnessDir: string;
  readonly ref: string;
  readonly end: boolean;
  readonly revokedBy: () => Promise<string>;
  readonly now: () => number;
}): Promise<DerivedRulesAnswer> {
  const { harnessDir, ref } = input;
  const answer = await withLedgerLock(
    standingRulesLedger(harnessDir),
    async (): Promise<DerivedRulesAnswer> => {
      const read = readStandingRules(harnessDir);
      if (read.state === "unreadable") return { state: "unreadable", reason: read.reason };
      const nowMs = input.now();
      const live =
        read.state === "present"
          ? read.rows.filter(
              (row) => row.derivedFrom === ref && row.state === "active" && ruleIsLive(row, nowMs),
            )
          : [];
      const anomalies = read.state === "present" && read.anomalies.length > 0;
      const unread = [...((read.state === "present" ? read.unread : undefined)?.keys() ?? [])];
      if (!input.end || live.length === 0) {
        return { state: "read", anomalies, unread, rules: live.map((row) => ({ row })) };
      }
      try {
        assertSettingsReadable(harnessDir);
        await endExpiredLocked(harnessDir, input.now());
      } catch (err) {
        const reason = reasonIn(harnessDir, err);
        return {
          state: "read",
          anomalies,
          unread,
          rules: live.map((row) => ({ row, ended: { outcome: "failed" as const, reason } })),
        };
      }
      let revokedBy: string | undefined;
      const rules: Array<{
        readonly row: StandingRuleRow;
        readonly ended: RevokeAnswer | { readonly outcome: "failed"; readonly reason: string };
      }> = [];
      for (const row of live) {
        try {
          revokedBy ??= await input.revokedBy();
          rules.push({
            row,
            ended: await revokeLocked(harnessDir, row.id, revokedBy, input.now()),
          });
        } catch (err) {
          rules.push({ row, ended: { outcome: "failed", reason: reasonIn(harnessDir, err) } });
        }
      }
      return { state: "read", anomalies, unread, rules };
    },
  ).catch(
    // A lock that cannot be taken, or a step that throws: a rule made from `ref` may stand.
    (err: unknown): DerivedRulesAnswer => ({
      state: "unreadable",
      reason: reasonIn(harnessDir, err),
    }),
  );
  return lockRefused(answer) ? { state: "unreadable", reason: answer.reason } : answer;
}

/** An `alwaysAllow` in the settings file that no standing-rule record names, for a whole tool. */
export type LegacyAllow = {
  readonly tool: string;
  readonly pattern: string;
  readonly note: string;
  readonly verb: string;
};

/**
 * The settings file's `alwaysAllow` patterns, or `undefined` when it cannot be read.
 *
 * First consumers: the list of allows no rule names, and an owner's yes whose rule is not finished.
 */
export function settingsAllows(harnessDir: string): readonly string[] | undefined {
  let root: unknown;
  try {
    root = JSON.parse(readRegularText(settingsFilePath(harnessDir), RECORD_MAX_BYTES));
  } catch (err) {
    return (err as { code?: unknown }).code === "ENOENT" ? [] : undefined;
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) return undefined;
  try {
    const parsed = parsePermissionsConfig(
      (root as Record<string, unknown>)["permissions"],
      "settings",
    );
    return parsed.rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern);
  } catch {
    return undefined;
  }
}

/**
 * Every settings `alwaysAllow` that no standing-rule row names and that names a whole
 * tool (no `(` argument): what to narrow or remove. Derived on read; nothing is written
 * and nothing is removed. A record or a settings file that cannot be read lists nothing.
 */
export function legacyBroadAllows(harnessDir: string): readonly LegacyAllow[] {
  const allows = settingsAllows(harnessDir);
  if (allows === undefined) return [];
  const read = readStandingRules(harnessDir);
  if (read.state === "unreadable") return [];
  const named = new Set(read.state === "present" ? read.rows.map((row) => row.pattern) : []);
  return allows
    .filter((pattern) => !pattern.includes("(") && !named.has(pattern))
    .map((pattern) => ({
      tool: pattern,
      pattern,
      note: "legacy broad allow: make it narrow, or remove it",
      verb: `crewhaus approvals revoke --legacy ${pattern} --dir ${harnessDir}`,
    }));
}

export type LegacyRevokeAnswer =
  | { readonly outcome: "removed"; readonly path: string }
  | { readonly outcome: "not-found" }
  /** A record names the pattern: revoke its rule by id instead. */
  | { readonly outcome: "recorded" }
  | { readonly outcome: "unavailable"; readonly reason: string };

/** Remove one settings `alwaysAllow` no standing-rule record names, under the control lock. */
export async function revokeLegacyAllow(input: {
  readonly harnessDir: string;
  readonly pattern: string;
}): Promise<LegacyRevokeAnswer> {
  const { harnessDir, pattern } = input;
  const answer = await withLedgerLockOrRefusal(
    standingRulesLedger(harnessDir),
    async (): Promise<LegacyRevokeAnswer> => {
      const read = readStandingRules(harnessDir);
      if (read.state === "unreadable") return { outcome: "unavailable", reason: read.reason };
      if (read.state === "present" && read.rows.some((row) => row.pattern === pattern)) {
        return { outcome: "recorded" };
      }
      try {
        const removed = removeSettingsRule(harnessDir, { type: "alwaysAllow", pattern });
        return removed.removed
          ? { outcome: "removed", path: removed.path }
          : { outcome: "not-found" };
      } catch (err) {
        return { outcome: "unavailable", reason: reasonIn(harnessDir, err) };
      }
    },
  );
  return lockRefused(answer) ? { outcome: "unavailable", reason: answer.reason } : answer;
}

/** When a rule made now for `days` ends. */
export function ruleEnd(nowMs: number, days: number): string {
  return iso(nowMs + days * DAY_MS);
}

/**
 * Why a rule may not end at `expiresAt` when it is made at `nowMs`, or `undefined`: the
 * end is a time in the form `Date.prototype.toISOString` writes, after `nowMs` and at
 * most {@link MAX_RULE_DAYS} days after it.
 */
export function ruleEndProblem(expiresAt: string, nowMs: number): string | undefined {
  const end = Date.parse(expiresAt);
  // A rule's end is shown to a person: it is a time only in the one form the writers write.
  if (!Number.isFinite(end) || new Date(end).toISOString() !== expiresAt) {
    return "the rule's end is not a time";
  }
  if (end <= nowMs) return "the rule would already have ended";
  if (end > nowMs + MAX_RULE_DAYS * DAY_MS) {
    return `a standing rule lasts at most ${MAX_RULE_DAYS} days`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The rules a head lists and ends
// ---------------------------------------------------------------------------

/** One live standing rule, as `crewhaus approvals rules` lists it. */
export type ListedRule = StandingRuleRow & { readonly verb: string };
/** One request to the owner for an `allow` rule, still waiting. */
export type ListedProposal = ProposalRow & {
  readonly terms: Extract<ProposalRow["terms"], { readonly ruleKind: "allow" }>;
  readonly verbs: readonly string[];
};

export type RuleListing = {
  readonly rules: readonly ListedRule[];
  readonly proposals: readonly ListedProposal[];
  readonly legacy: readonly LegacyAllow[];
  /** What could not be read, one sentence each. */
  readonly unreadable: readonly string[];
};

export type RuleRevokeAnswer =
  | RevokeAnswer
  | { readonly outcome: "forbidden"; readonly reason: string };

export type LegacyRevokeOutcome =
  | LegacyRevokeAnswer
  | { readonly outcome: "forbidden"; readonly reason: string };

export type Rules = {
  /** Live rules, waiting requests and whole-tool allows no record names. A pure read. */
  list(harnessDir: string): RuleListing;
  /** End a standing rule. The owner's alone. */
  revoke(input: {
    readonly harnessDir: string;
    readonly id: string;
    readonly actor: DecisionActor;
  }): Promise<RuleRevokeAnswer>;
  /** Remove a settings allow no record names. The owner's alone. */
  revokeLegacy(input: {
    readonly harnessDir: string;
    readonly pattern: string;
    readonly actor: DecisionActor;
  }): Promise<LegacyRevokeOutcome>;
};

function rowsOf<T>(read: LedgerRead<T>, what: string, unreadable: string[]): readonly T[] {
  if (read.state === "unreadable") {
    unreadable.push(`${what} cannot be read: ${read.reason}`);
    return [];
  }
  return read.state === "present" ? read.rows : [];
}

export function createRules(decisions: Decisions, now: () => number): Rules {
  const notOwner = { outcome: "forbidden" as const, reason: "Needs the owner." };
  return {
    list(harnessDir) {
      const unreadable: string[] = [];
      const nowMs = now();
      const ruleRead = readStandingRules(harnessDir);
      if (ruleRead.state === "present" && ruleRead.anomalies.length > 0) {
        unreadable.push(
          `Part of the standing rules cannot be read (${ruleRead.anomalies.join("; ")}); a settings allow no readable rule names is not loaded`,
        );
      }
      const rules = rowsOf(ruleRead, "The standing rules", unreadable)
        .filter((row) => ruleIsLive(row, nowMs))
        .map((row) => ({
          ...row,
          verb: `crewhaus approvals revoke ${row.id} --dir ${harnessDir}`,
        }));
      // A request for a delegation rule is listed by `crewhaus delegations list`, which
      // offers the consequences page: granting it here would make no rule.
      const proposals = rowsOf(readProposals(harnessDir), "The requests to the owner", unreadable)
        .filter((row) => proposalState(row, nowMs) === "pending")
        .flatMap((row) => (row.terms.ruleKind === "allow" ? [{ ...row, terms: row.terms }] : []))
        .map((row) => ({
          ...row,
          verbs: [
            `crewhaus approvals grant ${row.id} --dir ${harnessDir}`,
            `crewhaus approvals deny ${row.id} --dir ${harnessDir}`,
          ],
        }));
      return { rules, proposals, legacy: legacyBroadAllows(harnessDir), unreadable };
    },
    async revoke({ harnessDir, id, actor }) {
      if (!decisions.mayManageRules(harnessDir, actor)) return notOwner;
      const revokedBy = await decisions.storedActorOf(harnessDir, actor);
      return revokeStandingRule({ harnessDir, id, revokedBy, now: now() });
    },
    async revokeLegacy({ harnessDir, pattern, actor }) {
      if (!decisions.mayManageRules(harnessDir, actor)) return notOwner;
      return revokeLegacyAllow({ harnessDir, pattern });
    },
  };
}
