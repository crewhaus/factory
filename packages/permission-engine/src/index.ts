/**
 * Catalog R8 `permission-engine` — modes, layered rule sources, decisions.
 *
 * Modes
 *   default — ask on first encounter; rules can pre-decide
 *   plan    — read-only; non-readOnly tools always denied. Only deny and ask
 *             rules are consulted (both deny); allow rules are ignored, so
 *             plan mode can never be widened, and the sandbox floor holds —
 *             plan never allows what auto would not
 *   auto    — read-only auto-allow; destructive auto-ask; rules can override
 *   bypass  — allow everything (CLI flag only — see security note)
 *
 * Floors (no rule can lift them; bypass consults only the one for private notes)
 *   sandbox       — a `requiresSandbox` tool needs a real sandbox backend and,
 *                   outside plan mode, an explicit alwaysAllow
 *   runtime state — a call that is not read-only never writes inside
 *                   `EvaluateOptions.protectedRoots` (the session logs,
 *                   spilled tool results and proof bundles the gates read as
 *                   evidence, and the files that control the run: the
 *                   harness's run files, settings, gate records, environment
 *                   files, compiled bundle and dependencies, Hangar's directory),
 *                   nor acts beneath a directory that holds one, apart from the
 *                   workspace root and an ancestor that holds only the workspace's
 *                   own roots, which the rules decide
 *   credentials   — on a run that sets `EvaluateOptions.credentialRoots`, a call
 *                   that names one of those files, or a file
 *                   `isCredentialFileName` matches, is denied, read-only or
 *                   not; `Bash` and `RunCommand` stay outside it
 *   private notes — on a run that sets `EvaluateOptions.notesKeptOut`, a call that
 *                   is not read-only writes nothing in a harness's state directory
 *                   but for its worktrees, in `bypass` too
 *
 * Rule sources (priority high → low)
 *   flag → settings → yaml → hooks → builtin
 * The first matching rule in source-priority order wins. A later source
 * cannot override an earlier source's decision.
 *
 * Rule types: alwaysAllow / alwaysDeny / alwaysAsk
 *
 * An argument-scoped rule (`Tool(glob)`) is matched differently by type
 * (0.7.1): an allow needs EVERY operative value of the call to match its
 * glob, a deny or ask fires when ANY does. See `matchesPattern` in
 * `@crewhaus/tool-permission-matcher`.
 *
 * SECURITY: `mode: bypass` must NEVER come from a config file. Both
 * `parsePermissionsConfig()` (yaml/settings) and the Zod schema reject it
 * explicitly. Bypass enters the system through the `--permission-mode bypass`
 * CLI flag and nothing else. See the T8 test in src/index.test.ts.
 *
 * References: claude-code/utils/permissions/ (24 files); AI-Harness-Systems
 * §Policy engine.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  type LedgerRead,
  type StandingRuleRow,
  createStandingRuleReader,
  ruleIsLive,
} from "@crewhaus/control-records";
import { CrewhausError } from "@crewhaus/errors";
import { DISPLAY_CONTROL_SOURCE } from "@crewhaus/tool-categories";
import {
  type CompiledPattern,
  OPERATIVE_ARG_FIELDS,
  type OperativeValue,
  type OperativeValueKind,
  type RulePolarity,
  compilePattern,
  escapeGlobLiteral,
  globOtherReadings,
  globStarts,
  matchesPattern,
} from "@crewhaus/tool-permission-matcher";
import {
  appendRefusal,
  foldedName,
  inStateDirectory,
  inWorktreeOf,
  isCredentialFileName,
  namesGitDirectory,
  namesStateDirectory,
  notesKeptOutRefusal,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import { RECORD_MAX_BYTES, readRegularText } from "@crewhaus/tool-safety/regular-file";
import { z } from "zod";
import { DRIVE_PATH, floorKey, liesUnder, pathKeys, placeKey } from "./floor-key";
import { type TextReading, textReading } from "./text-paths";

export {
  type InputText,
  MAX_INPUT_DEPTH,
  MAX_INPUT_ENTRIES,
  type TextPlace,
  type TextPlaces,
  type TextReadingOptions,
  inputTexts,
  textPlaces,
} from "./text-paths";

export type PermissionMode = "default" | "plan" | "auto" | "bypass";
export type RuleType = "alwaysAllow" | "alwaysDeny" | "alwaysAsk";
export type RuleSource = "flag" | "settings" | "yaml" | "hook" | "builtin";

export type PermissionRule = {
  readonly type: RuleType;
  readonly pattern: string;
  readonly source: RuleSource;
  /**
   * Whether the rule still stands, asked each time it could match. Only a settings
   * allow kept by a standing-rule record carries it ({@link loadSettingsRules}): a rule
   * that answers `false` (revoked, or past its end) matches nothing. Absent: the rule
   * stands as written.
   */
  readonly live?: () => boolean;
};

export type RuleSet = {
  readonly flag: ReadonlyArray<PermissionRule>;
  readonly settings: ReadonlyArray<PermissionRule>;
  readonly yaml: ReadonlyArray<PermissionRule>;
  readonly hooks: ReadonlyArray<PermissionRule>;
  readonly builtin: ReadonlyArray<PermissionRule>;
};

export type ToolCallContext = {
  readonly toolName: string;
  /**
   * The call's input. Pass it AFTER the tool's schema has parsed it (unknown
   * keys stripped, defaults filled in): that is what the tool acts on, so it
   * is what a rule must be checked against.
   */
  readonly input: unknown;
  /**
   * The values of the tool's declared `operativeArgs`, canonicalised (paths
   * resolved against the workspace, URLs parsed). When present, argument
   * globs are matched against these instead of `input`. Absent ⇒ the tool
   * declares none, and the matcher falls back to `input`'s string values.
   */
  readonly operativeValues?: ReadonlyArray<OperativeValue>;
  /**
   * 0.8.0 — what the runtime-state floor reads (`EvaluateOptions
   * .protectedRoots`): the values of the fields the call WRITES. The runtime
   * leaves out a field declared `relocates` that names a store inside the
   * run's record, which the tool works in through its own format
   * (EmitTraceEvent's namespaced `custom.*` lines), or one the tool reads whole
   * (IncidentBundle's sessions), and one declared `source`, where the tool
   * takes a value FROM (the files IndexBuild indexes). Empty for a tool that
   * declares `[]`, read-only or not: what it carries is text. Absent ⇒
   * `operativeValues`.
   */
  readonly floorValues?: ReadonlyArray<OperativeValue>;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  /**
   * Section 18 — when true, the tool is gated behind the production
   * safety floor. `evaluate()` refuses to grant `allow` in default mode
   * unless an `alwaysAllow` rule matches AND a non-noop sandbox backend
   * is configured (`sandboxAvailable: true`).
   */
  readonly requiresSandbox?: boolean;
  /**
   * The tool checks every place it writes beneath a directory it names
   * against the roots on its bridge (`ToolDefinition.checksOwnTargets`). Only
   * {@link EvaluateOptions.protectedFiles} reads it: for such a call a store
   * file is read the `inside` way alone. Absent ⇒ the `above` way too.
   */
  readonly checksOwnTargets?: boolean;
};

export type Decision = "allow" | "deny" | "ask";

/**
 * Section 18 — extra signals the runtime threads through. `sandboxAvailable`
 * is true when a non-noop sandbox backend is wired; without it, any
 * `requiresSandbox: true` tool is denied even if a rule would have allowed
 * it. This keeps the noop backend strictly test-scope.
 */
export type EvaluateOptions = {
  readonly sandboxAvailable?: boolean;
  /**
   * 0.8.0 (design/0.8.0-provability-release.md §1 principle 1, §5.2) — the
   * runtime's own record of the run, and the files that control it: paths
   * (absolute, or relative to the workspace) that the runtime and CrewHaus's
   * own code write and no agent tool may. A root is a directory, protecting
   * everything under it, or an exact file, protecting that file alone. The
   * record is what the gates read as evidence — the session event logs
   * (every `tool_use` and `tool_result` the provability gate grounds a claim
   * on, and `continuity.proof` resolves), the tool results the runtime
   * spilled to a file (read whole as a long fetch's body) and the proof
   * bundles. The files that control the run decide what the agent may do
   * next — the harness's run files (`.crewhaus/run`), its settings file
   * (`.crewhaus/settings.json`: permission rules, runtime hooks and the
   * manager's spawn hooks) and Hangar's directory (the Hangar root). A call
   * that is not read-only and names a path inside one is DENIED whatever a
   * rule says — the runtime-state floor, beside the sandbox floor: a
   * hand-written log line holding a fetch that never ran would otherwise
   * ground any text under any URL. Only `bypass` mode, which consults the
   * floor for private notes alone ({@link notesKeptOut}), lets such a call
   * through. Absent ⇒ no floor.
   *
   * The floor reads the call's operative values, so it covers every tool that
   * names where it writes (Write, Edit, MultiEdit, the fsx writers' paths).
   * A writer that acts BENEATH a directory it names (`beneath`) — a tree
   * removed, emptied, imported into, migrated, copied, moved or extracted
   * onto it — is denied when a root lies under that directory: one inside the
   * workspace (`.crewhaus` holds `.crewhaus/run` and `.crewhaus/settings.json`:
   * StateImport's `stateDir`, StoreMigrate's `to`), and one outside it,
   * ancestors of the workspace included, compared where it lands against the
   * roots outside the workspace (see {@link workspaceRoots}); a path that leaves
   * its directory and lands inside the workspace meets the roots inside it. A
   * pattern a tool lists by is read as a walk of each directory a library may
   * list it from (`globStarts`), the one written before its first wildcard among
   * them, and one that leads out of that one (`globClimbs`) as a walk of
   * everything. The workspace
   * root itself is left to the rules, since a git pathspec, a patch's `cwd` or
   * a harness directory defaults to `.` and every such call would otherwise be
   * refused;
   * a writer that acts beneath it checks its own targets against the same
   * roots, which the runtime hands it on the bridge
   * (`RuntimeBridge.protectedRoots`; CopyPath, MovePath, RemovePath,
   * ArchiveExtract, GitApplyPatch, SpecPin, DeployRollback). Neither can see where a shell command
   * writes: `Bash` / `RunCommand` stay a documented residual, closed only by
   * keyed integrity on the log lines themselves (a MAC with a key outside
   * the tree the agent can write), as does `bypass` mode.
   *
   * A value is compared by name, as a filesystem that folds names compares
   * it (`foldedName`), where the canonicaliser marks it `caseInsensitive`, and
   * where nothing says how its volume compares names: a path outside the
   * workspace, and the text of a tool that declares no paths. Any other value
   * compares exactly. Each string of a tool that declares no paths, an object's
   * keys and the path a `file:` URL names included, is compared by every place it
   * names ({@link textPlaces}): as written, and where it lands from the working
   * directory or the home directory. It is not compared with the relative roots of
   * {@link NAMES_IN_TEXT}, which are ordinary words and file names there; their
   * absolute spellings still are. An input too large or too deeply nested to read
   * whole ({@link inputTexts}) is denied.
   *
   * When the list is not empty the floor also denies a call that is not
   * read-only and names a path with a name git treats as its own directory
   * (`namesGitDirectory`), wherever it lies in the workspace: that directory
   * belongs to git and to the person running it. A value is read by its
   * workspace-relative spellings, so a link to one is caught by where it leads
   * and a workspace that itself sits under such a name is not walled off. A
   * field declared `relocates` is left out, as its writer adds fixed
   * subdirectories and suffixes. A string from a tool that declares no paths
   * counts only when a name follows that one and it holds no `://`, whitespace
   * or glob characters, and the place it lands at inside the workspace counts when
   * that place does: a URL, a sentence, a search term or an exclude pattern
   * is not a path being written, and that tool may be a chat post, where the
   * deny would have no rule to lift it. Any other such string goes to the rules.
   */
  readonly protectedRoots?: ReadonlyArray<string>;
  /**
   * A store's own files, kept from every tool but the store's own (the
   * continuity store's `focus.md`, `goals.yaml`, `plans`, ... under
   * `.crewhaus/state/<spec>/`). A call that is not read-only and names one,
   * or a path inside one, is denied before any rule is read, as a
   * {@link protectedRoots} root is, and so is one that acts beneath a
   * directory holding one. The one difference: for a tool that checks its own
   * targets against the roots on its bridge (`ToolCallContext
   * .checksOwnTargets`), a file is read the `inside` way only, so StateImport
   * over the whole of `.crewhaus/state` is left to the tool's own per-entry
   * check, which refuses an entry landing on one. Only `bypass` skips it.
   * Absent ⇒ no check.
   */
  readonly protectedFiles?: ReadonlyArray<string>;
  /**
   * The files a run keeps from its agent's tools. A call that names one, or a
   * file `isCredentialFileName` matches, is denied whatever a rule says,
   * read-only or not. The runtime sets this on a `channel` or `managed` run.
   * Only `bypass` skips it, and `Bash` and `RunCommand` stay outside it.
   * Absent ⇒ no check.
   */
  readonly credentialRoots?: ReadonlyArray<string>;
  /**
   * Every spelling of the state directories (`.crewhaus`) a run's file tools write nothing in,
   * given while its conversation has used a person's profile notes: a copy of such a directory
   * keeps what lies there. A call that is not read-only and names a path in one, or acts beneath
   * a directory that holds one, is denied in every mode, `bypass` included, read as
   * {@link protectedRoots} is and after it and {@link protectedFiles}.
   *
   * With them, a path inside the workspace with the name of a state directory anywhere in it
   * counts as in one, and so does a text of a tool that declares no paths in which that name
   * stands by itself or with a separator after it. What lies strictly inside
   * `workspaces/<name>/wt/` of a state directory, its worktrees, is not in it
   * ({@link inWorktreeOf}).
   * Absent ⇒ no check.
   */
  readonly notesKeptOut?: ReadonlyArray<string>;
  /**
   * The workspace root's absolute spellings (as the run names it, and with its links
   * followed). A directory outside the workspace that a call acts beneath (`..`, an
   * ancestor such as the home directory, a workspace link that leads out) is compared,
   * where it lands, against the {@link protectedRoots}, {@link protectedFiles} and
   * {@link credentialRoots} that lie outside the workspace, whether or not it also holds
   * the workspace; a root inside the workspace is compared by its workspace-relative
   * spellings alone, so an ancestor is not refused for the workspace's own roots, and
   * an absolute place that lies inside the workspace is compared with them by its
   * workspace-relative path.
   * Absent ⇒ every absolute root is compared with such a directory.
   *
   * With them, a string from a tool that declares no paths that leads out of the
   * working directory (`../x`) is also read joined to each absolute one of them, so
   * it meets an absolute root there, and a place such a string lands at
   * ({@link textLanding}) that lies inside the workspace is compared by its
   * workspace-relative path alone. Absent ⇒ no string is joined, and every landing
   * is compared by its absolute path.
   */
  readonly workspaceRoots?: ReadonlyArray<string>;
  /**
   * The home directory's absolute spellings (as the system names it, and with its links
   * followed). A string from a tool that declares no paths that is `~`, or starts with
   * `~/`, is also read joined to each of them. Whose directory a `~name/` names is not
   * known, so what follows it is read joined to each of them, to the workspace, and to each
   * directory above one of these or above a file or directory a check keeps outside the
   * workspace. A home directory that is such a kept place itself is read for each name, and
   * one that lies in a kept place for a name an account may have, which has a letter and no
   * white space. Any other of them that a check keeps, or that lies in one it keeps, is read
   * for its own last name alone. One above whose own name starts with a `.` is nobody's home:
   * it is read once a `..` has led out of the `~name`, or for its own last name.
   * Absent ⇒ no string is read from a home directory.
   */
  readonly homeRoots?: ReadonlyArray<string>;
  /**
   * Where a string from a tool that declares no paths lands: the absolute places it names,
   * with `/` between names, every link along it followed as the system follows it. It is
   * given the text as written, since `..` after a link leads out of the directory the link
   * leads to, or the absolute path a `~/` text or a `file:` URL stands for. The places are
   * compared with the {@link protectedRoots}, {@link protectedFiles} and
   * {@link credentialRoots}. `[]`: nothing opens the text, which is then read as written.
   * `undefined`: something may open it, and where cannot be told, so it counts as naming
   * every root. The runtime gives a reader of its own to each evaluation of a call.
   * Absent ⇒ no string is followed through a link.
   */
  readonly textLanding?: (text: string) => ReadonlyArray<string> | undefined;
};

/**
 * Decision details. `evaluate()` returns just the Decision (back-compat);
 * `evaluateWithReason()` exposes the structured form so runtime-core can
 * publish `permission_decision { reason }` events.
 */
export type DecisionDetails = {
  readonly decision: Decision;
  readonly reason?: string;
};

export class PermissionConfigError extends CrewhausError {
  override readonly name = "PermissionConfigError";
  constructor(message: string, cause?: unknown) {
    super("config", message, cause);
  }
}

const SOURCE_PRIORITY: ReadonlyArray<keyof RuleSet> = [
  "flag",
  "settings",
  "yaml",
  "hooks",
  "builtin",
];

export const emptyRuleSet: RuleSet = {
  flag: [],
  settings: [],
  yaml: [],
  hooks: [],
  builtin: [],
};

/**
 * #383 — the runtime's own bookkeeping toolset: the `Skill` loader plus the
 * non-destructive continuity tools (`@crewhaus/tool-plan`'s focus/plan/goal
 * family). Continuity is default-on, and the agent loop calls these
 * autonomously on every fresh session — with varying input, so on a headless
 * surface (`ask_mode: pause`) an unruled loop parks on its OWN bookkeeping
 * and a one-shot `(toolName, inputHash)` grant can never satisfy the next
 * call. These are local-only reads/writes to the harness's continuity store
 * (no network, no process boundary), so they get a builtin `alwaysAllow` —
 * the same reasoning that already allows `Read`/`Glob`/`Grep`. `MemoryClear`
 * is deliberately EXCLUDED: it erases continuity state, so it keeps the
 * mode-default behavior unless a spec rule allows it. A spec can still
 * override any of these (the `yaml` source outranks `builtin`).
 */
export const BUILTIN_BOOKKEEPING_RULES: ReadonlyArray<PermissionRule> = [
  { type: "alwaysAllow", pattern: "Skill", source: "builtin" },
  { type: "alwaysAllow", pattern: "FocusRead", source: "builtin" },
  { type: "alwaysAllow", pattern: "FocusWrite", source: "builtin" },
  { type: "alwaysAllow", pattern: "PlanRead", source: "builtin" },
  { type: "alwaysAllow", pattern: "PlanUpdate", source: "builtin" },
  { type: "alwaysAllow", pattern: "PlanComplete", source: "builtin" },
  { type: "alwaysAllow", pattern: "GoalWrite", source: "builtin" },
  { type: "alwaysAllow", pattern: "GoalUpdate", source: "builtin" },
  { type: "alwaysAllow", pattern: "GoalList", source: "builtin" },
  // #405 — the toolset-introspection tool. Read-only and side-effect-free,
  // and its whole purpose is breaking the stale-transcript deadlock in a
  // HEADLESS session — an introspection tool that parks on approval there
  // is useless for exactly the case it exists for.
  { type: "alwaysAllow", pattern: "ListTools", source: "builtin" },
  // 0.8.0 (design/0.8.0-provability-release.md §7) — the provability gate's
  // read-only tools. `provability:` installs them without the spec listing
  // them, and the gate's own retry nudge tells the model to run
  // ProvabilityPreflight; on a headless surface an unruled call parks the
  // turn on the gate's bookkeeping. Both only read (the evidence, the
  // checkers' availability).
  { type: "alwaysAllow", pattern: "ProvabilityPreflight", source: "builtin" },
  { type: "alwaysAllow", pattern: "ProofCheckers", source: "builtin" },
  // 0.8.0 (design §6.4, §7) — `ProofCheck` with the BUILTIN checker: the one
  // way to reach the `proven` rung on a sandbox-less harness, and the path
  // `provability: proven` steers the model to first. Unruled, every headless
  // surface (`crewhaus run --prompt`, a channel bot, the managed gateway)
  // parked the honest proven answer on its first proof. The builtin checker
  // parses a certificate in a worker thread under the formal timeout — no
  // container, no network, no process — and the one file a call writes is a
  // new artifact under the proofs root, a place the model cannot name. The
  // sandbox checkers (`ProofCheck(smt)`, `ProofCheck(lean4)`) start a
  // container and keep the mode default; an operator allows them by rule
  // (`crewhaus lint` says so on a headless shape). Like every builtin allow,
  // a spec rule outranks it, and plan mode ignores it (the tool writes).
  { type: "alwaysAllow", pattern: "ProofCheck(builtin)", source: "builtin" },
];

/**
 * Reasonable starting defaults. The CLI seeds these into the `builtin` source.
 * Intentionally small — just dangerous bash forms get an `alwaysAsk`, a
 * few obviously-safe read-only tools get `alwaysAllow`, and the runtime's own
 * bookkeeping toolset rides along via {@link BUILTIN_BOOKKEEPING_RULES}.
 * Everything else falls through to mode-specific behavior (default → ask).
 */
export const BUILTIN_DEFAULT_RULES: ReadonlyArray<PermissionRule> = [
  // `**` (vs `*`) matches across path separators — necessary to catch `rm -rf /tmp/foo`.
  { type: "alwaysAsk", pattern: "Bash(rm**)", source: "builtin" },
  { type: "alwaysAsk", pattern: "Bash(sudo**)", source: "builtin" },
  { type: "alwaysAllow", pattern: "Read", source: "builtin" },
  { type: "alwaysAllow", pattern: "Glob", source: "builtin" },
  { type: "alwaysAllow", pattern: "Grep", source: "builtin" },
  ...BUILTIN_BOOKKEEPING_RULES,
];

function rulePolarity(t: RuleType): RulePolarity {
  return t === "alwaysAllow" ? "allow" : "restrict";
}

function ruleTypeToDecision(t: RuleType): Decision {
  switch (t) {
    case "alwaysAllow":
      return "allow";
    case "alwaysDeny":
      return "deny";
    case "alwaysAsk":
      return "ask";
  }
}

const compileCache = new WeakMap<PermissionRule, CompiledPattern>();
function compile(rule: PermissionRule): CompiledPattern {
  const cached = compileCache.get(rule);
  if (cached !== undefined) return cached;
  const compiled = compilePattern(rule.pattern);
  compileCache.set(rule, compiled);
  return compiled;
}

/**
 * The first rule, in source-priority order, that matches `call` among the
 * rules `consider` admits. Each rule is matched with its own polarity: an
 * allow needs every operative value to match, a deny or ask any one. A rule
 * whose `live` answers `false` is passed over.
 *
 * A malformed rule pattern fails CLOSED for safety rules: an uncompilable
 * `alwaysDeny`/`alwaysAsk` still gates (it counts as a match), so an
 * attacker-influenced broken guard — e.g. a deny pattern in an untrusted
 * sub-agent definition — can't be silently dropped to fail open. A malformed
 * `alwaysAllow` is skipped: a broken grant simply isn't honored.
 */
function firstMatchingRule(
  call: ToolCallContext,
  rules: RuleSet,
  consider: (type: RuleType) => boolean,
): PermissionRule | undefined {
  for (const sourceKey of SOURCE_PRIORITY) {
    for (const rule of rules[sourceKey]) {
      if (!consider(rule.type)) continue;
      // A standing rule its record ended (revoked, or past its end) matches nothing.
      if (rule.live?.() === false) continue;
      try {
        const compiled = compile(rule);
        const matched = matchesPattern(compiled, call.toolName, call.input, {
          polarity: rulePolarity(rule.type),
          ...(call.operativeValues !== undefined ? { operativeValues: call.operativeValues } : {}),
        });
        if (matched) return rule;
      } catch {
        if (rule.type === "alwaysDeny" || rule.type === "alwaysAsk") return rule;
      }
    }
  }
  return undefined;
}

/**
 * Why a sandboxed tool was refused for want of a sandbox. The runtime reads
 * CREWHAUS_SANDBOX through the sandbox's own parser: unset means docker, so
 * the floor only closes on `noop` or a value that names no backend — or in a
 * runtime that never said a sandbox exists.
 */
function noSandboxReason(toolName: string): string {
  return `tool "${toolName}" requires a sandbox, and the runtime reports none (CREWHAUS_SANDBOX is noop or names no backend — set it to docker or podman, or leave it unset for docker)`;
}

/** Is this floor key a workspace-relative path strictly inside the workspace (not `.`, not above it)? */
function insideWorkspace(key: string): boolean {
  return key !== "." && !key.startsWith("/") && key !== ".." && !key.startsWith("../");
}

/** A guarded path that a call names or, with `above`, a directory it acts beneath that holds one. */
type RootHit = {
  readonly root: string;
  readonly above?: string;
  /** The call meets it only because a path in it, or a string of its text, may lie `anywhere`. */
  readonly anywhere?: "path" | "text";
  /** The call meets it only because its input was not read whole. */
  readonly unread?: boolean;
};

/**
 * A refusal no rule can lift, for what the call `does`. One for a path that may lie anywhere,
 * or for an input that was not read whole, says that, and what to send in its place.
 */
function refusal(hit: RootHit, toolName: string, writes: boolean, does: string): DecisionDetails {
  const who = `\`${toolName}\`${writes ? " is not read-only" : ""}`;
  if (hit.unread === true) {
    return {
      decision: "deny",
      reason: `${who}${writes ? ", and" : ":"} its input holds more, or is nested deeper, than can be checked, so it counts as a call that ${does}. Send it in smaller parts — no rule can allow that`,
    };
  }
  if (hit.anywhere === undefined) {
    return {
      decision: "deny",
      reason: `${who} ${writes ? "and " : ""}${does} — no rule can allow that`,
    };
  }
  // A text names no pattern, and a call may hold more of them than are looked up for one.
  const instead =
    hit.anywhere === "text"
      ? ", or send the input in smaller parts"
      : ", and write a pattern from the directory it lists";
  return {
    decision: "deny",
    reason: `${who}${writes ? ", and" : ":"} where a path in the call leads cannot be told, so it counts as a call that ${does} — no rule can allow that. Use the file's ordinary path, or a shorter one${instead}`,
  };
}

/** What {@link protectedRootHit} reports for a path with a name git treats as its own directory. */
const GIT_DIRECTORY = ".git";

/** What {@link notesHit} reports for a path, or a text, with the name of a state directory. */
const STATE_DIRECTORY = ".crewhaus";

/** A string from a tool with no declared paths that reads as a URL, a sentence or a pattern, not a path. */
const NOT_A_PATH = /:\/\/|\s|[*?[\]{}]/;

/**
 * Is one of the names in this key one git treats as its own directory? A name that holds a `\`
 * is none: the key that splits at it has the names on both sides of it.
 */
function holdsGitDirectory(key: string): boolean {
  return key.split("/").some((name) => !name.includes("\\") && namesGitDirectory(name));
}

/** Does a name follow a git directory's name in this floor key? `.git` and `n/.git` name no file in it. */
function namesInsideGitDirectory(key: string): boolean {
  const last = key.lastIndexOf("/");
  return last > 0 && namesGitDirectory(key.slice(0, last));
}

/**
 * Relative roots that mean something else in the text of a tool that declares no
 * paths: words for a label, a channel or a branch, and file names that every
 * repository in another system holds.
 */
const NAMES_IN_TEXT: ReadonlySet<string> = new Set([
  "dist",
  "build",
  "node_modules",
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
]);

/**
 * The protected root a call reaches (see `EvaluateOptions.protectedRoots`),
 * and how, or `undefined`. Read from the call's `path` operative values (its
 * `floorValues` when the runtime names the written fields) — every
 * spelling the runtime's canonicaliser gives (workspace-relative and
 * absolute, symlinks followed, the name as sent), case folded where the
 * filesystem folds it — or, for a tool that declares none, from the strings
 * in its input, each by every place it names ({@link textPlaces}; the runtime
 * passes empty `floorValues` for one that declares `[]`, whose strings are text). Read from a tool that declares none,
 * the relative roots of {@link NAMES_IN_TEXT}, and any name below one, are not
 * taken for paths, so a label, a channel or a branch of that name, or a file of
 * that name in another system, is not refused: an absolute spelling is still
 * read, as every other root is. A plugin tool that writes such a file declares
 * `operativeArgs`, and an MCP tool that writes files is decided by a rule on that
 * tool. A path is caught when it IS a protected root or lies under one (`inside`), and a directory the call acts BENEATH (its
 * value's `beneath` prefixes: a tree removed, emptied, imported into or
 * migrated onto) when a root lies under it (`above`) — `.crewhaus` for the
 * session logs at `.crewhaus/sessions`, which StateImport and StoreMigrate
 * could otherwise fill with a forged fetch. The workspace root itself is left
 * to the rules: a git pathspec, a patch or a harness directory defaults to `.`,
 * and every such call would be refused; a writer that acts beneath the
 * workspace root checks its own targets against the roots on the bridge, and a
 * shell command stays a residual. The `above` reading compares a directory
 * inside the workspace by its workspace-relative spellings against the roots
 * inside it, and a directory outside it (an ancestor that holds the workspace,
 * and a workspace link that leads out, included) where it lands, absolute,
 * against the absolute roots outside the workspace
 * (`EvaluateOptions.workspaceRoots`; without it, every absolute root): `..` with a
 * Hangar root beside the workspace, and a link to the directory that holds one,
 * are caught, and, given the workspace root's spellings, an ancestor is not refused
 * for the workspace's own roots. An absolute place of such a value that lies inside
 * the workspace is compared by its workspace-relative path against the roots inside
 * it. A pattern (`globPattern`) is
 * compared as written, and from each directory a library may list it from
 * (`globStarts`), and one that leads out of its fixed start (`globClimbs`) walks every
 * root. A path with a name git treats as its own directory is reported as
 * {@link GIT_DIRECTORY}, before any root is compared.
 */
function protectedRootHit(
  call: ToolCallContext,
  opts: EvaluateOptions,
  text: TextReading,
): RootHit | undefined {
  if (call.readOnly || opts.protectedRoots === undefined || opts.protectedRoots.length === 0) {
    return undefined;
  }
  return rootHit(
    call.floorValues ?? call.operativeValues,
    text,
    opts.protectedRoots,
    undefined,
    false,
    opts.workspaceRoots,
  );
}

/**
 * The store file a call names or acts beneath (see
 * `EvaluateOptions.protectedFiles`), or `undefined`. Read as
 * {@link protectedRootHit} reads a root, except for a tool that checks its own
 * targets (`ToolCallContext.checksOwnTargets`): for it, the `inside` way only,
 * so a directory it acts beneath is never compared and StateImport keeps
 * importing into the directory holding a store.
 */
function protectedFileHit(
  call: ToolCallContext,
  opts: EvaluateOptions,
  text: TextReading,
): RootHit | undefined {
  if (call.readOnly || opts.protectedFiles === undefined || opts.protectedFiles.length === 0) {
    return undefined;
  }
  const hit = rootHit(
    call.floorValues ?? call.operativeValues,
    text,
    opts.protectedFiles,
    undefined,
    call.checksOwnTargets === true,
    opts.workspaceRoots,
  );
  // The git-directory name check is the roots' to answer.
  return hit === undefined || hit.root === GIT_DIRECTORY ? undefined : hit;
}

/**
 * What a call names among the files a run keeps from its tools (see
 * `EvaluateOptions.credentialRoots`), read-only or not, or `undefined`. It reads
 * all of the call's operative values, a field the call only reads from included,
 * so a tool's `reads`, `source` and `relocates` fields count here. A tool that
 * declares `[]` has no such values (`floorValues` is empty for it), and what it
 * carries is text. A string from a tool that declares nothing counts as a path
 * unless it reads as text ({@link readsAsText}): that tool may be a chat post,
 * where the deny would have no rule to lift it. A path is compared by every place
 * it names ({@link textPlaces}), and the one a `file:` URL names is a path whatever
 * it holds.
 */
function credentialHit(
  call: ToolCallContext,
  opts: EvaluateOptions,
  text: TextReading,
): RootHit | undefined {
  if (opts.credentialRoots === undefined) return undefined;
  return rootHit(
    call.operativeValues ?? call.floorValues,
    text,
    opts.credentialRoots,
    isCredentialFileName,
    false,
    opts.workspaceRoots,
    !call.readOnly,
  );
}

/**
 * The state directory a call reaches where its conversation keeps out of them (see
 * `EvaluateOptions.notesKeptOut`), or `undefined`. Read as {@link protectedRootHit} reads a root.
 */
function notesHit(
  call: ToolCallContext,
  opts: EvaluateOptions,
  text: TextReading,
): RootHit | undefined {
  if (call.readOnly || opts.notesKeptOut === undefined) return undefined;
  return rootHit(
    call.floorValues ?? call.operativeValues,
    text,
    opts.notesKeptOut,
    undefined,
    false,
    opts.workspaceRoots,
    true,
    true,
  );
}

/** Punctuation a sentence or clause ends on, and a file name rarely does. */
const ENDS_A_CLAUSE = /[.,:;!?)\]'"`]$/;

/**
 * Whether a string from a tool that declares no paths reads as text, not as a
 * file: a URL, or one whose last written name holds whitespace, or one with
 * whitespace in it whose last name ends on a clause's punctuation. The name is
 * taken as written, since {@link foldedName} cuts it at `:` and trims its end. A
 * name's own trailing dots and spaces do not count as whitespace in it, and a
 * string that climbs with `..` is read as a path, URL-shaped or not. One pass
 * over the string.
 */
function readsAsText(written: string): boolean {
  const names = written.split(/[\\/]/).filter((name) => name !== "" && name !== ".");
  const last = names[names.length - 1] ?? "";
  if (written.includes("://") && !names.includes("..")) return true;
  let end = last.length;
  while (end > 0 && (last[end - 1] === "." || last[end - 1] === " ")) end--;
  if (/\s/.test(last.slice(0, end))) return true;
  return ENDS_A_CLAUSE.test(last) && /\s/.test(written);
}

/**
 * The walk the checks share: `values` (or the `text` of the input, when there are
 * none) against `roots`, and, when `names` is given, each spelling's last name
 * against it. A name is read as the spelling folds, so a folding volume's other
 * spellings of it are caught. When `names` is given, a string that reads as text
 * is compared to the roots whole, its case aside, and its last name goes unread.
 * The git-directory name check is the floor's alone: it runs when `names` is not
 * given, so the credential check never answers {@link GIT_DIRECTORY}. Any other string
 * is compared by every place it names ({@link textPlaces}): inside the workspace by its
 * workspace-relative path, and with an absolute one against every root. A value flagged
 * outside may still land at, or walk, a place strictly inside the workspace: that
 * place is read by its workspace-relative path too, so it meets the roots inside the
 * workspace and the git-directory name check. `readsPatterns` reads a `globPattern`
 * value: its spellings as written, and each directory a library may list one of them from
 * (`globStarts`), or a pattern it may read one as (`globOtherReadings`), as a place named
 * and as a walk. Whether such a directory is there does not matter: a root is. A value
 * marked `anywhere`, or a string that may lead anywhere, walks every root there is, inside
 * the workspace or out, and so does an input that was not read whole. Of the roots the call
 * names, or holds in a directory it names, the first in the caller's order is reported, and
 * before either of those two.
 *
 * `stateDirectories`: the roots are state directories. What lies in a worktree of one is not in
 * it, one of another harness in the workspace is found by its name, and a text that names one is
 * a hit. The git-directory name check is then the floor's to answer.
 *
 * Each spelling is read once and each key kept once, and a key is looked up among the
 * roots with its parents, so the work grows with the call and not with the call times the
 * roots. A declared path and a root are each compared by both of their {@link pathKeys}: on
 * macOS and Linux a `\` is part of a name.
 */
function rootHit(
  values: ReadonlyArray<OperativeValue> | undefined,
  text: TextReading,
  roots: ReadonlyArray<string>,
  names?: (name: string) => boolean,
  insideOnly = false,
  workspaceRoots?: ReadonlyArray<string>,
  readsPatterns = true,
  stateDirectories = false,
): RootHit | undefined {
  // The workspace root's absolute keys, both ways a name may compare.
  const workspaces = (workspaceRoots ?? []).filter((root) => root.trim() !== "");
  const absoluteKeys = (keysOf: (root: string, fold: boolean) => ReadonlyArray<string>) =>
    workspaces
      .flatMap((root) => [...keysOf(root, false), ...keysOf(root, true)])
      .filter((key) => key.startsWith("/"));
  const workspaceKeys = absoluteKeys(pathKeys);
  /** An absolute key strictly inside the workspace, relative to its root. */
  const fromWorkspace = (key: string): string[] =>
    workspaceKeys.flatMap((root) =>
      key === root || !liesUnder(key, root) ? [] : [key.slice(root === "/" ? 1 : root.length + 1)],
    );
  /** Has `spelling` been read before? Each is read once, however often the call holds it. */
  const seen = new Set<string>();
  const again = (spelling: string): boolean => {
    if (seen.has(spelling)) return true;
    seen.add(spelling);
    return false;
  };
  const keys: NamedKey[] = [];
  const nameKey = (key: string, fold: boolean, named: boolean): void => {
    if (!again(`key ${fold} ${named} ${key}`)) keys.push({ key, fold, named });
  };
  /** Directories the call acts beneath, as workspace-relative keys. */
  const walked: WalkedKey[] = [];
  const walk = (key: string, fold: boolean, opensHidden: boolean): void => {
    if (!again(`walk ${fold} ${opensHidden} ${key}`)) walked.push({ key, fold, opensHidden });
  };
  let inGitDirectory = false;
  let inAnyState = false;
  let anywhere = false;
  let unread = false;
  if (values !== undefined) {
    const readPath = (path: string, fold: boolean, relocates: boolean): void => {
      for (const key of pathKeys(path, fold)) {
        if (!relocates && insideWorkspace(key) && holdsGitDirectory(key)) inGitDirectory = true;
        if (stateDirectories && insideWorkspace(key)) {
          inAnyState ||= inStateDirectory(key.split("/"));
        }
        nameKey(key, fold, true);
      }
      // A drive path is also read as written, relative: on POSIX `C:/../.crewhaus/sessions/x`
      // is a path into the logs, and on Windows the second reading only denies more.
      if (DRIVE_PATH.test(path)) nameKey(floorKey(path, fold, false), fold, true);
    };
    const startsOf = new Map<string, ReadonlyArray<string>>();
    for (const value of values) {
      if (value.kind !== "path" || (value.globPattern === true && !readsPatterns)) continue;
      if (value.anywhere === true) anywhere = true;
      // A path outside the workspace was not walked: how its volume compares
      // names is not known, and folding it only widens what the floor catches.
      const fold = value.caseInsensitive === true || value.outsideWorkspace === true;
      const relocates = value.relocates === true;
      const written = [...value.canonical, ...(value.spellings ?? [])];
      // A pattern names each directory a library may list it from, and walks it. The first
      // may be the workspace root, which is left to the rules; all others lie beneath the next.
      // Libraries read some patterns each in its own way: every reading counts.
      const starts =
        value.globPattern === true
          ? written.flatMap((pattern) => {
              const known = startsOf.get(pattern);
              if (known !== undefined) return known;
              const found = [pattern, ...globOtherReadings(pattern)]
                .flatMap((p) => globStarts(p, { isThere: () => true }).starts.slice(0, 2))
                .map(({ start }) => start);
              startsOf.set(pattern, found);
              return found;
            })
          : [];
      // A place read from its absolute spelling alone also has a name inside the workspace.
      const landsInside = value.outsideWorkspace === true || value.globPattern === true;
      for (const path of [...written, ...starts]) {
        if (path === "" || again(`path ${fold} ${relocates} ${landsInside} ${path}`)) continue;
        readPath(path, fold, relocates);
        if (!landsInside) continue;
        for (const inside of pathKeys(path, fold).flatMap(fromWorkspace)) {
          // Relative, whatever its first name starts with.
          readPath(inside.startsWith("\\") ? `./${inside}` : inside, fold, relocates);
        }
      }
      const opensHidden = value.beneathSkipsHidden !== true;
      const outside = value.outsideWorkspace === true;
      const prefixes = value.globPattern === true ? starts : (value.beneath ?? []);
      for (const prefix of prefixes) {
        if (again(`beneath ${fold} ${opensHidden} ${outside} ${landsInside} ${prefix}`)) continue;
        for (const key of pathKeys(prefix, fold)) {
          // A directory outside the workspace (an ancestor of it, and a workspace link that
          // leads out, included) is compared where it lands, absolute, against the roots
          // outside the workspace.
          if (insideWorkspace(key) || (outside && key.startsWith("/"))) {
            walk(key, fold, opensHidden);
          }
          if (!landsInside) continue;
          // One that lands inside the workspace meets the roots inside it, spelled as they are.
          for (const inside of fromWorkspace(key)) walk(inside, fold, opensHidden);
        }
      }
    }
  } else {
    const { texts, whole } = text.input();
    unread = !whole;
    for (const entry of texts) {
      if (stateDirectories) inAnyState ||= namesStateDirectory(entry.text);
      const isPath = entry.from === "url";
      if (names !== undefined && !isPath && readsAsText(entry.text)) {
        nameKey(floorKey(entry.text, false).toLowerCase(), true, false);
        continue;
      }
      const { places, anywhere: untold } = text.placesOf(entry);
      if (untold) anywhere = true;
      for (const { key, how } of places) {
        // The text says whether its written place reads as a path. A place it lands at inside
        // the workspace counts where either does, the text or the place: the directories above
        // the workspace, a link, and what the link leads to may have any name. One outside the
        // workspace is another repository's.
        const landsInside = how === "landed" && !key.startsWith("/");
        const said = how === "written" ? [entry.text] : landsInside ? [entry.text, key] : [];
        if (said.some((path) => isPath || !NOT_A_PATH.test(path))) {
          inGitDirectory ||= namesInsideGitDirectory(key);
        }
        nameKey(key, true, true);
      }
    }
  }
  if (inAnyState) return { root: STATE_DIRECTORY };
  if (names === undefined && !stateDirectories && inGitDirectory) return { root: GIT_DIRECTORY };
  if (names !== undefined) {
    for (const { key, named } of keys) {
      if (named && names(key.slice(key.lastIndexOf("/") + 1))) return { root: key };
    }
  }
  const compared = roots.flatMap((root): ComparedRoot[] => {
    if (root.trim() === "") return [];
    const exact = pathKeys(root, false);
    if (values === undefined && exact.some((key) => NAMES_IN_TEXT.has(key))) return [];
    return [{ root, exact, folded: pathKeys(root, true) }];
  });
  const first = firstNamed(keys, compared, stateDirectories);
  // Past the first root the call names, no walk is the first.
  const walks = insideOnly ? undefined : walksOf(walked);
  // Whether a root lies in the workspace is read from the names as the system has them.
  const workspacePlaces = absoluteKeys((root, fold) => [placeKey(root, fold)]);
  const inWorkspace = (key: string): boolean =>
    workspacePlaces.some((root) => liesUnder(key, root));
  for (const [at, { root, exact, folded }] of compared.entries()) {
    if (at === first) return { root };
    if (walks === undefined) continue;
    // A root outside the workspace, spelled absolute: an absolute walk meets it. Without the
    // workspace root's spellings, every absolute root is one.
    const place = placeKey(root, false);
    if (!insideWorkspace(place) && (!place.startsWith("/") || inWorkspace(place))) continue;
    const above = walks(exact, folded);
    if (above !== undefined) return { root, above };
  }
  const guarded = compared[0]?.root;
  if (anywhere && !insideOnly && guarded !== undefined) {
    return { root: guarded, above: "/", anywhere: values === undefined ? "text" : "path" };
  }
  return unread && guarded !== undefined ? { root: guarded, unread: true } : undefined;
}

/** A path a call names, as one of its {@link pathKeys}; `named` where its last name is one a check may read. */
type NamedKey = { readonly key: string; readonly fold: boolean; readonly named: boolean };

/** A directory a call acts beneath, as one of its {@link pathKeys}. */
type WalkedKey = { readonly key: string; readonly fold: boolean; readonly opensHidden: boolean };

/** A root, and its {@link pathKeys} for each way a name may compare. */
type ComparedRoot = {
  readonly root: string;
  readonly exact: ReadonlyArray<string>;
  readonly folded: ReadonlyArray<string>;
};

/**
 * The first of `roots`, by its place among them, that one of `keys` is or lies under. Each key
 * is looked up with its parents, and only with those no longer than the longest root: a long
 * path has as many parents as names. Where the roots are state directories, a key does not lie
 * under one whose worktree it is in.
 */
function firstNamed(
  keys: ReadonlyArray<NamedKey>,
  roots: ReadonlyArray<ComparedRoot>,
  stateDirectories: boolean,
): number | undefined {
  const exact = new Map<string, number>();
  const folding = new Map<string, number>();
  let longest = 0;
  for (const [at, root] of roots.entries()) {
    for (const [keys, among] of [
      [root.exact, exact],
      [root.folded, folding],
    ] as const) {
      for (const key of keys) {
        if (!among.has(key)) among.set(key, at);
        longest = Math.max(longest, key.length);
      }
    }
  }
  let first: number | undefined;
  for (const { key, fold } of keys) {
    const among = fold ? folding : exact;
    const look = (path: string): void => {
      const at = among.get(path);
      if (at === undefined || (first !== undefined && at >= first)) return;
      if (stateDirectories && inWorktreeOf(key.slice(path.length + 1).split("/"))) return;
      first = at;
    };
    if (key.length <= longest) look(key);
    if (key.startsWith("/")) look("/");
    for (
      let end = key.indexOf("/", 1);
      end > 0 && end <= longest;
      end = key.indexOf("/", end + 1)
    ) {
      look(key.slice(0, end));
    }
  }
  return first;
}

/**
 * Which of `walked` holds a root beneath it, the first where several do: a root's parents are
 * looked up among the walks, an absolute root's among the absolute ones, by each of its keys.
 */
function walksOf(
  walked: ReadonlyArray<WalkedKey>,
): (exact: ReadonlyArray<string>, folded: ReadonlyArray<string>) => string | undefined {
  /** Each walked directory's first place among them, and its first that opens hidden names. */
  type Places = { readonly any: number; opening: number | undefined };
  const exact = new Map<string, Places>();
  const folding = new Map<string, Places>();
  for (const [at, { key, fold, opensHidden }] of walked.entries()) {
    const among = fold ? folding : exact;
    const known = among.get(key);
    if (known === undefined) among.set(key, { any: at, opening: opensHidden ? at : undefined });
    else if (opensHidden) known.opening ??= at;
  }
  return (exactKeys, foldedKeys) => {
    let first: number | undefined;
    for (const [root, among] of [
      ...exactKeys.map((key) => [key, exact] as const),
      ...foldedKeys.map((key) => [key, folding] as const),
    ]) {
      if (among.size === 0) continue;
      // From the root up: a hidden name below one parent is below each parent above it too.
      let hidden = false;
      for (let end = root.length; end > 0; ) {
        const slash = root.lastIndexOf("/", end - 1);
        if (slash < 0) break;
        if (root[slash + 1] === ".") hidden = true;
        const parent = slash === 0 ? "/" : root.slice(0, slash);
        const known = parent === root ? undefined : among.get(parent);
        // A walk that skips hidden names never opens a root behind one.
        const at = hidden ? known?.opening : known?.any;
        if (at !== undefined && (first === undefined || at < first)) first = at;
        end = slash;
      }
    }
    return first === undefined ? undefined : walked[first]?.key;
  };
}

/**
 * The denial of a call that writes in a state directory its conversation keeps out of
 * (`EvaluateOptions.notesKeptOut`), in every mode: what a copy of the directory holds does not
 * depend on the mode the call ran in.
 */
function notesKeptOutDenial(
  call: ToolCallContext,
  opts: EvaluateOptions,
  text: TextReading,
): DecisionDetails | undefined {
  const hit = notesHit(call, opts, text);
  if (hit === undefined) return undefined;
  if (hit.anywhere !== undefined || hit.unread === true) {
    const does =
      "writes into the harness's own folder (.crewhaus), which a conversation that used private notes does not do";
    return refusal(hit, call.toolName, true, does);
  }
  return { decision: "deny", reason: notesKeptOutRefusal(call.toolName) };
}

/**
 * Decide allow/deny/ask for one tool call. Pure.
 */
export function evaluate(
  call: ToolCallContext,
  mode: PermissionMode,
  rules: RuleSet,
  opts: EvaluateOptions = {},
): Decision {
  return evaluateWithReason(call, mode, rules, opts).decision;
}

/**
 * Section 18 — full structured form. Returns `decision` plus an optional
 * `reason` (always populated on a `requiresSandbox` denial). Pure.
 */
export function evaluateWithReason(
  call: ToolCallContext,
  mode: PermissionMode,
  rules: RuleSet,
  opts: EvaluateOptions = {},
): DecisionDetails {
  if (mode === "bypass") {
    return notesKeptOutDenial(call, opts, textReading(call.input, opts)) ?? { decision: "allow" };
  }
  // 0.8.0 — the runtime-state floor (`EvaluateOptions.protectedRoots`): no
  // rule, in any source, lets the agent's own tools write the record the
  // gates read as evidence, or the files that decide what the agent may do
  // next. The reason says what the floor saw — a path inside a root, or a
  // directory the call acts beneath that holds one — and that the tool is
  // not read-only; it does not guess whether the call reads or writes there.
  // What a tool that declares no paths carries, read once for the checks below.
  const text = textReading(call.input, opts);
  const floorHit = protectedRootHit(call, opts, text);
  if (floorHit?.root === GIT_DIRECTORY) {
    return {
      decision: "deny",
      reason: `\`${call.toolName}\` is not read-only and names a path inside a repository's git directory, which belongs to git and to the person running it — no rule can allow that`,
    };
  }
  if (floorHit !== undefined) {
    const RECORD =
      "the runtime keeps its own record of the run (session logs, spilled tool results, proof bundles) or the files that control it (the harness's run files, settings, gate records, environment files, compiled bundle and dependencies, Hangar's directory)";
    return refusal(
      floorHit,
      call.toolName,
      true,
      floorHit.above !== undefined
        ? `acts on everything beneath \`${floorHit.above}\`, where ${RECORD}`
        : `names a path where ${RECORD}`,
    );
  }
  // A store's own files (`EvaluateOptions.protectedFiles`): only its own tools
  // write them, so a path one names is refused whatever a rule says.
  const fileHit = protectedFileHit(call, opts, text);
  if (fileHit !== undefined) {
    const KEPT =
      "a file a store keeps for itself (the continuity store's focus, goals, plans and handoff), which only that store's own tools write";
    return refusal(
      fileHit,
      call.toolName,
      true,
      fileHit.above !== undefined
        ? `acts on everything beneath \`${fileHit.above}\`, which holds ${KEPT}`
        : `names ${KEPT}`,
    );
  }
  const notes = notesKeptOutDenial(call, opts, text);
  if (notes !== undefined) return notes;
  // A run that answers people other than its operator keeps these files from
  // its tools (`EvaluateOptions.credentialRoots`), read-only calls included.
  const credential = credentialHit(call, opts, text);
  if (credential !== undefined) {
    const does = "names a credential file this run keeps from its tools";
    return refusal(credential, call.toolName, false, does);
  }
  if (mode === "plan") {
    // permission-integration#6 — plan mode used to consult no rule at all,
    // so an operator's explicit deny on a read-only egress tool (HttpPaginate,
    // SseRead, …) did nothing there. Deny and ask rules are read first, and
    // both deny (plan mode has no one to ask). Allow rules are still ignored:
    // plan mode can never be widened, only narrowed.
    const guard = firstMatchingRule(call, rules, (type) => type !== "alwaysAllow");
    if (guard !== undefined) {
      return {
        decision: "deny",
        reason:
          guard.type === "alwaysDeny"
            ? `plan mode: the rule alwaysDeny ${guard.pattern} (${guard.source}) denies \`${call.toolName}\``
            : `plan mode: the rule alwaysAsk ${guard.pattern} (${guard.source}) needs a person to approve \`${call.toolName}\`, and plan mode cannot ask, so it is denied`,
      };
    }
    if (!call.readOnly) return { decision: "deny" };
    // The sandbox floor holds here too. A read-only tool that runs in a
    // sandbox is refused in auto mode when there is none, so plan mode —
    // which must never be wider than auto — refuses it as well.
    if (call.requiresSandbox === true && opts.sandboxAvailable !== true) {
      return { decision: "deny", reason: noSandboxReason(call.toolName) };
    }
    return { decision: "allow" };
  }

  // Section 18 production safety floor: a tool that declared
  // `requiresSandbox` cannot be allowed unless (a) a rule explicitly
  // matched AND (b) a non-noop sandbox is available. We compute the
  // base decision first so ruleHit is already known.
  const hit = firstMatchingRule(call, rules, () => true);
  let baseDecision: Decision | undefined =
    hit !== undefined ? ruleTypeToDecision(hit.type) : undefined;

  if (baseDecision === undefined) {
    // No rule matched: mode-specific fallback.
    if (mode === "auto") {
      if (call.readOnly) baseDecision = "allow";
      else if (call.destructive) baseDecision = "ask";
      else baseDecision = "allow";
    } else {
      // mode === "default"
      baseDecision = "ask";
    }
  }

  if (call.requiresSandbox === true) {
    if (opts.sandboxAvailable !== true) {
      return { decision: "deny", reason: noSandboxReason(call.toolName) };
    }
    if (baseDecision !== "allow") {
      return {
        decision: "deny",
        reason: `tool "${call.toolName}" requires an explicit alwaysAllow rule (sandbox-floor — default mode does not auto-grant requiresSandbox tools)`,
      };
    }
  }
  return { decision: baseDecision };
}

/**
 * Pillar 3 intent gate — verdict from a justification judge.
 */
export type JustificationVerdict = {
  /** True if the justification is consistent with the session's stated goal. */
  readonly allow: boolean;
  /** Short human-readable rationale. Always present; lands in audit-log. */
  readonly reason: string;
  /** Confidence in [0, 1] when the judge supplies it; undefined for binary judges. */
  readonly confidence?: number;
  /** Judge model identifier — `"rule-based"` for the default, otherwise the
   *  LLM model name supplied by the runtime. */
  readonly judgeModel: string;
};

/**
 * Pillar 3 intent gate — interface a judge function implements. Sync OR
 * async; runtime-core awaits the return. Implementations:
 *   - `ruleBasedJustificationJudge` (default; deterministic for tests)
 *   - LLM-backed judge supplied by runtime-core when the spec opts in
 *
 * The session-goal string is the agent's declared task (typically the user
 * message that started the run, or a planner-emitted summary). The judge
 * compares the justification to the goal; deciding factors are
 * implementation-specific.
 */
export type JustificationJudge = (input: {
  readonly toolName: string;
  readonly justification: string;
  readonly sessionGoal: string;
  readonly input: unknown;
}) => Promise<JustificationVerdict> | JustificationVerdict;

/**
 * Default rule-based judge. Deterministic, no LLM call, suitable for tests
 * and for low-stakes deployments where rough intent checking is enough.
 *
 * Heuristics (intentionally simple — production should override with an
 * LLM-backed judge):
 *   - Justification length < 16 chars → deny ("too brief to be meaningful")
 *   - Goal not provided → allow with low confidence (no signal to check
 *     against; the audit trail still captures the justification verbatim)
 *   - Otherwise: token overlap. The justification's lowercase token set
 *     must share ≥ 1 non-stopword token with the session goal's set.
 *     Tightens too easily under polysemy; an LLM judge replaces this
 *     entirely when wired.
 */
const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "to",
  "of",
  "in",
  "for",
  "on",
  "at",
  "by",
  "with",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "i",
  "you",
  "we",
  "they",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "my",
  "your",
  "our",
  "their",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "would",
  "should",
  "could",
  "may",
  "might",
  "can",
  "will",
  "shall",
  "must",
]);

function tokenize(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 2 && !STOPWORDS.has(t)),
  );
}

export const ruleBasedJustificationJudge: JustificationJudge = (input) => {
  if (input.justification.length < 16) {
    return {
      allow: false,
      reason: `justification too brief (${input.justification.length} chars); supply at least 16 characters of explanation`,
      confidence: 1.0,
      judgeModel: "rule-based",
    };
  }
  if (input.sessionGoal.length === 0) {
    return {
      allow: true,
      reason: "no session goal supplied to compare against; justification captured verbatim",
      confidence: 0.0,
      judgeModel: "rule-based",
    };
  }
  const justTokens = tokenize(input.justification);
  const goalTokens = tokenize(input.sessionGoal);
  let overlap = 0;
  for (const t of justTokens) if (goalTokens.has(t)) overlap += 1;
  if (overlap === 0) {
    return {
      allow: false,
      reason: `justification shares no salient tokens with session goal (justification: ${justTokens.size} tokens, goal: ${goalTokens.size} tokens, overlap: 0)`,
      confidence: 0.7,
      judgeModel: "rule-based",
    };
  }
  return {
    allow: true,
    reason: `${overlap} token(s) overlap between justification and session goal`,
    confidence: Math.min(1, overlap / 3),
    judgeModel: "rule-based",
  };
};

/**
 * Model id reported by `ruleBasedJustificationJudge`. The verdict that the
 * default judge emits is tagged with this so the evaluation site can tell a
 * rule-based verdict apart from an LLM-backed one after the fact.
 */
export const RULE_BASED_JUDGE_MODEL = "rule-based";

/**
 * One-time guard so the rule-based-judge weakness warning fires at most once
 * per process. Module-level (mirrors `adapter-anthropic`'s
 * `warnedAboutCliFallback`) so repeated tool calls in a long run don't spam.
 */
let warnedAboutRuleBasedJudge = false;

/**
 * Test-only: reset the one-time warning guard. The warning latches for the
 * lifetime of the process, which is correct in production but makes
 * order-independent assertions in the test suite impossible. Not part of the
 * supported runtime surface — callers other than tests should never need it.
 */
export function __resetRuleBasedJudgeWarningForTests(): void {
  warnedAboutRuleBasedJudge = false;
}

/**
 * CWE-807 (#161) — the rule-based judge scores a justification by token
 * overlap against the spec instructions. That text is attacker-influenceable:
 * the SAME (possibly prompt-injected) model that picked the tool also writes
 * the justification, so it can trivially echo a salient goal token and pass.
 * In the default crewhaus run config this judge therefore provides no real
 * protection. We can't safely re-wire the default judge from here (that's a
 * cross-package decision), so instead we make the weakness LOUD: a prominent
 * one-time runtime warning at the evaluation site whenever a rule-based
 * verdict gates a real (non-test) run. An LLM-backed judge reports a different
 * `judgeModel` and does not trip this.
 */
function warnRuleBasedJudgeOnce(toolName: string): void {
  if (warnedAboutRuleBasedJudge) return;
  // `bun test` exercises the rule-based judge constantly; only surface the
  // warning for real runs so test output stays clean.
  if (underTestRunner()) return;
  warnedAboutRuleBasedJudge = true;
  console.warn(
    `[permission-engine] SECURITY: the rule-based justification judge is gating a justification-required tool (first seen: \`${toolName}\`). It only checks token overlap between the justification and the spec instructions, so the SAME (potentially prompt-injected) model that chose the tool can also write a passing justification — this offers NO protection against an injected justification. Production MUST set \`security.justification.judge: claude\` in the spec (or pass an LLM-backed \`justificationJudge\` to the runtime). This warning fires once per process.`,
  );
}

/** A file `bun test` runs: `*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*`. */
const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * Whether this process is the test runner: `bun test` sets `NODE_ENV=test`
 * AND its entry is a test file.
 *
 * `NODE_ENV=test` alone used to be enough. It is an ambient variable — a
 * staging host or a CI job may export it — and a compiled bundle is a
 * distributed artifact that runs wherever it is copied, so a bundle started
 * under it accepted the rule-based judge's gameable `allow` on every
 * justification-gated call (0.7.1 review). A bundle's entry is its
 * `agent.ts`, and `crewhaus run`'s is the CLI, so neither is ever the test
 * runner whatever NODE_ENV says; an operator who wants the rule-based judge
 * sets CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION=1.
 */
function underTestRunner(): boolean {
  if (process.env.NODE_ENV !== "test") return false;
  const bun = (globalThis as { readonly Bun?: { readonly main?: unknown } }).Bun;
  const entry = typeof bun?.main === "string" ? bun.main : process.argv?.[1];
  return typeof entry === "string" && TEST_FILE.test(entry);
}

/**
 * Evaluate a justification under the supplied judge. Convenience wrapper
 * so runtime-core does not have to handle the sync-or-async ambiguity.
 *
 * Side effect (#161): when the resolved verdict came from the rule-based judge
 * and this is a real (non-test) run, emit a prominent one-time warning that the
 * rule-based judge is no defence against a justification written by the same
 * model. See `warnRuleBasedJudgeOnce`.
 */
/**
 * Whether a rule-based `allow` verdict should be overridden to deny. The
 * rule-based judge scores a justification by token overlap with the goal, but
 * the SAME (prompt-injectable) model that picked the tool also writes the
 * justification, so an `allow` from it is no real authorization. We therefore
 * fail CLOSED in production: a justification-required tool is denied unless an
 * LLM-backed judge is configured (it reports a different judgeModel and is
 * never overridden). Two escape hatches keep this from being a hard break:
 *   - the test runner (see {@link underTestRunner}) keeps the judge
 *     deterministic for the test suite;
 *   - `CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION=1` lets an operator explicitly
 *     accept the rule-based judge's weakness in production.
 */
function ruleBasedShouldFailClosed(): boolean {
  if (underTestRunner()) return false;
  if (process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"] === "1") return false;
  return true;
}

export async function evaluateJustification(
  input: {
    readonly toolName: string;
    readonly justification: string;
    readonly sessionGoal: string;
    readonly input: unknown;
  },
  judge: JustificationJudge = ruleBasedJustificationJudge,
): Promise<JustificationVerdict> {
  const verdict = await Promise.resolve(judge(input));
  if (verdict.judgeModel === RULE_BASED_JUDGE_MODEL) {
    warnRuleBasedJudgeOnce(input.toolName);
    if (verdict.allow && ruleBasedShouldFailClosed()) {
      return {
        allow: false,
        reason:
          "justification denied (fail-closed): the default rule-based judge is gameable by the same model that wrote the justification, so its `allow` is not trustworthy. Configure security.justification.judge: claude (an LLM-backed judge), or set CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION=1 to explicitly accept the rule-based judge.",
        judgeModel: RULE_BASED_JUDGE_MODEL,
      };
    }
  }
  return verdict;
}

// ---------------------------------------------------------------------------
// Config parsing — security-critical. Bypass is excluded from the parser.
// ---------------------------------------------------------------------------

const ruleSchema = z
  .object({
    type: z.enum(["alwaysAllow", "alwaysDeny", "alwaysAsk"]),
    pattern: z.string().min(1),
  })
  .strict();

const configSchema = z
  .object({
    mode: z.enum(["default", "plan", "auto"]).optional(), // bypass intentionally absent
    rules: z.array(ruleSchema).optional(),
  })
  .strict();

export type ParsedPermissionsConfig = {
  readonly mode?: Exclude<PermissionMode, "bypass">;
  readonly rules: ReadonlyArray<{ readonly type: RuleType; readonly pattern: string }>;
};

/**
 * Parse a permissions config from a YAML or JSON config file.
 *
 * SECURITY: an explicit string check on `mode === "bypass"` runs *before* Zod
 * so the error message is friendly regardless of the bytestream's structure.
 * Defense in depth: even if that check were missing, the Zod schema doesn't
 * include "bypass" in its enum and would reject it on its own.
 */
export function parsePermissionsConfig(
  raw: unknown,
  source: "yaml" | "settings",
): ParsedPermissionsConfig {
  if (raw === null || raw === undefined) return { rules: [] };

  if (typeof raw === "object" && "mode" in raw) {
    const mode = (raw as { mode?: unknown }).mode;
    if (mode === "bypass") {
      throw new PermissionConfigError(
        `bypass mode cannot be set from ${source}: only the --permission-mode bypass CLI flag is permitted`,
      );
    }
  }

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PermissionConfigError(
      `permissions config (${source}) failed validation:\n${parsed.error.issues
        .map((i) => `  ${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("\n")}`,
      parsed.error,
    );
  }

  return {
    mode: parsed.data.mode,
    rules: parsed.data.rules ?? [],
  };
}

/**
 * Convenience: tag parsed rules with a source for use in a RuleSet. The CLI
 * uses this after `parsePermissionsConfig`.
 */
export function tagRules(
  rules: ReadonlyArray<{ type: RuleType; pattern: string }>,
  source: RuleSource,
): ReadonlyArray<PermissionRule> {
  return rules.map((r) => ({ type: r.type, pattern: r.pattern, source }));
}

// ---------------------------------------------------------------------------
// #383 — the `settings`-source file. `<harnessDir>/.crewhaus/settings.json`'s
// `permissions` sub-object is the operator-owned rule layer that outranks the
// spec's `yaml` rules without touching the spec: the CLI has always read it
// for `crewhaus run`/`serve`, runtime-core now loads it for every surface
// (so compiled daemons honor it too), and the approval surfaces persist
// standing allows into it (`crewhaus approvals grant --always`, the Slack
// "Always allow" button).
// ---------------------------------------------------------------------------

/** The settings file's path relative to a harness root. */
export const SETTINGS_RELATIVE_PATH = join(".crewhaus", "settings.json");

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Absolute settings path for a harness root. */
export function settingsFilePath(dir: string): string {
  return join(dir, SETTINGS_RELATIVE_PATH);
}

/**
 * Parse the top-level JSON of a settings file, keeping the whole root so
 * unrelated keys (`hooks`, …) survive a write-back. Throws
 * {@link PermissionConfigError} on malformed JSON or a non-object root —
 * fail closed: a file that cannot be read must not silently drop an
 * operator's `alwaysDeny`, and a write-back must never clobber a file it
 * could not understand.
 */
function readSettingsRoot(path: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readRegularText(path, RECORD_MAX_BYTES);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PermissionConfigError(`cannot read settings file ${path}`, err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new PermissionConfigError(`settings file ${path} is not valid JSON`, err);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PermissionConfigError(`settings file ${path} must hold a JSON object at the root`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Load the `settings`-source permission rules from
 * `<dir>/.crewhaus/settings.json`. Missing file → `[]`. Only the
 * `permissions` sub-object is consulted (so `hooks` and other settings keys
 * never trip the strict validator); its shape is the same
 * `{ mode?, rules? }` the spec's `permissions:` block uses, and
 * `mode: bypass` is rejected here exactly as it is for yaml. Malformed JSON
 * or an invalid permissions config THROWS {@link PermissionConfigError} —
 * fail closed, matching the CLI's behavior when it reads the same file.
 *
 * STANDING RULES. An `alwaysAllow` whose pattern the harness's standing-rule
 * record (`.crewhaus/run/control/standing-rules.jsonl`, control-records)
 * names is kept by that record:
 *
 *  - when no row for the pattern is `active` and before its end, the entry
 *    is not loaded;
 *  - otherwise it is loaded with `live`, which asks the record again (at
 *    most once a second per harness, by `opts.now`), so a rule revoked or
 *    past its end stops matching within a second, in a run already going;
 *  - an entry the record does not name, from a record read in full, loads as
 *    written, with no `live`: the rule is exactly `{ type, pattern, source }`.
 *
 * What the load reads from the record decides which `alwaysAllow` entries
 * load at all:
 *
 *  - no record (`absent`): every entry loads as written, so a harness with no
 *    standing rules keeps its own allows;
 *  - a record that cannot be read (`unreadable`): no `alwaysAllow` loads,
 *    except under a `.crewhaus` that is an operator's link out of the harness
 *    (state kept elsewhere), where no record can be kept and every entry loads
 *    as written;
 *  - a record with lines or rows it cannot use (`present` with anomalies: a
 *    sealed torn or garbage line, a row of another shape, a move its machine
 *    does not allow): an entry no readable row names does not load, since the
 *    lost lines may be an ended rule's, and one a row names follows its rows,
 *    with `live`, as above.
 *
 * Every `alwaysDeny` and `alwaysAsk` loads in every case. A loaded rule keeps
 * the last answer its record gave while a later read is not `present`.
 */
export function loadSettingsRules(
  dir: string,
  opts: { readonly now?: () => number } = {},
): ReadonlyArray<PermissionRule> {
  const root = readSettingsRoot(settingsFilePath(dir));
  if (root === undefined) return [];
  const parsed = parsePermissionsConfig(root["permissions"], "settings");
  const tagged = tagRules(parsed.rules, "settings");
  if (!tagged.some((rule) => rule.type === "alwaysAllow")) return tagged;
  const now = opts.now ?? (() => Date.now());
  const reader = createStandingRuleReader({ now });
  const first = reader(dir);
  if (first.state === "absent") return tagged;
  if (first.state === "unreadable") {
    if (stateKeptOutside(dir)) return tagged;
    return tagged.filter((rule) => rule.type !== "alwaysAllow");
  }
  const damaged = first.anomalies.length > 0;
  const out: PermissionRule[] = [];
  for (const rule of tagged) {
    if (rule.type !== "alwaysAllow") {
      out.push(rule);
      continue;
    }
    if (!first.rows.some((row) => row.pattern === rule.pattern)) {
      if (!damaged) out.push(rule);
      continue;
    }
    if (!livePattern(first, rule.pattern, now())) continue;
    let last = true;
    const live = (): boolean => {
      const read = reader(dir);
      if (read.state === "present") last = livePattern(read, rule.pattern, now());
      return last;
    };
    out.push({ ...rule, live });
  }
  return out;
}

/**
 * Whether the harness's `.crewhaus` is a link that leads out of the harness: the layout
 * an operator uses to keep its state elsewhere, where no standing-rule record can be kept.
 */
function stateKeptOutside(dir: string): boolean {
  if (!isSymlink(join(dir, ".crewhaus"))) return false;
  try {
    const rel = relative(realpathSync(dir), realpathSync(join(dir, ".crewhaus")));
    return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Whether any row for `pattern` is active and before its end. */
function livePattern(
  read: Extract<LedgerRead<StandingRuleRow>, { state: "present" }>,
  pattern: string,
  nowMs: number,
): boolean {
  return read.rows.some((row) => row.pattern === pattern && ruleIsLive(row, nowMs));
}

/**
 * Write a whole settings root to `<dir>/.crewhaus/settings.json`, the one way
 * this package writes it, through a random O_EXCL|O_NOFOLLOW temp beside the
 * file, so the write never opens a link planted under a fixed temp name. A
 * settings.json that links elsewhere in the
 * workspace is written where it leads; one that leads out of it is refused.
 *
 * `.crewhaus` itself may be a link an operator made to keep a harness's
 * state elsewhere; rules are read through it, so they are written through it
 * too: it is then the root, as it is for the session and routing stores.
 *
 * Throws {@link PermissionConfigError} when the write is refused.
 */
export function writeSettingsFile(dir: string, root: Readonly<Record<string, unknown>>): string {
  const path = settingsFilePath(dir);
  mkdirSync(dir, { recursive: true });
  const crewhausDir = join(dir, ".crewhaus");
  const linkedStateDir = isSymlink(crewhausDir);
  const written = writeFileSafe(
    linkedStateDir ? crewhausDir : dir,
    linkedStateDir ? "settings.json" : SETTINGS_RELATIVE_PATH,
    `${JSON.stringify(root, null, 2)}\n`,
    {
      overwrite: true,
      createParents: true,
      leafSymlink: "follow-contained",
    },
  );
  if (!written.ok) {
    throw new PermissionConfigError(`cannot write settings file ${path}: ${written.reason}`);
  }
  return path;
}

/**
 * Why {@link writeSettingsFile} could not replace the settings file now, or `undefined`: its folder
 * takes no new file. Nothing is written. The file is named by its place in the harness.
 *
 * First consumer: control-service, before an owner's yes to a standing rule is recorded.
 */
export function settingsWriteRefusal(dir: string): string | undefined {
  const state = join(dir, ".crewhaus");
  let [root, folder] = isSymlink(state) ? [state, ""] : [dir, ".crewhaus"];
  try {
    // A link inside the root is written where it leads.
    if (isSymlink(settingsFilePath(dir))) {
      root = realpathSync(root);
      folder = relative(root, dirname(realpathSync(settingsFilePath(dir))));
    }
  } catch {
    // A link that leads nowhere is refused by the write itself.
  }
  const refused = appendRefusal(root, join(folder, "settings.json.new"));
  return refused === undefined
    ? undefined
    : `${SETTINGS_RELATIVE_PATH} can't be replaced (${refused.code})`;
}

/** The settings root with `permissions.rules` replaced, every other key kept. */
function withRules(
  root: Readonly<Record<string, unknown>>,
  rules: ReadonlyArray<{ readonly type: RuleType; readonly pattern: string }>,
): Record<string, unknown> {
  const permissionsRoot =
    typeof root["permissions"] === "object" && root["permissions"] !== null
      ? (root["permissions"] as Record<string, unknown>)
      : {};
  return {
    ...root,
    permissions: {
      ...permissionsRoot,
      rules: rules.map((r) => ({ type: r.type, pattern: r.pattern })),
    },
  };
}

/**
 * Append one permission rule to `<dir>/.crewhaus/settings.json`'s
 * `permissions.rules`, creating the file (and `.crewhaus/`) when absent and
 * preserving every unrelated key on write-back. Deduped on
 * `(type, pattern)` — re-appending an existing rule is a no-op. The write is
 * atomic (tmp + rename) so a concurrently-booting run never reads a torn
 * file ({@link writeSettingsFile}). This is the persistence half of a
 * standing allow: the decision service calls it with the narrow pattern of
 * the approved call when an owner grants with `--always`.
 *
 * Throws {@link PermissionConfigError} when the existing file is malformed —
 * never overwrite a file we could not parse.
 */
export function appendSettingsRule(
  dir: string,
  rule: { readonly type: RuleType; readonly pattern: string },
): { readonly added: boolean; readonly path: string } {
  const path = settingsFilePath(dir);
  const root = readSettingsRoot(path) ?? {};
  // Validate what is already there before writing next to it.
  const existing = parsePermissionsConfig(root["permissions"], "settings");
  if (existing.rules.some((r) => r.type === rule.type && r.pattern === rule.pattern)) {
    return { added: false, path };
  }
  writeSettingsFile(dir, withRules(root, [...existing.rules, rule]));
  return { added: true, path };
}

/**
 * Remove one permission rule, exactly `(type, pattern)`, from
 * `<dir>/.crewhaus/settings.json`, keeping every other rule in its order and
 * every unrelated key. A file or a rule that is not there removes nothing and
 * writes nothing. The write is the one {@link appendSettingsRule} makes, with
 * the same link handling.
 *
 * Throws {@link PermissionConfigError} when the existing file is malformed —
 * never rewrite a file we could not parse.
 */
export function removeSettingsRule(
  dir: string,
  rule: { readonly type: RuleType; readonly pattern: string },
): { readonly removed: boolean; readonly path: string } {
  return removeSettingsRules(dir, { type: rule.type, patterns: new Set([rule.pattern]) });
}

/** {@link removeSettingsRule} for every pattern of a set, in one write. */
export function removeSettingsRules(
  dir: string,
  rules: { readonly type: RuleType; readonly patterns: ReadonlySet<string> },
): { readonly removed: boolean; readonly path: string } {
  const path = settingsFilePath(dir);
  const root = readSettingsRoot(path);
  if (root === undefined) return { removed: false, path };
  const existing = parsePermissionsConfig(root["permissions"], "settings");
  const kept = existing.rules.filter(
    (r) => !(r.type === rules.type && rules.patterns.has(r.pattern)),
  );
  if (kept.length === existing.rules.length) return { removed: false, path };
  writeSettingsFile(dir, withRules(root, kept));
  return { removed: true, path };
}

// ---------------------------------------------------------------------------
// The narrow pattern of one call
// ---------------------------------------------------------------------------

/**
 * Why one call cannot be written as a narrow rule (`Tool(value)`):
 *
 * - `undeclared` — the tool does not say which argument decides where it
 *   acts, and the matcher's name table does not know it;
 * - `no-scoping-argument` — it says no argument does (`operativeArgs: []`);
 * - `not-parsed` — the input does not parse with the tool's schema;
 * - `no-value` — the call carried none of the tool's operative arguments, or
 *   left out the API it acts on;
 * - `several-places` — the call acted on more than one place, which one rule
 *   value cannot cover;
 * - `not-representable` — the value cannot be written as a rule value (a path
 *   outside the workspace, a parenthesis, a control, bidirectional-text or
 *   other invisible character), or the rule written for it would not match
 *   the call it came from;
 * - `every-value` — the call acted on every value at once (a listing by
 *   prefix or pattern), which only a wildcard rule covers.
 *
 * The first two that need the tool itself (`no-scoping-argument`,
 * `not-parsed`) are each caller's to answer before it asks.
 */
export type NarrowRefusal =
  | "undeclared"
  | "no-scoping-argument"
  | "not-parsed"
  | "no-value"
  | "several-places"
  | "not-representable"
  | "every-value";

export type NarrowPattern =
  | {
      readonly pattern: string;
      /** The one value the pattern names, unescaped. */
      readonly value: string;
      readonly valueKind?: OperativeValueKind;
    }
  | { readonly refused: NarrowRefusal };

/**
 * The narrowest allow that grants exactly the call it came from:
 * `Tool(<the call's one operative value, glob-escaped>)`, or why there is none.
 *
 * `values` are the call's operative values, as the runtime reads them for its
 * permission check (the tool's declared `operativeArgs`, canonicalised).
 * `undefined` means the tool declares none: the matcher's name table is used,
 * reading `input` as recorded. A value only a deny or ask reads
 * (`restrictOnly`) is left out; exactly one value must remain. The pattern is
 * checked against the call it came from, the way the engine reads that call:
 * one that would not grant it is refused (`not-representable`), never
 * proposed.
 */
export function narrowPatternFor(
  toolName: string,
  input: unknown,
  values: ReadonlyArray<OperativeValue> | undefined,
): NarrowPattern {
  if (values === undefined) {
    const fields = OPERATIVE_ARG_FIELDS[toolName];
    if (fields === undefined) return { refused: "undeclared" };
    if (input === null || typeof input !== "object") return { refused: "no-value" };
    const record = input as Record<string, unknown>;
    for (const field of fields) {
      const value = record[field];
      if (typeof value === "string" && value.length > 0) {
        return grantsItsCall(toolName, value, undefined, (pattern) =>
          matchesPattern(pattern, toolName, input),
        );
      }
    }
    return { refused: "no-value" };
  }
  // A relocating field's default is read by a deny or ask only; an allow is
  // about the record the call named.
  const allowOnly = values.filter((v) => v.restrictOnly !== true);
  if (allowOnly.length === 0) return { refused: "no-value" };
  if (allowOnly.length > 1) return { refused: "several-places" };
  const only = allowOnly[0] as OperativeValue;
  const value = only.canonical[0];
  if (only.outsideWorkspace === true || value === undefined) {
    return { refused: "not-representable" };
  }
  // `KvList {namespace: "scratch", prefix: "a"}` lists every key starting
  // with `a`: its canonical `scratch/a*` is not a literal, and the escaped
  // rule `KvList(scratch/a\*)` would never fire for the call it came from.
  // A Glob pattern likewise stands for every path it lists.
  if (only.standsForAny !== undefined || only.globPattern === true) {
    return { refused: "every-value" };
  }
  return grantsItsCall(toolName, value, only.kind, (pattern) =>
    matchesPattern(pattern, toolName, input, { operativeValues: allowOnly }),
  );
}

/**
 * A character a rule's pattern never holds: a C0 or C1 control (U+0000-U+001F,
 * U+007F-U+009F), a bidirectional embedding, override or isolate
 * (U+202A-U+202E, U+2066-U+2069), a bidirectional mark (U+200E, U+200F,
 * U+061C), any other invisible format character (Unicode category Cf: the
 * zero-width space, joiners, the word joiner, the soft hyphen and the byte
 * order mark among them), the line and paragraph separators (U+2028, U+2029)
 * or a tag character (U+E0000-U+E007F), and any other default-ignorable code
 * point (Unicode's Default_Ignorable_Code_Point: the combining grapheme joiner
 * U+034F, the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the variation
 * selectors U+180B-U+180F and U+E0100-U+E01EF, and the rest of U+E0000-U+E0FFF
 * among them). Each can make a pattern read differently from what it matches.
 * A no-break space and the variation selectors U+FE00-U+FE0F are not among
 * them: an emoji presentation selector is an ordinary part of a name. The
 * expression carries the `u` flag: a reader that builds another from its
 * `source` gives it the `u` flag too. Built from `DISPLAY_CONTROL_SOURCE` in
 * `@crewhaus/tool-categories`, as the spec's check on an agreement's values is,
 * so both refuse the same characters.
 */
export const DISPLAY_CONTROL_RE = new RegExp(DISPLAY_CONTROL_SOURCE, "u");

/** Whether `text` holds a character of {@link DISPLAY_CONTROL_RE}. */
export function holdsDisplayControl(text: string): boolean {
  return DISPLAY_CONTROL_RE.test(text);
}

/** Every character {@link DISPLAY_CONTROL_RE} names, matched throughout a string. */
const DISPLAY_CONTROLS = new RegExp(DISPLAY_CONTROL_RE.source, "gu");

/** One code point as `\uXXXX`, or `\u{XXXXX}` above U+FFFF, in lowercase hex. */
function escapeCodePoint(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  const hex = code.toString(16);
  return code > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
}

/**
 * `text` as a terminal can show it: each character of {@link DISPLAY_CONTROL_RE} that is
 * not in `keep` is written as `\uXXXX`, or as `\u{XXXXX}` above U+FFFF, in lowercase hex.
 * A second pass changes nothing.
 */
export function escapeDisplayControls(text: string, keep = ""): string {
  return text.replace(DISPLAY_CONTROLS, (char) =>
    keep.includes(char) ? char : escapeCodePoint(char),
  );
}

/**
 * The pattern for `value`, when the rule it writes grants the call it came
 * from. A parenthesis is refused: the pattern is split at its first `(`, and
 * a reader of a rule with nested parentheses cannot tell where the argument
 * ends. A control, bidirectional-text or other invisible character
 * ({@link DISPLAY_CONTROL_RE}) is refused: a person reads the pattern before
 * it allows anything, and it must read as it matches.
 */
function grantsItsCall(
  toolName: string,
  value: string,
  valueKind: OperativeValueKind | undefined,
  grants: (pattern: CompiledPattern) => boolean,
): NarrowPattern {
  if (value.includes("(") || value.includes(")") || holdsDisplayControl(value)) {
    return { refused: "not-representable" };
  }
  const pattern = `${toolName}(${escapeGlobLiteral(value)})`;
  try {
    if (!grants(compilePattern(pattern))) return { refused: "not-representable" };
  } catch {
    return { refused: "not-representable" };
  }
  return { pattern, value, ...(valueKind !== undefined ? { valueKind } : {}) };
}

export {
  ACTION_CLASSES,
  type ActionClass,
  CLASS_DEFAULT_DECIDER,
  type ClassFlags,
  type DecisionFallback,
  type DecisionLevel,
  type DecisionPolicyLiteral,
  actionClassOf,
  builtinClassOf,
  levelFor,
  resolveActionClass,
} from "./authority/classes";
export {
  HARNESS_MEMORY_FILES,
  HARNESS_SETUP_ASK,
  HARNESS_SETUP_PATHS,
  HARNESS_SETUP_TEXT,
  asksForItsText,
  runsCommand,
  shipsByCommand,
  touchesHarnessSetup,
} from "./authority/setup-paths";

/**
 * Whether one of `patterns`, read as `alwaysAllow` rules and nothing else, covers the
 * call: the same match the gate makes, an allow needing every operative value to match.
 * No mode, floor or other source is read, so it answers what those allows alone decide.
 *
 * First consumer: the park's stamp of whether the agreement's own allows cover a call.
 */
export function allowedByRules(call: ToolCallContext, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const rules: RuleSet = {
    ...emptyRuleSet,
    yaml: patterns.map((pattern) => ({ type: "alwaysAllow" as const, pattern, source: "yaml" })),
  };
  return firstMatchingRule(call, rules, (type) => type === "alwaysAllow") !== undefined;
}
