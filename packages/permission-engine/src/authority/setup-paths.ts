/**
 * The harness's own setup: the spec it compiles from, its `.crewhaus/` directory, its
 * skills, the project memory files the runtime loads, and what its evals measure with
 * (the eval criteria, graders, dataset and sentinel set). Under an agreement, a tool that
 * changes one of them asks the owner first, whatever class the agreement gives the tool:
 * the agreement writes `alwaysAsk <Tool>(<path>)` ahead of its allows for every writer
 * that runs on its own ({@link HARNESS_SETUP_PATHS}), and the park of such a call names
 * the owner as the one who decides ({@link touchesHarnessSetup}). The files a spec names
 * for itself (the files its stdio MCP servers start from, its `learning.exam` files, and
 * the spec's own file under a name other than `crewhaus.yaml`) are carried beside these,
 * in the decision policy's `setupFiles`, and read the same way.
 *
 * Small and data-free, so the runtime reads it in every bundle.
 */
import {
  type OperativeValue,
  compilePattern,
  escapeGlobLiteral,
  matchesPattern,
} from "@crewhaus/tool-permission-matcher";

/**
 * The project memory files the runtime loads at the working directory. Mirrors
 * `CANONICAL_MEMORY_FILES` in `@crewhaus/runtime-core`, which this package cannot import;
 * a runtime-core test holds the two equal.
 */
export const HARNESS_MEMORY_FILES: readonly string[] = Object.freeze([
  "AGENTS.md",
  "CLAUDE.md",
  "CODE-COMPANION.md",
  "AGENT.md",
  "LESSONS.md",
]);

/**
 * What a harness's evals measure with, at the fixed paths the eval commands read them from
 * at the workspace root: the eval criteria and graders (`eval/graders.yaml`, or
 * `graders.yaml`), the dataset, and the sentinel set with its baseline. A golden file is
 * named per case, at a path its dataset gives, rather than at a fixed path, so golden files
 * are outside this list.
 */
export const HARNESS_EVAL_INPUTS: readonly string[] = Object.freeze([
  "eval/graders.yaml",
  "graders.yaml",
  "eval/dataset.jsonl",
  "eval/sentinel.jsonl",
  "eval/sentinel-baseline/**",
]);

/**
 * The paths a writer that names a single path asks the owner before changing under an
 * agreement, as permission globs: the spec (`crewhaus.yaml`, `crewhaus.yml`, at the root or
 * in a directory below: a leading `**\/` also names the root), every `.crewhaus` directory
 * and what it holds, the skills directory, the memory files at the root, and the eval
 * inputs ({@link HARNESS_EVAL_INPUTS}). A path outside the workspace satisfies every ask,
 * so a spec kept outside it is covered at its own path.
 */
export const HARNESS_SETUP_PATHS: readonly string[] = Object.freeze([
  "**/crewhaus.yaml",
  "**/crewhaus.yml",
  "**/.crewhaus/**",
  "skills/**",
  ...HARNESS_MEMORY_FILES,
  ...HARNESS_EVAL_INPUTS,
]);

/**
 * The same setup at the workspace root alone, for a writer that acts on everything beneath
 * a directory it names (`beneath`): a deny or ask reads such a directory with anything after
 * it, so these name the setup a walk of the root, of `.crewhaus`, of `skills` or of `eval`
 * reaches, and a walk of any other directory (`build`, `src`) names none of it.
 */
export const HARNESS_SETUP_ROOT_PATHS: readonly string[] = Object.freeze([
  "crewhaus.yaml",
  "crewhaus.yml",
  ".crewhaus/**",
  "skills/**",
  ...HARNESS_MEMORY_FILES,
  ...HARNESS_EVAL_INPUTS,
]);

/**
 * The work items' checkouts under `.crewhaus/` (`.crewhaus/workspaces/<binding>/wt/<item>`):
 * each is a checkout of the repository the item is for, where the agent edits the item's
 * files, and none of it is the harness's own setup.
 */
export const WORK_ITEM_CHECKOUTS = ".crewhaus/workspaces/*/wt/**";

/**
 * What a run or an eval loads from `.crewhaus/` as part of the harness: its project skills,
 * slash commands and sub-agent definitions, the graders an eval runs as code, and the datasets
 * it measures with, as permission globs. Every agreement asks for them
 * ({@link HARNESS_SETUP_PATHS} covers `.crewhaus/` whole); the compiler reads the names here
 * to carry where each lands, and where each link kept inside it leads. The other directories
 * there hold what CrewHaus itself records.
 */
export const HARNESS_LOADED_DIRS: readonly string[] = Object.freeze([
  ".crewhaus/skills/**",
  ".crewhaus/commands/**",
  ".crewhaus/sub-agents/**",
  ".crewhaus/graders/**",
  ".crewhaus/datasets/**",
]);

/**
 * A carried entry that covers every path in the spec's directory. The compiler carries it
 * when the harness's own setup holds more links than it follows, or a name it cannot read, and
 * when a link makes a directory of the setup the spec's directory itself or one that holds it:
 * every tool that names the path it writes asks then, in a work item's checkout too, and a
 * command line asks where it names the setup or a file carried by name.
 */
export const WHOLE_DIRECTORY = "**";

/** What a protected-setup ask says it does, for a person reading the rules. */
export const HARNESS_SETUP_ASK = "The owner decides changes to the harness's own setup";

/** The places the setup covers, as a person reads them. */
export const HARNESS_SETUP_TEXT =
  "crewhaus.yaml, .crewhaus/, skills/, memory files, eval criteria, graders and datasets";

/** The tools whose command is a command line: only listed command prefixes run on their own. */
export const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "RunCommand"]);

/**
 * The harness's own setup as a command line names it: a command line asks the owner when
 * it names one of these anywhere in it (a redirection into the spec, a report written over
 * a memory file or the graders), and its park is the owner's.
 */
export const COMMAND_SETUP_PATTERNS: readonly string[] = Object.freeze(
  [
    "crewhaus.yaml",
    "crewhaus.yml",
    ".crewhaus",
    "skills/",
    ...HARNESS_MEMORY_FILES,
    "graders.yaml",
    "eval/dataset.jsonl",
    "eval/sentinel",
  ].map((name) => `**${escapeGlobLiteral(name)}**`),
);

/** The command-line pattern for a carried entry that names one file: a directory names none. */
function commandPatternOf(entry: string): string | undefined {
  return entry === WHOLE_DIRECTORY || entry.endsWith("/**") ? undefined : `**${entry}**`;
}

/**
 * The command-line patterns for the setup and for each file a spec names for itself
 * (`setupFiles`, as permission globs): {@link COMMAND_SETUP_PATTERNS}, then `**<file>**` for
 * each carried entry that names one file (a directory's `<dir>/**`, and
 * {@link WHOLE_DIRECTORY}, name none).
 */
export function commandSetupPatterns(carried: readonly string[] = []): string[] {
  const out = new Set(COMMAND_SETUP_PATTERNS);
  for (const entry of carried) {
    const pattern = commandPatternOf(entry);
    if (pattern !== undefined) out.add(pattern);
  }
  return [...out];
}

/** Whether `pattern` is one of {@link commandSetupPatterns}, without building them all. */
export function isCommandSetupPattern(pattern: string, carried: readonly string[] = []): boolean {
  if (COMMAND_SETUP_PATTERNS.includes(pattern)) return true;
  const entry = pattern.slice(2, -2);
  return commandPatternOf(entry) === pattern && carried.includes(entry);
}

/** Whether `value` alone meets one of `globs` as an ask on `toolName` reads it. */
function meets(
  globs: readonly string[],
  call: { readonly toolName: string; readonly input: unknown },
  value: OperativeValue,
  polarity: "restrict" | "allow",
): boolean {
  for (const glob of globs) {
    let compiled: ReturnType<typeof compilePattern>;
    try {
      compiled = compilePattern(`${call.toolName}(${glob})`);
    } catch {
      continue;
    }
    if (
      matchesPattern(compiled, call.toolName, call.input, { operativeValues: [value], polarity })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a call of a tool that is not read-only writes one of the harness's own setup
 * paths, read as the agreement's asks read it. Only what the call writes counts: the
 * values of the fields it writes (`writtenValues`, which the runtime reads without a store
 * the tool keeps through its own layout, `relocates`, or a field it only reads from),
 * else its path values without such a store or a value only a deny or ask reads (a
 * field's default, a source it reads from). A directory the call acts beneath is
 * read against {@link HARNESS_SETUP_ROOT_PATHS}; any other path, and a left-out field
 * that stands for every path in a directory, against {@link HARNESS_SETUP_PATHS}. Each
 * is read with the files the spec names for itself (`carried`, the decision policy's
 * `setupFiles`), and a path in a work item's checkout
 * ({@link WORK_ITEM_CHECKOUTS}) is not the setup, unless a carried entry names it. A call
 * with no such value names none.
 *
 * A call that runs a command line on this computer names the setup when one of its
 * command values meets {@link commandSetupPatterns} as an ask reads it, whether or not
 * listed commands run on this computer: a command tool ({@link COMMAND_TOOLS}), and any
 * other tool whose operative values carry a command (`ProcessStart`, `RunBuild`, ...).
 * A tool that runs its code only in a sandbox (`requiresSandbox`: `Shell`, `Python`,
 * `JavaScript`) is read by its paths alone.
 */
export function touchesHarnessSetup(
  call: {
    readonly toolName: string;
    readonly input: unknown;
    readonly readOnly: boolean;
    readonly requiresSandbox?: boolean;
    readonly operativeValues?: ReadonlyArray<OperativeValue>;
    readonly writtenValues?: ReadonlyArray<OperativeValue>;
  },
  carried: readonly string[] = [],
): boolean {
  if (call.readOnly) return false;
  const written = (call.writtenValues ?? call.operativeValues ?? []).filter(
    (v) => v.kind === "path" && v.relocates !== true && v.restrictOnly !== true,
  );
  for (const value of written) {
    const globs =
      value.beneath !== undefined && value.standsForAny === undefined
        ? HARNESS_SETUP_ROOT_PATHS
        : HARNESS_SETUP_PATHS;
    if (meets(carried, call, value, "restrict")) return true;
    if (!meets(globs, call, value, "restrict")) continue;
    if (meets([WORK_ITEM_CHECKOUTS], call, value, "allow")) continue;
    return true;
  }
  if (call.requiresSandbox === true) return false;
  if (COMMAND_TOOLS.has(call.toolName)) return commandNamesSetup(call, carried);
  if ((call.operativeValues ?? []).some((v) => v.kind === "command")) {
    return commandNamesSetup(call, carried);
  }
  return false;
}

/**
 * Whether a command line names the setup: each command value the call carries, read alone
 * as an ask reads it; a call that carries none is read on its input, as the asks read it.
 */
function commandNamesSetup(
  call: {
    readonly toolName: string;
    readonly input: unknown;
    readonly operativeValues?: ReadonlyArray<OperativeValue>;
  },
  carried: readonly string[],
): boolean {
  const patterns = commandSetupPatterns(carried);
  const commands = (call.operativeValues ?? []).filter((v) => v.kind === "command");
  if (commands.length > 0) {
    return commands.some((value) => meets(patterns, call, value, "restrict"));
  }
  for (const glob of patterns) {
    let compiled: ReturnType<typeof compilePattern>;
    try {
      compiled = compilePattern(`${call.toolName}(${glob})`);
    } catch {
      continue;
    }
    if (
      matchesPattern(compiled, call.toolName, call.input, {
        ...(call.operativeValues !== undefined ? { operativeValues: call.operativeValues } : {}),
        polarity: "restrict",
      })
    ) {
      return true;
    }
  }
  return false;
}
