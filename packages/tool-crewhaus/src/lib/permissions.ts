/**
 * "What can this harness actually do" — the permission-rule side of it.
 *
 * `@crewhaus/permission-engine` decides ONE call at run time, against the
 * live rule set, the live tool flags and a live sandbox. This module answers
 * the offline question a fleet operator asks instead: for every tool a spec
 * GRANTS, which declared rule (if any) speaks to it, and which of the
 * unruled ones are the dangerous kind.
 *
 * Three limits, stated here because a permission report that overstates its
 * reach is worse than none:
 *
 *   1. Only the tool-NAME half of a pattern is matched. `Bash(git *)` is
 *      reported as covering `Bash` CONDITIONALLY — whether a given call's
 *      arguments match is a run-time fact about the call, not about the spec.
 *   2. Only the spec's own rules are seen. The engine also consults CLI
 *      flags, `.crewhaus/settings.json`, hook-installed rules and a builtin
 *      floor, in that precedence order; none of those live in the spec.
 *   3. `readOnly` / `destructive` / `scope` are properties of the TOOL. For a
 *      builtin they come from the builtin manifest the caller passes in
 *      (`flagsOf`), which is generated from the tools themselves. For
 *      anything else — an MCP tool, a custom tool — only what the document
 *      declares (`mcp_servers.*.tool_flags`), what the caller passes in, and
 *      the definitionally outward names (`mcp__*`, `Fetch`, …) are known.
 *      Nothing is guessed from a name beyond that.
 *
 * Pure: no filesystem, no clock, no locale-sensitive comparison.
 */

import { isOutwardName } from "@crewhaus/tool-builder";
import {
  type CompiledPattern,
  type MatchWork,
  type PermissionRuleList,
  type PermissionRuleProblem,
  RULE_PROBLEM_LIMITS,
  type RuleToolDescriptor,
  compilePattern,
  legacyMcpToolName,
  matchesToolName,
  mcpServersReachedBy,
  permissionRuleProblems,
} from "@crewhaus/tool-permission-matcher";
import { compareStrings } from "./spec-view";

/**
 * How a builtin is gated, as the manifest describes it (`ToolFlags` in
 * `@crewhaus/tool-registry-manifest`, taken structurally).
 */
export type ToolFlagsLike = {
  readonly name: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly scope: string;
  readonly ioCapability?: string;
  readonly requiresSandbox: boolean;
  readonly requireJustification: boolean;
  readonly operativeArgs?: ReadonlyArray<{ readonly kind: string }>;
};

/** A rule as a spec declares it. */
export type RuleLike = { readonly type: string; readonly pattern: string };

/** A rule that can never do what it says, and the list that holds it. */
export type LocatedRuleProblem = PermissionRuleProblem & { readonly list: string };

/**
 * How much work {@link auditPermissions} does at most to match the spec's
 * rules against tools: the tools it grants, then the tools the runtime may
 * add. One step is one tool paired with one rule, one automaton state a match
 * visits, one element of the working array a wildcard glob's match fills, one
 * character of an MCP tool's name read for its older spelling, or one
 * character of a pattern or a server's name read to tell which declared
 * servers a rule can reach; a rule that decides a tool, a malformed one
 * included, costs its pattern's length each time the report quotes it for
 * that tool. It is counted apart from the checks of each rule on its own,
 * which have {@link RULE_PROBLEM_LIMITS}.
 *
 * Where it is spent, matching stops: each tool with no decision by then is
 * `unverified`, the rules not yet classified are in no rule list, and one
 * `<every tool>` finding says where it stopped. An ordinary spec uses a small
 * part of it. It is twice the other bound, so the tools a rule matches are
 * still decided where that rule's own checks spent all of theirs.
 */
export const AUDIT_COVERAGE_LIMITS = { steps: 2 * RULE_PROBLEM_LIMITS.steps } as const;

/** How thoroughly a rule's pattern covers a tool name. */
export type Coverage = "full" | "conditional" | "none";

export type ToolPermission = {
  readonly tool: string;
  /** `allow` / `deny` / `ask` from the matched rule, else the mode fallback. */
  readonly decision: string;
  /** Absent when no declared rule names this tool. */
  readonly rule?: RuleLike;
  /** True when the matched rule also constrains arguments (`Tool(glob)`). */
  readonly conditional: boolean;
  /**
   * The tool crosses a process or network boundary: its flags say
   * `scope: "external"` or declare an io capability, or — for a tool the
   * manifest does not describe — its name is definitionally outward.
   */
  readonly external: boolean;
  /** From the tool's flags, the document's `tool_flags` or the caller. */
  readonly destructive?: boolean;
  /** From the tool's flags; absent when they are not known. */
  readonly readOnly?: boolean;
  /** Every call must carry a justification the intent gate accepts. */
  readonly requireJustification?: boolean;
  /** The engine allows it only with a sandbox and an explicit allow rule. */
  readonly requiresSandbox?: boolean;
  /**
   * Where the flags came from: `"builtin"` when the manifest describes the
   * tool, `"name"` when only its name (and anything the document or caller
   * declared) was available.
   */
  readonly flagsFrom: "builtin" | "name";
  /**
   * Present, and true, when the decision is not verified, for one of three
   * reasons. The rule that decides this tool sits at or after the rule where
   * the bounded rule checks stopped (a `rule-not-checked` entry in
   * `ruleProblems`): that rule was not checked and may be one that can never
   * fire. Or matching rules against tools reached its own bound
   * ({@link AUDIT_COVERAGE_LIMITS}) before a rule was found for this tool:
   * then there is no `rule`, `decision` is the mode's fallback, and a rule
   * may still speak to it. Or it reached that bound between a rule that
   * decides some of the tool's calls and a deny or ask the matcher refuses,
   * which gates the rest: that one is the `rule`, unless a rule between them,
   * not matched, covers the tool first. An `<every tool>` finding names each
   * stop. Absent for a decision that rests on a checked rule, or on the
   * fallback once every rule was matched.
   */
  readonly unverified?: true;
};

export type PermissionFinding = {
  readonly tool: string;
  readonly reason: string;
};

export type PermissionAuditResult = {
  readonly mode: string;
  readonly askMode: string;
  /** What an unmatched call resolves to under `mode`, before tool flags. */
  readonly fallback: string;
  readonly tools: readonly ToolPermission[];
  /**
   * Declared rules that match none of the granted tools and can match no
   * tool of a declared MCP server — likely dead. When matching stops at
   * {@link AUDIT_COVERAGE_LIMITS}, a rule not classified by then is in none
   * of this list, `mcpServerRules` and `runtimeToolRules`, unless it is known
   * to cover nothing without matching it.
   */
  readonly unusedRules: readonly RuleLike[];
  /**
   * Declared rules that match none of the granted tools but can match a tool
   * of an MCP server the spec declares (`broker__*`, `mcp__gh__create_*`).
   * The server lists its tools when it starts, so this report cannot say
   * which they cover — only that they are not dead. Holds only the rules
   * classified before matching stopped, when it did (see `unusedRules`).
   */
  readonly mcpServerRules: ReadonlyArray<RuleLike & { readonly servers: readonly string[] }>;
  /**
   * Declared rules that match none of the granted tools but name a tool the
   * runtime can add on its own (`Skill`, `Task`, `run_exam`, …), depending
   * on wiring this report does not model — skills on disk, sub-agents, a
   * `learning.exam`. Whether this spec's runtime adds it is not known here,
   * so they are not called dead; `tools` says which such tools they name.
   * Holds only the rules classified before matching stopped, when it did (see
   * `unusedRules`).
   */
  readonly runtimeToolRules: ReadonlyArray<RuleLike & { readonly tools: readonly string[] }>;
  /**
   * Rules the runtime matcher would REFUSE to compile. The engine fails
   * closed on these: an uncompilable `alwaysDeny`/`alwaysAsk` gates every
   * call as if it had matched, while an uncompilable `alwaysAllow` is simply
   * dropped. Reported separately because neither behaviour is what the
   * author wrote, and because a malformed deny silently covering everything
   * is the kind of thing an audit exists to surface.
   */
  readonly malformedRules: readonly RuleLike[];
  /**
   * True when `mode` overrides part of the rule list: in `plan` the engine
   * ignores every allow rule, reads deny and ask rules (both deny — plan mode
   * cannot ask), and otherwise decides on the tool's own `readOnly` flag. The
   * `decision`s below are computed that way.
   */
  readonly modeOverridesRules: boolean;
  /**
   * Rules that can never do what they say: a spec key where the tool's name
   * belongs, an argument pattern the tool's operative field cannot match, an
   * MCP server the spec does not declare. The same check `crewhaus lint`
   * runs, over every rule list the spec carries: `list` names it
   * (`permissions.rules`, `models.fast.permissions.deny`,
   * `agent.sub_agents.helper.permissions.allow`, …). Such a rule is not
   * counted as covering any tool.
   */
  readonly ruleProblems: readonly LocatedRuleProblem[];
  readonly findings: readonly PermissionFinding[];
};

/**
 * Split a permission pattern into its tool-name glob and its optional
 * argument glob, mirroring `compilePattern` in
 * `@crewhaus/tool-permission-matcher`. `undefined` means the pattern is
 * malformed and the matcher would throw on it.
 */
export function splitPattern(
  pattern: string,
): { readonly toolGlob: string; readonly argGlob: string | null } | undefined {
  if (pattern.trim() === "") return undefined;
  const parenIdx = pattern.indexOf("(");
  if (parenIdx === -1) return { toolGlob: pattern.trim(), argGlob: null };
  if (!pattern.endsWith(")")) return undefined;
  const toolGlob = pattern.slice(0, parenIdx).trim();
  if (toolGlob === "") return undefined;
  return { toolGlob, argGlob: pattern.slice(parenIdx + 1, -1) };
}

/**
 * A rule's pattern compiled by the runtime matcher (`compilePattern` in
 * `@crewhaus/tool-permission-matcher`), or `undefined` when it is malformed
 * and the matcher would throw on it. Its tool half is the matcher's own
 * automaton, so this module and the engine agree on which tools a rule
 * names, escapes (`Web\*Fetch`) and wildcards included, and a match does
 * work that grows with the pattern and the name.
 */
export function compileRulePattern(pattern: string): CompiledPattern | undefined {
  if (splitPattern(pattern) === undefined) return undefined;
  try {
    return compilePattern(pattern);
  } catch {
    return undefined;
  }
}

/**
 * How well `pattern` (a rule's pattern, or one {@link compileRulePattern}
 * compiled) covers `toolName`. A malformed pattern covers nothing.
 * An MCP tool (`mcp__<server>__<tool>`) is also covered by a pattern written
 * against its pre-0.7.1 spelling `<server>__<tool>`, as the engine does.
 * `work`, when passed, has the automaton states the match visits added to
 * `work.steps`; with a `work.limit` the match stops there, and a `"none"`
 * with `work.steps` at the limit proves nothing.
 */
export function patternCoverage(
  pattern: string | CompiledPattern | undefined,
  toolName: string,
  work?: MatchWork,
): Coverage {
  const compiled = typeof pattern === "string" ? compileRulePattern(pattern) : pattern;
  if (compiled === undefined || !matchesToolName(compiled, toolName, work)) return "none";
  return compiled.argGlob === null ? "full" : "conditional";
}

function decisionOf(ruleType: string): string {
  switch (ruleType) {
    case "alwaysAllow":
      return "allow";
    case "alwaysDeny":
      return "deny";
    case "alwaysAsk":
      return "ask";
    default:
      return "unknown";
  }
}

/**
 * A spec's `tools:` list may spell a builtin in either legal form — the
 * camelCase key (`webFetch`) or the registered PascalCase name (`WebFetch`).
 * Permission patterns are written against the registered name.
 *
 * This is the NAME-ONLY guess, for a tool the manifest does not describe:
 * upper-casing the first letter is wrong for the builtins whose names are
 * not their keys (`javascript` is `JavaScript`, `codegraphSearch` is
 * `CodeGraphSearch`), so a builtin's name always comes from its flags
 * (`flagsOf(tool).name`) and never from here.
 */
export function toRegisteredName(toolKey: string): string {
  if (toolKey.startsWith("mcp__")) return toolKey;
  const first = toolKey[0];
  return first === undefined ? toolKey : first.toUpperCase() + toolKey.slice(1);
}

/**
 * True when the tool crosses a process or network boundary: its flags say so
 * when they are known, else its name is definitionally outward.
 */
export function isExternalTool(toolKey: string, flags?: ToolFlagsLike): boolean {
  if (flags !== undefined) return flags.scope === "external" || flags.ioCapability !== undefined;
  return isOutwardName(toolKey) || isOutwardName(toRegisteredName(toolKey));
}

/**
 * What the engine decides for a call no rule matched, when the tool's flags
 * are known — the mode's fallback applied to this tool, then the sandbox
 * floor.
 */
export function unmatchedDecision(mode: string, flags: ToolFlagsLike): string {
  if (mode === "plan") return flags.readOnly ? "allow" : "deny";
  const base = mode === "auto" ? (flags.readOnly || !flags.destructive ? "allow" : "ask") : "ask";
  // Section 18 floor: a sandboxed tool is never allowed by a fallback.
  return flags.requiresSandbox ? "deny" : base;
}

/** What an unmatched call resolves to under each mode, before tool flags. */
export function fallbackDecision(mode: string): string {
  switch (mode) {
    case "plan":
      return "allow for read-only tools, deny for the rest";
    case "auto":
      return "allow, except destructive tools which ask";
    default:
      return "ask";
  }
}

export type AuditPermissionsInput = {
  readonly tools: readonly string[];
  /**
   * Tools the runtime registers under exactly these names with no `tools:`
   * entry — a `thredz:` block's `goal_list`, `message_send`, … They are
   * granted like `tools`, and no registered name is guessed for them.
   */
  readonly runtimeTools?: readonly string[];
  readonly mode: string;
  readonly askMode: string;
  readonly rules: readonly RuleLike[];
  /** Tools the document or the caller declares destructive. */
  readonly destructiveTools?: ReadonlySet<string>;
  /**
   * The flags of a builtin, looked up by spec key or registered name;
   * `undefined` for anything the manifest does not describe.
   */
  readonly flagsOf?: (tool: string) => ToolFlagsLike | undefined;
  /**
   * Every tool that exists — the builtins and the tools the runtime registers
   * on its own (`Skill`, `Type`, …) — for spotting a rule that names none of
   * them. A tool given without flags is treated as one that may change or
   * delete things.
   */
  readonly knownTools?: readonly RuleToolDescriptor[];
  /** The MCP servers the spec declares. */
  readonly mcpServers?: readonly string[];
  /**
   * Tools the runtime may register on its own, under exactly these names,
   * depending on wiring the audit does not model (`RUNTIME_TOOL_NAMES`). A
   * rule naming one is reported under `runtimeToolRules`, not as unused.
   */
  readonly mayRegisterTools?: readonly string[];
  /**
   * The spec's other rule lists — model profiles' and pool candidates'
   * deny/ask, sub-agents' allow/deny (`specPermissionRuleLists`, without
   * `permissions.rules`). They narrow or replace `rules` for what they
   * serve, so they are checked for rules that can never fire, not audited
   * for cover.
   */
  readonly otherRuleLists?: readonly PermissionRuleList[];
  /** The spec's `security.justification.judge`, when it sets one. */
  readonly justificationJudge?: string;
  /**
   * The work matching rules against tools may do, counted as
   * {@link AUDIT_COVERAGE_LIMITS} counts it and spent by subtraction: zero or
   * below once it is spent. Absent, the audit gets that many steps.
   */
  readonly coverageBudget?: { steps: number };
};

/** A declared rule as the audit's passes read it, each part worked out once. */
type AuditRule = {
  readonly rule: RuleLike;
  /** The rule's text, which `usedRules` and the dead rules are keyed by. */
  readonly key: string;
  /** The matcher refuses it, and the engine fails closed on it. */
  readonly malformed: boolean;
  /** The rule checks say it can never fire. */
  readonly dead: boolean;
  /** An allow under plan mode, which reads none. */
  readonly skipped: boolean;
  /** Its pattern compiled, for a rule none of the above sets aside. */
  readonly compiled: CompiledPattern | undefined;
};

/**
 * The matching an audit does, charged to one budget as
 * {@link AUDIT_COVERAGE_LIMITS} counts it. Each method answers `undefined`
 * once the budget is spent, and nothing is matched after that.
 */
class CoverageWork {
  constructor(private readonly budget: { steps: number }) {}

  /** Charge `steps`; `false` once the budget is spent. */
  spend(steps: number): boolean {
    this.budget.steps -= steps;
    return this.budget.steps > 0;
  }

  /**
   * {@link patternCoverage}, charged the states it visits and the arrays it
   * fills: one for each spelling of the name, as long as a wildcard glob's
   * automaton can be. The match stops inside itself where the budget ends.
   */
  coverage(compiled: CompiledPattern | undefined, name: string): Coverage | undefined {
    const work = { steps: 0, limit: this.budget.steps };
    const answer = patternCoverage(compiled, name, work);
    const spellings = legacyMcpToolName(name) === undefined ? 1 : 2;
    const array =
      compiled === undefined || compiled._toolRe.isLiteral ? 0 : 2 * compiled.toolGlob.length + 1;
    return this.spend(work.steps + spellings * array) ? answer : undefined;
  }
}

/**
 * The report. Rules are consulted in declaration order and the FIRST match
 * wins, which is how the engine scans one source's rule list.
 */
export function auditPermissions(input: AuditPermissionsInput): PermissionAuditResult {
  const destructive = input.destructiveTools ?? new Set<string>();
  const fallback = fallbackDecision(input.mode);
  // `plan` reads only deny and ask rules (both deny) and ignores allows, so
  // the scan below skips allows and reports a matched ask as a deny there.
  const modeOverridesRules = input.mode === "plan";
  const malformedRules = input.rules
    .filter((rule) => splitPattern(rule.pattern) === undefined)
    .sort((a, b) => compareStrings(a.pattern, b.pattern) || compareStrings(a.type, b.type));
  // The engine treats an uncompilable deny/ask as a MATCH (fail closed), so
  // from a granted tool's point of view such a rule covers everything.
  const blanketGate = malformedRules.find(
    (rule) => rule.type === "alwaysDeny" || rule.type === "alwaysAsk",
  );
  const usedRules = new Set<string>();
  const tools: ToolPermission[] = [];
  const findings: PermissionFinding[] = [];
  const flagsOf = input.flagsOf ?? (() => undefined);
  const runtimeTools = new Set(input.runtimeTools ?? []);
  const grantedTools = [...new Set([...input.tools, ...runtimeTools])].sort(compareStrings);
  // The name the engine matches rules against: a builtin's comes from its
  // flags, a runtime tool's is its own, anything else's is a guess.
  const registeredNameOf = (tool: string, flags: ToolFlagsLike | undefined): string =>
    flags?.name ?? (runtimeTools.has(tool) ? tool : toRegisteredName(tool));

  // Rules that can never fire as written cover nothing; the ones whose
  // argument is merely unscoped still match (on the call's text), a
  // `builtin-not-reached` glob still matches a declared MCP server's tools,
  // and a `tool-not-known` name may be a plugin's.
  const granted = grantedTools.flatMap((tool) => {
    const flags = flagsOf(tool);
    return flags !== undefined
      ? [
          {
            name: flags.name,
            ...(flags.operativeArgs ? { operativeArgs: flags.operativeArgs } : {}),
          },
        ]
      : [{ name: registeredNameOf(tool, undefined) }];
  });
  // One bound for every list of the spec, and the same tool and server
  // lists for each, so the work the checks build once is reused across them.
  const known = input.knownTools ?? [];
  const mcpServers = input.mcpServers ?? [];
  const budget = { steps: RULE_PROBLEM_LIMITS.steps };
  const problemsIn = (list: PermissionRuleList): LocatedRuleProblem[] =>
    permissionRuleProblems({
      rules: list.rules,
      path: list.path,
      granted,
      known,
      mcpServers,
      budget,
    }).map((p) => ({ ...p, list: list.path }));
  const topProblems = problemsIn({ path: "permissions.rules", rules: input.rules });
  const ruleProblems = [
    ...topProblems,
    ...(input.otherRuleLists ?? []).flatMap((list) => problemsIn(list)),
  ];
  const deadRules = new Set(
    topProblems
      .filter(
        (p) =>
          p.code !== "argument-not-scoped" &&
          p.code !== "builtin-not-reached" &&
          p.code !== "tool-not-known" &&
          // A rule the bounded checks stopped at was not checked: not dead.
          p.code !== "rule-not-checked",
      )
      .map((p) => `${p.type} ${p.pattern}`),
  );
  // Where the bounded checks stopped: the first rule with the note's text
  // (conservative when the same text is written twice). That rule and every
  // rule after it were not checked.
  const stop = topProblems.find((p) => p.code === "rule-not-checked");
  const uncheckedFrom =
    stop === undefined
      ? undefined
      : input.rules.findIndex((r) => r.type === stop.type && r.pattern === stop.pattern);

  // Each rule's pattern is split, keyed and compiled once for the whole
  // audit, and a pattern several rules share is compiled once.
  const compiledPatterns = new Map<string, CompiledPattern | undefined>();
  const compiledOf = (pattern: string): CompiledPattern | undefined => {
    if (!compiledPatterns.has(pattern)) compiledPatterns.set(pattern, compileRulePattern(pattern));
    return compiledPatterns.get(pattern);
  };
  const auditRules = input.rules.map((rule): AuditRule => {
    const key = `${rule.type} ${rule.pattern}`;
    const malformed = splitPattern(rule.pattern) === undefined;
    const dead = deadRules.has(key);
    const skipped = modeOverridesRules && rule.type === "alwaysAllow";
    const compiled = malformed || dead || skipped ? undefined : compiledOf(rule.pattern);
    return { rule, key, malformed, dead, skipped, compiled };
  });

  /** A deny or ask the matcher refuses: the engine fails closed on it, so it gates every tool. */
  const gatesAll = ({ rule, malformed }: AuditRule): boolean =>
    malformed && (rule.type === "alwaysDeny" || rule.type === "alwaysAsk");
  // Told from the rules' text alone, so it is known wherever matching stops.
  const firstGateAt = auditRules.findIndex((entry) => gatesAll(entry) && !entry.dead);

  // Matching rules against tools has a bound of its own: the checks above
  // may have spent theirs, and these are other matches.
  const work = new CoverageWork(input.coverageBudget ?? { steps: AUDIT_COVERAGE_LIMITS.steps });
  /** Where matching stopped, in words, once its bound is spent. */
  let stoppedAt: string | undefined;
  /** How a rule covers a tool by the first of `names` it matches; `undefined` once the bound is spent. */
  const coverageBy = (entry: AuditRule, names: readonly string[]): Coverage | undefined => {
    for (const name of names) {
      const coverage = work.coverage(entry.compiled, name);
      if (coverage !== "none") return coverage;
    }
    return "none";
  };

  type Deciding = { rule: RuleLike; coverage: Coverage; at: number };
  /** A tool's deciding rule, charged its text, because the report quotes it beside the tool. */
  const decide = (rule: RuleLike, coverage: Coverage, at: number): Deciding => {
    work.spend(rule.pattern.length);
    return { rule, coverage, at };
  };

  for (const tool of grantedTools) {
    const flags = flagsOf(tool);
    // The name the engine matches rules against. A builtin's comes from its
    // flags: `toRegisteredName` gets `javascript` → "Javascript" wrong, and a
    // live `alwaysDeny JavaScript` was then reported as unused (C032).
    const registered = registeredNameOf(tool, flags);
    // The engine only ever sees the registered name, so a builtin's rule is
    // matched against that alone — a glob that matches the spec KEY (`web*`
    // against `webFetch`) never fires at run time and must not be reported as
    // the tool's decision. A tool the manifest does not describe keeps both
    // spellings, since its registered name is a guess.
    const names = flags !== undefined || registered === tool ? [registered] : [tool, registered];
    let matched: Deciding | undefined;
    /** The first rule not matched against this tool, where matching stops at it. */
    let unreadFrom: number | undefined;
    for (const [at, entry] of auditRules.entries()) {
      if (stoppedAt !== undefined) break;
      const { rule, key } = entry;
      // Each tool and rule paired costs a step, matched or stepped over.
      if (!work.spend(1)) {
        stoppedAt = `the tool "${tool}"`;
        unreadFrom = at;
        break;
      }
      if (entry.skipped || entry.dead) continue;
      if (entry.malformed) {
        // Mirror the engine: a broken guard still gates, a broken grant does
        // not. Scanning in declaration order, so this rule wins here exactly
        // when it would win there.
        if (gatesAll(entry)) {
          matched = decide(rule, "full", at);
          usedRules.add(key);
          break;
        }
        continue;
      }
      const coverage = coverageBy(entry, names);
      if (coverage === undefined) {
        stoppedAt = `the tool "${tool}"`;
        unreadFrom = at;
        break;
      }
      if (coverage !== "none") {
        // The first rule that speaks to the tool is its decision; one that
        // speaks only to some calls (`Edit(curriculum.md)`) leaves the rules
        // after it reachable for the others (`Edit(eval/**)`), so they are
        // not reported as matching nothing. A rule that covers every call
        // shadows the rest.
        if (matched === undefined) matched = decide(rule, coverage, at);
        usedRules.add(key);
        if (coverage === "full") break;
      }
    }
    // Matching stopped after a rule that decides some calls. A rule below it
    // that gates every tool is the decision, as when nothing stops, unless a
    // rule between them, not matched, covers every call first.
    let gateUnverified = false;
    const gate = auditRules[firstGateAt];
    if (
      matched !== undefined &&
      unreadFrom !== undefined &&
      gate !== undefined &&
      firstGateAt >= unreadFrom
    ) {
      gateUnverified = auditRules
        .slice(unreadFrom, firstGateAt)
        .some(({ compiled }) => compiled?.argGlob === null);
      matched = decide(gate.rule, "full", firstGateAt);
      usedRules.add(gate.key);
    }
    // Matching stopped before a rule was found: there may be one.
    const undecided = matched === undefined && stoppedAt !== undefined;
    const external = isExternalTool(tool, flags);
    const isDestructive =
      destructive.has(tool) || destructive.has(registered) || flags?.destructive === true;
    const ruled = matched === undefined ? undefined : decisionOf(matched.rule.type);
    const decision =
      matched === undefined
        ? flags !== undefined
          ? unmatchedDecision(input.mode, flags)
          : fallback
        : modeOverridesRules
          ? "deny"
          : // The sandbox floor holds even over a matching allow: only an
            // allow can let a sandboxed tool through, and only with a sandbox.
            flags?.requiresSandbox === true && ruled !== "allow"
            ? "deny"
            : (ruled as string);
    const entry: ToolPermission = {
      tool,
      decision,
      ...(matched !== undefined ? { rule: matched.rule } : {}),
      conditional: matched?.coverage === "conditional",
      external,
      ...(isDestructive ? { destructive: true } : {}),
      ...(flags !== undefined
        ? {
            readOnly: flags.readOnly,
            requireJustification: flags.requireJustification,
            requiresSandbox: flags.requiresSandbox,
          }
        : {}),
      flagsFrom: flags !== undefined ? "builtin" : "name",
      ...(undecided ||
      gateUnverified ||
      (matched !== undefined && uncheckedFrom !== undefined && matched.at >= uncheckedFrom)
        ? { unverified: true as const }
        : {}),
    };
    tools.push(entry);

    if (flags?.requireJustification === true && decision !== "deny") {
      findings.push({
        tool,
        reason:
          input.justificationJudge === undefined || input.justificationJudge === "rule-based"
            ? "needs a justification on every call, and this spec sets no security.justification.judge: outside tests the default judge denies every such call unless CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION=1. Set security.justification.judge: claude"
            : `needs a justification on every call, judged by ${input.justificationJudge}`,
      });
    }

    // Whether a rule names it was not worked out, so neither is what follows.
    if (undecided) continue;
    // What an unruled call comes to: this tool's own answer when its flags
    // are known, else the mode's general fallback.
    const unruled =
      flags !== undefined
        ? `${unmatchedDecision(input.mode, flags)} (mode ${input.mode})`
        : fallback;
    if (matched === undefined && external) {
      findings.push({
        tool,
        reason: `reaches outside the process (${registered}) and no declared rule names it — it resolves to the mode fallback: ${unruled}`,
      });
    } else if (matched === undefined && isDestructive) {
      findings.push({
        tool,
        reason: `is destructive and no rule names it — it resolves to the mode fallback: ${unruled}`,
      });
    } else if (matched?.coverage === "conditional" && (external || isDestructive)) {
      // Quoted once more, in the finding.
      work.spend(matched.rule.pattern.length);
      findings.push({
        tool,
        reason: `is covered only by the argument-scoped rule "${matched.rule.pattern}" — calls whose arguments fall outside that glob resolve to the mode fallback: ${unruled}`,
      });
    }
  }

  // A rule naming a tool the spec does not grant cannot fire. Worth saying:
  // it is usually a rename or a tool that was dropped and the guard left —
  // unless it can match a declared MCP server's tools, which only the server
  // can list, or a tool the runtime may add on its own.
  const byPattern = (a: RuleLike, b: RuleLike) =>
    compareStrings(a.pattern, b.pattern) || compareStrings(a.type, b.type);
  const unusedRules: RuleLike[] = [];
  const mcpServerRules: Array<RuleLike & { servers: string[] }> = [];
  const runtimeToolRules: Array<RuleLike & { tools: string[] }> = [];
  const mayRegister = [...new Set(input.mayRegisterTools ?? [])].sort(compareStrings);
  // What reading the declared servers' names for one rule costs.
  const serverCost = mcpServers.reduce((n, server) => n + 1 + server.length, 1);
  /** Which of `mayRegister` a rule names; `undefined` once the bound is spent. */
  const namedBy = (entry: AuditRule): string[] | undefined => {
    const named: string[] = [];
    for (const tool of mayRegister) {
      const coverage = work.spend(1) ? work.coverage(entry.compiled, tool) : undefined;
      if (coverage === undefined) return undefined;
      if (coverage !== "none") named.push(tool);
    }
    return named;
  };
  const stoppedInTools = stoppedAt !== undefined;
  let unclassified = 0;
  for (const entry of auditRules) {
    const { rule, key } = entry;
    if (usedRules.has(key)) continue;
    // A rule the checker says can never fire, or an allow plan mode ignores,
    // matches nothing whatever tools the runtime adds.
    if (entry.dead || entry.skipped) {
      unusedRules.push(rule);
      continue;
    }
    if (stoppedAt === undefined && !work.spend(serverCost + rule.pattern.length)) {
      stoppedAt = `the rule "${key}"`;
    }
    const servers = stoppedAt === undefined ? mcpServersReachedBy(rule.pattern, mcpServers) : [];
    if (servers.length > 0) {
      mcpServerRules.push({ ...rule, servers });
      continue;
    }
    const named = stoppedAt === undefined ? namedBy(entry) : undefined;
    if (named === undefined) {
      stoppedAt ??= `the rule "${key}"`;
      unclassified++;
    } else if (named.length > 0) runtimeToolRules.push({ ...rule, tools: named });
    else unusedRules.push(rule);
  }
  unusedRules.sort(byPattern);
  mcpServerRules.sort(byPattern);
  runtimeToolRules.sort(byPattern);

  if (blanketGate !== undefined) {
    findings.push({
      tool: "<every tool>",
      reason: `the rule "${blanketGate.type} ${blanketGate.pattern}" does not compile, and the engine fails a broken ${blanketGate.type === "alwaysDeny" ? "deny" : "ask"} CLOSED — it gates every call regardless of what it was meant to name`,
    });
  }
  if (stop !== undefined) {
    findings.push({
      tool: "<every tool>",
      reason: `the permission rule checks do a bounded amount of work and stopped at the rule "${stop.type} ${stop.pattern}" in permissions.rules, so a decision that rests on it or on a rule after it is marked unverified: that rule may be one that can never fire`,
    });
  }
  if (stoppedAt !== undefined) {
    const undecided = stoppedInTools
      ? "each tool with no decision by then is marked unverified, and "
      : "";
    const rules = unclassified === 1 ? "1 rule is" : `${unclassified} rules are`;
    findings.push({
      tool: "<every tool>",
      reason: `matching rules against tools does a bounded amount of work and stopped at ${stoppedAt}: ${undecided}${rules} listed in neither unusedRules, mcpServerRules nor runtimeToolRules`,
    });
  }
  if (modeOverridesRules) {
    findings.push({
      tool: "<every tool>",
      reason:
        'permissions.mode is "plan": the engine ignores every allow rule, denies a call any deny or ask rule matches (plan mode cannot ask), and otherwise allows read-only tools and denies the rest — the decisions reported here are computed that way',
    });
  }

  findings.sort((a, b) => compareStrings(a.tool, b.tool) || compareStrings(a.reason, b.reason));
  return {
    mode: input.mode,
    askMode: input.askMode,
    fallback,
    tools,
    unusedRules,
    mcpServerRules,
    runtimeToolRules,
    malformedRules,
    modeOverridesRules,
    ruleProblems,
    findings,
  };
}
