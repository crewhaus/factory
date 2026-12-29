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
 * A command line is read here too, for the same two readers: whether it names that setup or
 * may name it, and whether it names one of the ship commands ({@link shipsByCommand}).
 *
 * Small, and free of the builtin manifest, so the runtime reads it in every bundle: a call
 * says by its own operative values that it runs a command line, and the ship commands are
 * the one list of `@crewhaus/tool-categories`.
 */
import { SHIP_COMMAND_GLOBS } from "@crewhaus/tool-categories";
import {
  type OperativeValue,
  SHELL_PROGRAMS,
  compilePattern,
  escapeGlobLiteral,
  globsMeet,
  holdsUnexpanded,
  matchesPattern,
  shellRestrictReading,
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

/**
 * The signs that end a word, or a path in it, in a command line: a blank, a tab or a line
 * break, what a shell reads as an operator, a quote, and what stands between two paths (`:`,
 * `,`, `}`; a `\` reads as a `/` already). None of them goes on with a name the way `.`, `-` or
 * a letter does.
 */
const WORD_ENDS: readonly string[] = [..." \t\n;&|<>)'\":,}"];

/**
 * A directory as a command line names it. One with a `/` in its path counts wherever the path
 * stands. One of a single name counts where that name ends: in front of what it holds or at
 * the end of the line, which `<dir>/**` both reads, or in front of one of {@link WORD_ENDS},
 * whatever is written before it (`--cwd skills -v`, `-Cskills -v`, `'cd skills;ls'`). So
 * `skills.test.ts` names no directory `skills`.
 */
const directoryPatterns = (dir: string): string[] =>
  dir.includes("/")
    ? [`**${dir}**`]
    : [`**${dir}/**`, ...WORD_ENDS.map((end) => `**${dir}${end}**`)];

/**
 * The harness's own setup as a command line names it: a command line asks the owner when
 * it names one of these anywhere in it (a redirection into the spec, a report written over
 * a memory file or the graders), and its park is the owner's. The eval inputs are named by
 * their last name alone, and `skills` by its own name too, so a change of directory leaves
 * them named (`cd eval && cp x dataset.jsonl`).
 */
export const COMMAND_SETUP_PATTERNS: readonly string[] = Object.freeze([
  ...[
    "crewhaus.yaml",
    "crewhaus.yml",
    ".crewhaus",
    ...HARNESS_MEMORY_FILES,
    "graders.yaml",
    "dataset.jsonl",
    "sentinel.jsonl",
    "sentinel-baseline",
  ].map((name) => `**${escapeGlobLiteral(name)}**`),
  ...directoryPatterns("skills"),
]);

/** The last name of a path or a permission glob. */
const lastName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * The command-line patterns for one carried entry: a file by its last name, a directory
 * (`<dir>/**`) by {@link directoryPatterns}. {@link WHOLE_DIRECTORY} names nothing a command
 * line could be told by.
 */
function commandPatternsOf(entry: string): string[] {
  if (entry === WHOLE_DIRECTORY) return [];
  return entry.endsWith("/**")
    ? directoryPatterns(entry.slice(0, -"/**".length))
    : [`**${lastName(entry)}**`];
}

/**
 * The command-line patterns for the setup and for what a spec names for itself
 * (`setupFiles`, as permission globs): {@link COMMAND_SETUP_PATTERNS}, then those of each
 * carried file and directory. The one list the agreement's asks, their class read back and
 * the park of a command line go by.
 */
export function commandSetupPatterns(carried: readonly string[] = []): string[] {
  return [...new Set([...COMMAND_SETUP_PATTERNS, ...carried.flatMap(commandPatternsOf)])];
}

/** {@link commandSetupPatterns} as a set, built once for each list of carried entries. */
const patternSets = new WeakMap<readonly string[], ReadonlySet<string>>();

/** Whether `pattern` is one of {@link commandSetupPatterns}. */
export function isCommandSetupPattern(pattern: string, carried: readonly string[] = []): boolean {
  let patterns = patternSets.get(carried);
  if (patterns === undefined) {
    patterns = new Set(commandSetupPatterns(carried));
    patternSets.set(carried, patterns);
  }
  return patterns.has(pattern);
}

/**
 * A variable or a substitution in a command line: text the line does not say the meaning of.
 * Where listed commands run on this computer, a line that holds one asks the owner, whichever
 * tool runs it: in the words a program is started with, either sign is for a shell further on.
 */
export const UNREAD_WORD_PATTERNS: readonly string[] = Object.freeze(["**$**", "**`**"]);

/**
 * The text in a shell's own line that the line does not say the meaning of:
 * {@link UNREAD_WORD_PATTERNS}, a home directory (where a word or an option's value starts
 * with `~`), and a brace list. The line is read as written, so the same sign inside quotes
 * asks too.
 */
export const UNREAD_TEXT_PATTERNS: readonly string[] = Object.freeze([
  ...UNREAD_WORD_PATTERNS,
  "** ~**",
  "**=~**",
  "**{**",
]);

/**
 * A file pattern in a shell's line. Where listed commands run on this computer, a line that
 * holds one asks at the tool's own class; its park is the owner's when the pattern can be
 * one of the setup's names ({@link touchesHarnessSetup}).
 */
export const FILE_PATTERN_PATTERNS: readonly string[] = Object.freeze([
  "**\\***",
  "**\\?**",
  "**[**",
]);

/** The shells a line can name: the matcher's own list and two of Windows. */
const NAMED_SHELLS: readonly string[] = [...SHELL_PROGRAMS, "pwsh", "powershell"];

/**
 * A shell behind a line's first word that is handed what it runs, where it stands as a word of
 * its own, by its name or by a path: one with options (`strace sh -c ...`, `find . -exec
 * /bin/bash -lc ...`), and one that is the last word, which reads its script from its input
 * (`ssh host bash`). What such a shell is handed is text in its own signs, which differ from
 * shell to shell, so the line asks whatever they are: where listed commands run on this
 * computer, at the tool's own class, whichever tool runs it. The shells are the matcher's own
 * list and those of Windows, whose programs end in `.exe` as well; `cmd` as a last word names
 * an ordinary directory too and counts only as `cmd.exe`.
 */
export const NAMED_SHELL_PATTERNS: readonly string[] = Object.freeze([
  ...NAMED_SHELLS.flatMap((name) => [`** ${name} -**`, `**/${name} -**`]),
  "** cmd /**",
  "**/cmd /**",
  "**sh.exe -**",
  "**powershell.exe -**",
  "**cmd.exe /**",
  // An option can start with a `+` too (`bash +B -c ...`).
  "**sh +**",
  // The last word. A path counts behind a blank: the words a program is started with are read
  // one by one as well, and the first of them (`/bin/sh`) is no last word.
  ...NAMED_SHELLS.flatMap((name) => [`** ${name}`, `** **/${name}`]),
  "** **sh.exe",
  "** **powershell.exe",
  "** **cmd.exe",
]);

/** A call as the readers of its command line take it. */
export type CommandCall = {
  readonly toolName: string;
  readonly input: unknown;
  /** The tool runs its code only in a sandbox: it runs no command line on this computer. */
  readonly requiresSandbox?: boolean;
  readonly operativeValues?: ReadonlyArray<OperativeValue>;
};

/**
 * The command lines a call runs on this computer: its operative values that are commands,
 * none for a tool that runs its code only in a sandbox (`Shell`, `Python`, `JavaScript`).
 * `Bash` with no operative values read is taken at its `command`, as the matcher takes it.
 */
function commandsOf(call: CommandCall): ReadonlyArray<OperativeValue> {
  if (call.requiresSandbox === true) return [];
  if (call.operativeValues !== undefined) {
    return call.operativeValues.filter((v) => v.kind === "command");
  }
  const command =
    call.toolName === "Bash" ? (call.input as { command?: unknown } | null)?.command : undefined;
  return typeof command === "string"
    ? [{ kind: "command", canonical: [command], shell: true }]
    : [];
}

type Compiled = ReturnType<typeof compilePattern>;

/** `glob` as a rule on `toolName`, or `undefined` for one that is no pattern. */
function ruleOver(toolName: string, glob: string): Compiled | undefined {
  try {
    return compilePattern(`${toolName}(${glob})`);
  } catch {
    return undefined;
  }
}

/** Whether `value` alone meets one of `globs` as an ask on `toolName` reads it. */
function meets(
  globs: readonly string[],
  call: { readonly toolName: string; readonly input: unknown },
  value: OperativeValue,
  polarity: "restrict" | "allow",
): boolean {
  return globs.some((glob) => {
    const rule = ruleOver(call.toolName, glob);
    return (
      rule !== undefined &&
      matchesPattern(rule, call.toolName, call.input, { operativeValues: [value], polarity })
    );
  });
}

/** A command on its own, as the words a program is started with or as a `line` a shell reads. */
export const commandValue = (
  command: string,
  { line = false }: { readonly line?: boolean } = {},
): OperativeValue => ({
  kind: "command",
  canonical: [command],
  ...(line ? { shell: true } : {}),
});

/**
 * A reader that says whether a command ({@link commandValue}) meets one of `globs` as an ask on
 * a command line reads it. The patterns are read once, however many commands are asked about.
 */
export function commandReader(globs: readonly string[]): (command: OperativeValue) => boolean {
  const rules = globs.flatMap((glob) => ruleOver("Bash", glob) ?? []);
  return (command) => {
    const input = { command: command.canonical[0] };
    const context = { operativeValues: [command], polarity: "restrict" } as const;
    return rules.some((rule) => matchesPattern(rule, "Bash", input, context));
  };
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
 * A call that runs a command line on this computer (its operative values carry a command:
 * `Bash`, `RunCommand`, `RunTests`, ...) names the setup when one of its command values
 * meets {@link commandSetupPatterns} as an ask reads it, whether or not listed commands run
 * on this computer. So does one that holds a variable or a substitution
 * ({@link UNREAD_WORD_PATTERNS}) among the words a program is started with. A line a shell
 * reads, one an argv hands to `sh -c` included, also counts when it may name the setup
 * ({@link mayNameSetup}): it holds a variable, a substitution or a `~` path, or a file
 * pattern that can be one of the setup's names. A tool that runs its code only in a sandbox
 * (`requiresSandbox`: `Shell`, `Python`, `JavaScript`) is read by its paths alone.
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
  const commands = commandsOf(call);
  if (commands.length === 0) return false;
  const patterns = commandSetupPatterns(carried);
  if (commands.some((value) => meets(patterns, call, value, "restrict"))) return true;
  if (!runsShellLine(commands)) {
    if (commands.some((value) => meets(UNREAD_WORD_PATTERNS, call, value, "restrict"))) return true;
  }
  const lines = commands.filter((v) => v.shell === true).flatMap(linesOf);
  return mayNameSetup(lines, commands.flatMap(linesOf), carried);
}

/** Whether the call's own command is a line a shell reads, not a program and its words. */
const runsShellLine = (commands: ReadonlyArray<OperativeValue>): boolean =>
  commands.some((v) => v.shell === true && v.restrictOnly !== true);

/** The lines a shell is handed in a value marked `shell`. */
const linesOf = (value: OperativeValue): readonly string[] =>
  value.written !== undefined ? [value.written] : [...value.canonical, ...(value.spellings ?? [])];

/** Between two words of a shell's line, wherever its quotes stand. */
const WORD_BREAK = /[\s"'<>;&|()]+/;

/** A word that starts with `~`, or whose value behind a `=` does. */
const HOME_WORD = /(?:^|=)~/;

/** The words with one of a pattern's signs that a shell reads as they stand. */
const PLAIN_SIGNS: ReadonlySet<string> = new Set(["[", "[[", "{"]);

/**
 * A line that changes its directory, climbs out of one or names an absolute path: where a
 * relative name in it lies is not told by the name.
 */
const MOVES = /\.\.|(?:^|[\s"'=])\/|\b(?:cd|chdir|pushd|popd)\b/;

/** A line that writes a sign as itself: only there does a word hold a blank or an operator. */
const QUOTES = /["'\\]/;

/** A line that has a shell's file patterns stand for names that start with a `.` as well. */
const FINDS_HIDDEN = /dotglob|GLOBIGNORE/;

/**
 * How much comparing one call's file patterns takes at most: the lengths of each two
 * compared, multiplied, and one for each two told apart by how they start or end.
 */
const MAX_COMPARED = 250_000;

/**
 * Whether a shell may read one of `lines` as naming the setup though it is not written out:
 * the line holds a variable, a substitution or a `~` path, or a word with a file pattern or
 * a brace list that can be one of the setup's names, or of a carried entry's. The words are
 * those of the line as written and of every reading a deny or ask has of it.
 *
 * It errs to the owner: a sign inside quotes counts, a pattern stands for at least what a
 * shell takes it for ({@link wordGlob}), a line that turns on bash's extended patterns
 * counts whole, and so does one with more to compare than {@link MAX_COMPARED}. What turns on
 * a wider reading may stand outside the line, among the words that start its shell (`bash -O
 * extglob -c ...`): `whole` is all the text the call runs.
 */
function mayNameSetup(
  lines: readonly string[],
  whole: readonly string[],
  carried: readonly string[],
): boolean {
  if (lines.length === 0) return false;
  const texts = lines.flatMap((line) => [line, ...shellRestrictReading(line).spellings]);
  const all = [...texts, ...whole];
  if (texts.some(holdsUnexpanded) || all.some((text) => text.includes("extglob"))) return true;
  const hidden = all.some((text) => FINDS_HIDDEN.test(text));
  const words = new Map<string, boolean>();
  for (const text of texts) {
    for (const word of text.split(WORD_BREAK)) {
      if (HOME_WORD.test(word)) return true;
      // The word, and the value behind its last `=`, which is a file's name to most programs.
      for (const file of new Set([word, word.slice(word.lastIndexOf("=") + 1)])) {
        if (!/[*?[{]/.test(file) || PLAIN_SIGNS.has(file)) continue;
        const glob = wordGlob(file);
        // A shell's pattern finds a name that starts with `.` only where it writes the `.`.
        const findsHidden = hidden || file.includes("{") || /(?:^|\/)\./.test(glob);
        words.set(glob, findsHidden || words.get(glob) === true);
      }
    }
  }
  if (words.size === 0) return false;
  const moves = texts.some((text) => MOVES.test(text));
  const quotes = lines.some((line) => QUOTES.test(line));
  const names = [...setupNames(carried, { moves, quotes })].map((name) => ({
    name,
    ...fixedEnds(name),
    hidden: /(?:^|\/)\./.test(name),
  }));
  let left = MAX_COMPARED;
  for (const [word, findsHidden] of words) {
    const { start, end } = fixedEnds(word);
    for (const name of names) {
      const apart =
        (name.hidden && !findsHidden) ||
        !(start.startsWith(name.start) || name.start.startsWith(start)) ||
        !(end.endsWith(name.end) || name.end.endsWith(end));
      left -= apart ? 1 : (word.length + 1) * (name.name.length + 1);
      if (left < 0) return true;
      if (!apart && globsMeet(word, name.name)) return true;
    }
  }
  return false;
}

/**
 * What a glob's matches start and end with: its text in front of the first wildcard or
 * escape, and behind the last. Two globs that meet have starts, and ends, of which one holds
 * the other. That is so for `dir/**` and `dir` too, and for `**\/name` and `name`.
 */
function fixedEnds(glob: string): { readonly start: string; readonly end: string } {
  const first = glob.search(/[*?\\]/);
  if (first < 0) return { start: glob, end: glob };
  const last = Math.max(glob.lastIndexOf("*"), glob.lastIndexOf("?"), glob.lastIndexOf("\\") + 1);
  return { start: glob.slice(0, first), end: glob.slice(last + 1) };
}

/**
 * A shell's word as a permission glob that matches at least each name the word can stand
 * for: everything from its first `[` or `{` to its last `]` or `}` is any text (braces that
 * hold no `,` and no `..` are no list and stay as they are), a sign behind a `\` counts as
 * the sign, and letter case is folded.
 */
function wordGlob(word: string): string {
  const anyText = (glob: string, open: string, close: string): string => {
    const from = glob.indexOf(open);
    if (from < 0) return glob;
    const last = glob.lastIndexOf(close);
    const to = last > from ? last + 1 : glob.length;
    const inside = glob.slice(from, to);
    if (open === "{" && last > from && !/,|\.\./.test(inside)) return glob;
    return `${glob.slice(0, from)}${inside.includes("/") ? "**" : "*"}${glob.slice(to)}`;
  };
  const plain = word.replaceAll("\\", "").replaceAll("$[", "[").normalize("NFC").toLowerCase();
  return anyText(anyText(plain, "[", "]"), "{", "}")
    .replace(/\/(?:\.?\/)+/g, "/")
    .replace(/^(?:\.\/)+/, "");
}

/**
 * The setup's names and the carried entries' as globs for {@link mayNameSetup}: each path,
 * and its last name, by which it is named from its own directory. In a line that `moves`
 * ({@link MOVES}) each counts at any depth as well. In a line that `quotes` ({@link QUOTES}) a
 * name that holds a sign the words are split at ({@link WORD_BREAK}) also counts by each of its
 * parts, with anything beside it.
 */
function setupNames(
  carried: readonly string[],
  { moves, quotes }: { readonly moves: boolean; readonly quotes: boolean },
): ReadonlySet<string> {
  const names = new Set<string>();
  const add = (name: string): void => {
    names.add(name);
    if (moves && !name.startsWith("**/")) names.add(`**${name.startsWith("/") ? "" : "/"}${name}`);
    const parts = quotes ? name.split(WORD_BREAK) : [];
    if (parts.length < 2) return;
    for (const [i, part] of parts.entries()) {
      if (part === "") continue;
      const glob = `${i === 0 ? "" : "*"}${part}${i === parts.length - 1 ? "" : "*"}`;
      names.add(glob);
      if (moves && i === 0) names.add(`**/${part}*`);
    }
  };
  for (const path of HARNESS_SETUP_PATHS) {
    const own = path.toLowerCase();
    add(own);
    add(own.endsWith("/**") ? `${lastName(own.slice(0, -"/**".length))}/**` : lastName(own));
  }
  for (const entry of carried) {
    if (entry === WHOLE_DIRECTORY) continue;
    const own = entry.normalize("NFC").toLowerCase();
    add(own);
    // A carried directory's last name alone, not what lies under each directory of that name.
    add(lastName(own.endsWith("/**") ? own.slice(0, -"/**".length) : own));
  }
  return names;
}

/**
 * Whether a call runs a command line on this computer that names one of the ship commands
 * ({@link SHIP_COMMAND_GLOBS}: `git push`, `gh pr merge`, `npm publish` and the rest of that
 * list), read as the agreement's ship asks read it.
 */
export function shipsByCommand(call: CommandCall): boolean {
  return commandsOf(call).some((value) => meets(SHIP_COMMAND_GLOBS, call, value, "restrict"));
}

/** Whether a call gives a command line to run on this computer. */
export const runsCommand = (call: CommandCall): boolean => commandsOf(call).length > 0;

/**
 * Whether an agreement asks about the text of a call's command line: a variable or a
 * substitution ({@link UNREAD_WORD_PATTERNS}) and a shell that is handed what it runs
 * ({@link NAMED_SHELL_PATTERNS}) whatever tool runs it, and in a shell's own line the rest of
 * {@link UNREAD_TEXT_PATTERNS} and a file pattern ({@link FILE_PATTERN_PATTERNS}). The commands
 * it lists do not cover such a call.
 */
export function asksForItsText(call: CommandCall): boolean {
  const commands = commandsOf(call);
  if (commands.length === 0) return false;
  const patterns = runsShellLine(commands)
    ? [...UNREAD_TEXT_PATTERNS, ...FILE_PATTERN_PATTERNS]
    : UNREAD_WORD_PATTERNS;
  return commands.some((value) =>
    meets([...patterns, ...NAMED_SHELL_PATTERNS], call, value, "restrict"),
  );
}
