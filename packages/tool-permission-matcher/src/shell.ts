/**
 * A shell command line read the way a permission rule needs it: as the
 * simple commands `sh -c` will run.
 *
 * `alwaysAllow Bash(git *)` was matched against the whole line, so it
 * allowed `git status && rm -rf build`, and `alwaysDeny Bash(rm -rf **)`
 * missed the `rm` that came second. A line is one or more simple commands
 * joined by `&&`, `||`, `;`, `|`, `&`, a newline or a pair of parentheses,
 * and each one runs a program. So an allow must match every simple command
 * of the line, and a deny or ask fires on any one of them — as well as on
 * the whole line, as before. An allow whose own pattern reads as a chain
 * (`cd ** && make *`) is matched against a line joined the same way piece
 * by piece, each piece against the command in its place
 * ({@link readShellChain}).
 *
 * This is a reader, not a shell. It splits a line only where it can say
 * exactly what runs. Anything whose commands it cannot read out of the text
 * makes the line OPAQUE: a command substitution (`$(…)` or backticks), a
 * process substitution (`<(…)`, `>(…)`), a here-document (its body is data
 * to one program and commands to another), an unterminated quote, a `$'…'`
 * string (bash reads it as one quoted word, dash as `$` and a quote, so the
 * two split the line differently), a NUL byte, and the compound commands
 * whose words it does not model (`for`, `case`, `select`, a function
 * definition, `[[ … ]]`, `(( … ))`, `coproc`); and a line one of the shells
 * `sh` may be splits elsewhere, or takes more words from, than the text
 * shows. No scoped allow covers an opaque line: the call asks.
 *
 * A deny or an ask is checked against the programs and files the line names,
 * as each of those shells reads it — bash 3.2, bash 5, dash and busybox ash
 * (`./shell-reader`) — and as that split shows it (`./shell-as-written`), opaque
 * or not: with the quoting taken off, the text the line gives a variable put in,
 * and what a wrapper (`env`, `sudo`, `xargs`), an `eval`, a `trap` or a shell's
 * `-c` runs read the same way. Where the program can't be told from the text,
 * every deny and every ask fires, and no scoped allow grants the line. An
 * argument or a target that can't be told, a variable the line never sets, and
 * what another program reads or runs of its own accord (a script, `find -exec`,
 * `make`) are read as written: an allow list is the way to be sure of those.
 *
 * For the gate to read where the words of each command land
 * ({@link shellProgramWords}), the reader also follows where each command
 * runs: after a `cd` (or `pushd`) to a directory the text names, joined as
 * text the way `cd` does by default (walked, for `cd -P` or after `set
 * -P`); in every place a `cd` that may not have run leaves it (`cd a; x`,
 * `cd a || x`, a subshell's `cd` once it is over); and nowhere it can tell
 * after a `cd` to a variable the line does not set, `cd -`, a bare `cd`,
 * `popd`, an `eval` that may change directory, or a `cd` in a loop or a
 * function.
 *
 * Linear in the length of the line, per level of nesting, but for the paths a
 * run of `cd`s joins, each as long as the run before it. Nesting is read
 * {@link MAX_SHELL_NESTING} levels deep, and what a line's variables and
 * aliases expand to up to a limit. A line nested deeper, or whose program
 * they name in more ways, runs an unknown program; an argument past the limit,
 * and a sequence of more than {@link MAX_SEQUENCE} members, is read as written.
 * {@link shellProgramWords} says that it stopped where it could not follow each
 * command.
 *
 * Pure: no filesystem, no process, no `node:` import. The edge worker's
 * permission gate uses it.
 */

import {
  ASSIGNMENT,
  CHANGES_DIRECTORY,
  type DirSet,
  EXPANSION_BUDGET_CHARS,
  INLINE_CODE_OPTIONS,
  type Known,
  MAX_SHELL_NESTING,
  NEGATED,
  type ProgramWords,
  SHELLS,
  START_DIR,
  type Scan,
  type ShellCommandWords,
  type Token,
  type Unwrapped,
  type Wrapper,
  type WrapperChdir,
  type WrapperPath,
  beforeSubscript,
  programName as builtinName,
  directoryChange,
  evalMayChangeDirectory,
  interpreterCodeOptions,
  kernelScriptOptions,
  movedDirs,
  onlyAnd,
  readShellOption,
  scan,
  shellLongTakesWord,
  spanOf,
  unionDirs,
  wrappedDirs,
} from "./shell-as-written";
import * as asWritten from "./shell-as-written";
import {
  ALL_DIALECTS,
  type ReadAgain,
  type ReadList,
  type ReadToken,
  type ShellDialect,
  type ShellRead,
  type ShellWord,
  type ShellWork,
  TOO_DEEP,
  TOO_MANY_STARTS,
  type WordPart,
  dialectsNamed,
  dialectsOf,
  inSubscript,
  readShell,
} from "./shell-reader";

export {
  INTERPRETER_PROGRAMS,
  MAX_SHELL_DIRS,
  MAX_SHELL_NESTING,
  type ProgramWords,
  type ShellCommandWords,
  type ShellDir,
  type WrapperChdir,
  type WrapperPath,
  beforeSubscript,
  climbsAfterName,
  holdsUnexpanded,
  withShellPwd,
} from "./shell-as-written";
export type { ShellWork } from "./shell-reader";

/** How one line reads. */
export type ShellReading = {
  /**
   * Each simple command the line runs, as written — trimmed, and without
   * the reserved words that open or close a compound command around it
   * (`if`, `then`, `{`, `!`, …). Empty for a line that runs nothing (blank,
   * or a comment).
   */
  readonly commands: ReadonlyArray<string>;
  /** Why the line cannot be split honestly, when it cannot. */
  readonly opaque?: string;
};

/**
 * Read a shell command line into the simple commands it runs, or say why it
 * cannot be read that way. See the module comment.
 */
export function readShellLine(line: string, work: ShellWork = { steps: 0 }): ShellReading {
  const scanned = scan(line, false, work);
  const commands = scanned.commands.map((command) => spanOf(line, command.tokens));
  const opaque = scanned.opaque ?? readApart(line, scanned, work);
  return opaque !== undefined ? { commands, opaque } : { commands };
}

/** Builtins that evaluate a word as a variable's name, subscript included. */
const TAKES_NAMES: ReadonlySet<string> = new Set([
  "[",
  "declare",
  "export",
  "getopts",
  "let",
  "local",
  "mapfile",
  "printf",
  "read",
  "readarray",
  "readonly",
  "test",
  "typeset",
  "unset",
  "wait",
]);

/**
 * Why the commands written in a line are not what every shell runs for it,
 * when they are not: one reads text inside it as commands, starts a command
 * somewhere else, or gives one more words. An allow rests on the commands as
 * written, so none covers such a line.
 */
function readApart(line: string, scanned: Scan, work: ShellWork): string | undefined {
  const written = new Map<number, number>();
  for (const { tokens } of scanned.commands) {
    const program = tokens.find((t) => !t.redirect && !ASSIGNMENT.test(line.slice(t.start, t.end)));
    if (program) written.set(program.start, (tokens[tokens.length - 1] as Token).end);
  }
  for (const dialect of dialectsOf(line)) {
    const { list, unread } = readShell(line, dialect, "commands", 1, work);
    if (unread !== undefined || list.nested.some((n) => "commands" in n || !n.word)) {
      return "text a shell reads as commands";
    }
    for (const { tokens, starts } of list.commands) {
      for (const start of starts) {
        const words = tokens.slice(start).filter((t): t is ShellWord => !t.redirect);
        const program = words.find((w) => w.assigns === undefined);
        const text = program?.parts.map((p) => p.text).join("");
        if (text === undefined || TAKES_NAMES.has(text)) {
          if (words.some((w) => inSubscript(w.parts.map((p) => p.text).join("")))) {
            return "a name whose subscript runs a command";
          }
        }
        if (program === undefined) continue;
        const end = written.get(program.start);
        if (end === undefined || (tokens[tokens.length - 1] as ReadToken).end > end) {
          return "a command the shells read in different places";
        }
      }
    }
  }
  return undefined;
}

/**
 * A line read as a chain: its simple commands, and what joins them.
 * `joins` has one more entry than `commands`: the text before the first
 * command, between each two, and after the last — the operators, the
 * reserved words that frame a compound command (`if`, `then`, `{`, …),
 * parentheses and comments — with the blanks beside an operator dropped and
 * any other run of blanks read as one space. Two lines with the same joins
 * run their commands in the same arrangement.
 */
export type ShellChain = {
  readonly commands: ReadonlyArray<string>;
  readonly joins: ReadonlyArray<string>;
};

/**
 * Read a line as a chain (see {@link ShellChain}), or `undefined` when its
 * commands cannot be read out of its text (see {@link readShellLine}).
 *
 * An allow whose own pattern reads as a chain is matched against a line
 * with the same joins command by command: `Bash(cd ** && make *)` grants
 * `cd build && make all`, each piece against its own command.
 */
export function readShellChain(
  line: string,
  work: ShellWork = { steps: 0 },
): ShellChain | undefined {
  const scanned = scan(line, false, work);
  if (scanned.opaque !== undefined || readApart(line, scanned, work)) return undefined;
  const commands: string[] = [];
  const joins: string[] = [];
  let from = 0;
  for (const { tokens } of scanned.commands) {
    const start = (tokens[0] as Token).start;
    const end = (tokens[tokens.length - 1] as Token).end;
    joins.push(normalizeJoin(line.slice(from, start)));
    commands.push(line.slice(start, end).trim());
    from = end;
  }
  joins.push(normalizeJoin(line.slice(from)));
  work.steps += line.length;
  return { commands, joins };
}

/** See {@link ShellChain}: blanks beside an operator dropped, other runs read as one space. */
function normalizeJoin(text: string): string {
  return text
    .replace(/\\\n/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?([;&|()\n]) ?/g, "$1")
    .trim();
}

// ---------------------------------------------------------------------------
// What a deny or ask reads
// ---------------------------------------------------------------------------

/** How to find the command a wrapper runs, with the options of each version of it. */
type AnyWrapper = Wrapper & {
  /** Short options whose value, if any, is the rest of their own word (`xargs -i{}`). */
  readonly shortGlued?: string;
};
/** The wrapper `name` with more options that take a value, short and long. */
function withOption(name: string, short: string, ...long: string[]): [string, AnyWrapper] {
  const { shortWithValue, longWithValue = [], ...wrapper } = asWritten.WRAPPERS.get(name) ?? {};
  const all = [...longWithValue, ...long];
  return [name, { ...wrapper, shortWithValue: `${shortWithValue}${short}`, longWithValue: all }];
}
const WRAPPERS: ReadonlyMap<string, AnyWrapper> = new Map<string, AnyWrapper>([
  ...asWritten.WRAPPERS,
  withOption("env", "af", "argv0", "file", "env0-from"),
  withOption("sudo", "R", "chroot"),
  [
    "xargs",
    {
      shortWithValue: "ILnPsdEaJRS",
      shortGlued: "ile",
      longWithValue: [
        "max-args",
        "max-procs",
        "max-chars",
        "delimiter",
        "arg-file",
        "process-slot-var",
      ],
    },
  ],
]);

/** The programs a deny or ask reads a command through, by name. */
export const WRAPPER_PROGRAMS: readonly string[] = Object.freeze([...WRAPPERS.keys()]);

/** The shells whose `-c` a deny or ask reads as a line of its own, by name. */
export const SHELL_PROGRAMS: readonly string[] = Object.freeze([...SHELLS]);

/**
 * A program's name as a file system that ignores case looks it up: `ſh` is `sh`.
 * A builtin's no file system finds: letters that only fold alike stay apart there.
 */
function programName(word: string): string {
  return foldCase(builtinName(word));
}

/** The full case fold of a filesystem that ignores case: `ſ` is `s`, `ß` is `ss`, `ﬁ` is `fi`. */
export function foldCase(text: string): string {
  const upper = text.toLowerCase().toUpperCase();
  return upper.toLowerCase().replaceAll("\u03C2", "\u03C3").normalize("NFC");
}

/**
 * Where the command a wrapper at `k` runs starts, and any line its options
 * carry (`env -S "…"`), directory it moves to and PATH it looks the command
 * up on; or `undefined` when `words[k]` is no wrapper or runs nothing.
 */
function unwrap(words: ReadonlyArray<string>, k: number): Unwrapped | undefined {
  const wrapper = WRAPPERS.get(programName(words[k] as string));
  if (wrapper === undefined) return undefined;
  const { shortWithValue = "", longWithValue = [] } = wrapper;
  let j = k + 1;
  let line: string | undefined;
  let chdir: string | undefined;
  let path: string | undefined;
  // Behind a setting or a `-`, `env` takes no more options (`sudo` does): `-x=y` is a setting too.
  let set = false;
  // What follows the text of an `env -S` goes on from its words.
  while (j < words.length && line === undefined) {
    const w = words[j] as string;
    if (w === "--") {
      j++;
      // `env` still takes what it sets, and a `-` for its `-i`.
      while (wrapper.lookupPath !== undefined && /^-$|=/.test(words[j] ?? "")) j++;
      break;
    }
    if (w === "-" && wrapper.assignments === true) {
      set = true;
      j++;
      continue;
    }
    // `env` takes any word with a `=` in it for a variable, whatever its name.
    if (wrapper.assignments === true && (set || !w.startsWith("-")) && w.includes("=")) {
      set = wrapper.lookupPath !== undefined;
      if (w.startsWith("PATH=")) path = w.slice("PATH=".length);
      j++;
      continue;
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const name = w.slice(2, eq === -1 ? undefined : eq);
      // Enough of an option's name to tell it from the others will do.
      const option = longWithValue.find((long) => long.startsWith(name));
      const value = eq === -1 ? words[j + 1] : w.slice(eq + 1);
      if (option === "split-string") line = value;
      if (option !== undefined && option === wrapper.chdir?.long && value !== undefined) {
        chdir = value;
      }
      j += option !== undefined && eq === -1 ? 2 : 1;
      continue;
    }
    if (w.startsWith("-") && w.length > 1) {
      const letters = w.slice(1);
      if (
        wrapper.lookupOnly !== undefined &&
        [...letters].some((l) => wrapper.lookupOnly?.includes(l))
      ) {
        return undefined;
      }
      let skip = 1;
      for (let x = 0; x < letters.length; x++) {
        const letter = letters.charAt(x);
        if (wrapper.shortGlued?.includes(letter)) break;
        if (shortWithValue.includes(letter)) {
          const glued = letters.slice(x + 1);
          const valueWord = glued !== "" ? glued : words[j + 1];
          if (letter === "S" && programName(words[k] as string) === "env") line = valueWord;
          if (letter === wrapper.chdir?.short && valueWord !== undefined) chdir = valueWord;
          if (letter === wrapper.lookupPath && valueWord !== undefined) path = valueWord;
          if (glued === "") skip = 2;
          break;
        }
      }
      j += skip;
      continue;
    }
    break;
  }
  j += wrapper.operands ?? 0;
  const moves = {
    ...(chdir !== undefined ? { chdir } : {}),
    ...(path !== undefined ? { path } : {}),
  };
  if (line !== undefined) return { at: j, line, ...moves };
  return j < words.length ? { at: j, ...moves } : undefined;
}

/**
 * Where the line a shell at `k` runs with `-c` is, when it is one: `sh -c 'a; b'`,
 * `bash -lc …`, `bash -login -c …`, `bash -o pipefail -c …`. Each place it may
 * be: with its options read as that shell does, with each letter an option, and
 * with an `o` taking a name only at the end of its word. `undone` for a `+c` or a
 * `+s`, which a shell may take as a `-c` or `-s`.
 */
function shellScriptsAt(
  words: ReadonlyArray<string>,
  k: number,
): { readonly scripts: ReadonlyArray<number>; readonly undone: boolean } {
  const name = programName(words[k] as string);
  const found = new Set<number>();
  let undone = false;
  if (!SHELLS.has(name)) return { scripts: [], undone };
  for (const [own, long] of [
    [name, true],
    [name, false],
    ["", false],
  ] as const) {
    let hasC = false;
    let j = k + 1;
    while (j < words.length) {
      const w = words[j] as string;
      if (w === "--" || w === "-") {
        j++;
        break;
      }
      if (w.length < 2 || !/^[-+]/.test(w)) break;
      const read = readShellWord(own, w, long);
      if (w.startsWith("-") && read.letters.includes("c")) hasC = true;
      if (w.startsWith("+") && /[cs]/.test(read.letters)) undone = true;
      j += 1 + read.takes;
    }
    if (hasC && j < words.length) found.add(j);
  }
  return { scripts: [...found], undone };
}

/** Builtins of bash that call the line behind their `-C`. */
const CALLS_BACK: ReadonlyArray<string> = ["compgen", "complete", "mapfile", "readarray"];
/** Every builtin that runs a line, or a command, one of its words gives. */
const RUNS_LINE: ReadonlySet<string> = new Set(["eval", "trap", "jobs", ...CALLS_BACK]);

/**
 * The line a builtin at `k` runs: `eval`'s words joined, what a `trap` is
 * set to, and the command bash's `compgen -C` and `mapfile -C` call.
 */
function builtinLineAt(words: ReadonlyArray<string>, k: number): RunLine | undefined {
  const name = programName(words[k] as string);
  const args = words.slice(k + 1);
  if (args[0] === "--") args.shift();
  if (name === "eval") return args.length > 0 ? { line: args.join(" ") } : undefined;
  if (name === "trap") return args[0] !== undefined ? { line: args[0], later: true } : undefined;
  if (!CALLS_BACK.includes(name)) return undefined;
  const at = args.findIndex((w) => /^-[A-Za-z]*C/.test(w));
  const line = args[at]?.slice(args[at].indexOf("C") + 1) || args[at + 1];
  // It is called with words of its own after it.
  return line !== undefined ? { line: `${line} $MAPFILE`, later: true } : undefined;
}

/** A line a command runs. */
type RunLine = {
  readonly line: string;
  /** The shell it is handed to, and the words that shell gives it as `$0`, `$1`, … */
  readonly shell?: string;
  readonly words?: ReadonlyArray<string>;
  /** It runs at some later point, wherever the line has moved to by then. */
  readonly later?: true;
  /** The line as its command is written, where what runs it has rules of its own for that text. */
  readonly written?: string;
};

/** What a command's wrappers run; see {@link followWrappers}. */
type Followed = {
  readonly starts: number[];
  readonly lines: RunLine[];
  readonly chdirs: WrapperChdir[];
  readonly paths: WrapperPath[];
  /** Why the program at the end of the chain cannot be told, when it cannot. */
  unread?: string;
};

/** The text in its command that `xargs` puts what it reads in place of, when its options name one. */
function xargsReplaces(options: ReadonlyArray<string>): string | undefined {
  for (const [i, option] of options.entries()) {
    const [, name, text] = /^(-[a-zA-Z0-9]*?[IJi]|--r[a-z]*)=?(.*)$/.exec(option) ?? [];
    if (name === undefined) continue;
    if (text) return text;
    return /[IJ]$/.test(name) ? options[i + 1] : "{}";
  }
  return undefined;
}

/** An option that may have `env` split its value: `-S`, `-iS`, `--split-string`, also cut short. */
const MAY_SPLIT = /^-[i0v]*S|^--s/;
/** One that some versions of `env` split before they read any option. */
const SPLITS_FIRST = /^(?:-v{0,2}S|--split-string)/;
/**
 * One that only an `env` with no long options runs, as macOS has it: it reads the letters behind
 * the `--` one by one.
 */
const READ_BY_LETTER = /^--(?:[-i0v]*[CPS]|[-i0v]+u)/;
/** An option whose value is the next word, as those versions see it. */
const TAKES_NEXT = /^-(?!-).*[aCfu]$|^--(?:argv0|chdir|file|unset)$/;

/**
 * Whether versions of `env` may find different programs behind `own`, the
 * words up to its program or through the text of its first `-S`, or different
 * words behind that text. `split` is the words of the text and `rest` those after it.
 */
function envsDiffer(
  own: ReadonlyArray<string>,
  text: string | undefined,
  split: ReadonlyArray<string>,
  rest: ReadonlyArray<string>,
): boolean {
  if (own.some((w) => READ_BY_LETTER.test(w))) return true;
  const [splits, another] = own.filter((w) => MAY_SPLIT.test(w));
  if (splits === undefined) return false;
  if (text === undefined || another !== undefined || !SPLITS_FIRST.test(splits)) return true;
  // Some read no option behind a setting or a `-`.
  if (own.slice(0, own.indexOf(splits)).some((w) => w === "-" || /^(?!-)[^=]*=/.test(w)))
    return true;
  // They tell an option cut short, and so its value, only later.
  const long = WRAPPERS.get("env")?.longWithValue ?? [];
  const cutShort = (w: string): boolean => {
    const name = w.startsWith("--") ? w.slice(2).split("=")[0] : undefined;
    return name !== undefined && long.some((l) => l !== name && l.startsWith(name));
  };
  if (own.some(cutShort)) return true;
  // Some join two lines a backslash stands between, and some go on after a comment at the next.
  if (text.includes("\\\n")) return true;
  const comment = text.indexOf("#");
  if (comment !== -1 && text.includes("\n", comment)) return true;
  // What the text leaves for `env` to read.
  const words = [...split, ...rest];
  const program = (unwrap(["env", ...words], 0)?.at ?? words.length + 1) - 1;
  if (words.slice(0, program).some((w) => MAY_SPLIT.test(w))) return true;
  // Up to the program, a variable the text names changes nothing only behind a `=`.
  const isToldIn = /^[^"=]+=/;
  if (split.slice(0, program + 1).some((w) => w.includes('"${') && !isToldIn.test(w))) return true;
  for (const [i, w] of rest.entries()) {
    if (SPLITS_FIRST.test(w)) return true;
    if (TAKES_NEXT.test(rest[i - 1] ?? "")) continue;
    if (w === "--" || !/^-|=/.test(w)) break;
  }
  return false;
}

/** What `env -S` makes of a letter behind a backslash; any other stands for itself. */
const ENV_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["_", " "],
]);

/**
 * The words `env -S` makes of its text, each written for a shell to read: its
 * quotes and escapes are its own, and `${NAME}` is a variable.
 */
function splitForEnv(text: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  const add = (more: string): void => {
    word = (word ?? "") + more;
  };
  const end = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  for (const [piece, escaped, name] of text.matchAll(/\\([\s\S])|\$\{([^}]*)\}|[\s\S]/g)) {
    if (escaped !== undefined) {
      if (quote === "'" && !"\\'".includes(escaped)) add(`\\\\${shellWord(escaped)}`);
      else if (quote !== "'" && escaped === "c") break;
      else if (quote === "" && escaped === "_") end();
      else add(shellWord(ENV_ESCAPES.get(escaped) ?? escaped));
    } else if (name !== undefined && quote !== "'") add(`"\${${name}}"`);
    else if (piece === quote) quote = "";
    else if (quote === "" && (piece === "'" || piece === '"')) {
      quote = piece;
      add("");
    } else if (quote === "" && /[ \t\n\v\f\r]/.test(piece)) end();
    else if (quote === "" && word === undefined && piece === "#") break;
    else add([...piece].map(shellWord).join(""));
  }
  end();
  return words.map((w) => w || "''");
}

/** A character as a shell line spells it. */
function shellWord(c: string): string {
  return /[\w@%+=:,./-]/.test(c) ? c : c === "\n" ? "'\n'" : `\\${c}`;
}

/** An argv as a shell line that hands on the same words. */
function shellLineOf(words: ReadonlyArray<string>): string {
  return words.map((w) => [...w].map(shellWord).join("") || "''").join(" ");
}

/** Whether a program may run another one its words name, or a text among them. */
function runsMore(program: string): boolean {
  const name = programName(program);
  return WRAPPERS.has(name) || RUNS_LINE.has(name) || interpreterCodeOptions(name) !== undefined;
}

/**
 * Whether the words of an `env -S` text, one only a run could tell, show a program that runs no
 * other: up to it none holds a sign of what a shell puts in.
 */
function showsProgram(split: ReadonlyArray<string>): boolean {
  const at = unwrap(["env", ...split], 0)?.at;
  if (at === undefined || runsMore(split[at - 1] ?? "")) return false;
  return !split.slice(0, at).some((w) => /[$`*?[<>~]/.test(w));
}

/** What stands in a line for a word only a run could tell. */
const UNTOLD_WORD = '"$(:)"';

/** The most wrappers one command is read through. */
const MAX_WRAPPERS = 16;
const TOO_MANY_WRAPPERS = "a program behind more wrappers than are read";
const ENVS_DIFFER = "a program versions of `env` find in different places";

/**
 * Follow the wrappers of the command whose program is `values[first]`: the
 * index each wrapped command starts at, the lines an `eval`, a `trap`, an
 * `env -S` or a shell's `-c` at the end of the chain runs, and the directory
 * each wrapper moves to and PATH it sets on the way. `spelled` is one of the
 * words as a line has it that holds the same one; `undefined` when only a run
 * could tell it.
 */
function followWrappers(
  values: ReadonlyArray<string>,
  first: number,
  spelled = (at: number): string | undefined => shellLineOf([values[at] as string]),
): Followed {
  const out: Followed = { starts: [], lines: [], chdirs: [], paths: [] };
  // After an `xargs`, what it reads on its input goes on from the last word,
  // or stands wherever its `-I` says.
  let more = false;
  let replaced: string | undefined;
  let k = first;
  while (k < values.length) {
    if (out.starts.length >= MAX_WRAPPERS) {
      out.unread = TOO_MANY_WRAPPERS;
      break;
    }
    const name = programName(values[k] as string);
    const { scripts, undone } = shellScriptsAt(values, k);
    if (replaced && scripts.length === 0 && values[k]?.includes(replaced)) {
      out.unread = "a program `xargs` reads on its input";
    }
    if (undone) out.unread = "a shell given an option that is not read";
    for (const script of scripts) {
      const line = values[script] as string;
      const run = { line, shell: name, words: values.slice(script + 1) };
      out.lines.push(run);
      // What it puts in is text the shell reads.
      if (replaced && line.includes(replaced)) {
        out.lines.push({ ...run, line: line.replaceAll(replaced, "${REPLY}"), written: line });
      }
    }
    if (scripts.length > 0) break;
    const run = builtinLineAt(values, k);
    if (run !== undefined) {
      out.lines.push(run);
      break;
    }
    const jobs = name === "jobs" && values[k + 1] === "-x";
    const inner = jobs ? { at: k + 2 } : unwrap(values, k);
    const text = inner?.line;
    const split = name === "env" && text !== undefined ? splitForEnv(text) : [];
    const rest = text !== undefined ? values.slice(inner?.at) : [];
    if (name === "env") {
      const own = values.slice(k + 1, inner?.at);
      if (envsDiffer(own, text, split, rest)) out.unread = ENVS_DIFFER;
      // To one with no long options `--unset` is a `-u` and its value: the next word is its program.
      const at = k + 2 + own.findIndex((w) => /^--un[^=]*$/.test(w));
      const next = at > k + 1 ? values[at] : undefined;
      if (next !== undefined) {
        out.starts.push(at);
        const isRead = replaced !== undefined && next.includes(replaced);
        if (!/^\w+$/.test(next) || runsMore(next) || isRead) out.unread = ENVS_DIFFER;
      }
    }
    if (inner === undefined || inner.at >= values.length) {
      const open = WRAPPERS.has(name) || readsScriptOnInput(values, k);
      if (more && open) out.unread = "a program `xargs` reads on its input";
      if (inner?.line === undefined) break;
    }
    if (inner.chdir !== undefined) out.chdirs.push({ from: inner.at, dir: inner.chdir });
    if (inner.path !== undefined) out.paths.push({ from: inner.at, path: inner.path });
    if (inner.line !== undefined) {
      // The last word it has read is the one with the text.
      if (spelled(inner.at - 1) === undefined && !showsProgram(split)) {
        out.unread = "a program in a text only a run tells";
      }
      // An option, or a word with a `=`, is for `env` to read.
      const by = /^-|=/.test([...split, ...rest][0] ?? "") ? ["env"] : [];
      const written = [inner.line, ...rest].join(" ");
      if (more) out.unread = "a program `xargs` reads on its input";
      // Each word after the text stays the one it is; a deny may also be on the text of one.
      for (const behind of [rest, rest.map((_, i) => spelled(inner.at + i) ?? UNTOLD_WORD)]) {
        const line = [...by, ...split, ...behind].join(" ");
        if (!out.lines.some((run) => run.line === line)) out.lines.push({ line, written });
      }
      break;
    }
    if (name === "xargs") {
      more = true;
      replaced = xargsReplaces(values.slice(k + 1, inner.at));
    }
    k = inner.at;
    out.starts.push(k);
  }
  return out;
}

/**
 * The lines an argv runs through a shell, an `eval` or an `env -S`, after
 * any wrappers — `["sh", "-c", "a && b"]` runs `a && b`. For a tool that
 * spawns an argv with no shell of its own (RunCommand): the program it
 * names may be one, and a deny or ask then reads the line it runs. Where the
 * program can't be told, the argv itself is one of them, written as a line.
 */
export function linesRunBy(words: ReadonlyArray<string>): string[] {
  const { lines, unread } = followWrappers(words, 0);
  const found = lines.flatMap((run) => [run.written ?? run.line, run.line]);
  if (unread !== undefined) found.push(shellLineOf(words));
  return [...new Set([...found, ...asWritten.linesRunBy(words)])];
}

/** Shells that take a long option after one dash too, and the ones no script depends on. */
const TAKES_ONE_DASH: ReadonlySet<string> = new Set(["sh", "bash"]);
const BASH_LONG: ReadonlySet<string> = new Set([
  "--debug",
  "--dump-po-strings",
  "--dump-strings",
  "--help",
  "--pretty-print",
  "--protected",
  "--version",
  "--wordexp",
]);

/** {@link readShellOption} for an option word with its dash or plus, a long option included. */
function readShellWord(
  name: string,
  word: string,
  oneDash: boolean,
): { letters: string; takes: number } {
  const option = oneDash ? longOption(name, word) : word;
  if (!option.startsWith("--")) return readShellOption(name, word.slice(1));
  return { letters: "", takes: shellLongTakesWord(name, option) ? 1 : 0 };
}

/** The long option a word with one dash names, for a shell that takes one so: `--login` for `-login`. */
function longOption(name: string, word: string): string {
  if (!TAKES_ONE_DASH.has(name) || !word.startsWith("-")) return word;
  const { long: known, longArgument } = kernelScriptOptions(name) ?? {};
  const long = `-${word}`;
  return known?.has(long) || longArgument?.has(long) || BASH_LONG.has(long) ? long : word;
}

/**
 * The index of the script an interpreter at `k` opens through the kernel:
 * the first word after its options, each option read as
 * {@link ScriptOptions} says. `undefined` for any other interpreter, and
 * where an option before it may take the next word, or a `-` reads the
 * script on the input: the first word that is no option may then be that
 * option's argument (`ruby -r ./lib.rb x.rb`).
 */
function kernelScriptAt(words: ReadonlyArray<string>, k: number): number | undefined {
  const name = programName(words[k] as string);
  const options = kernelScriptOptions(name);
  if (options === undefined) return undefined;
  const shell = SHELLS.has(name);
  for (let j = k + 1; j < words.length; j++) {
    const w = longOption(name, words[j] as string);
    if (w === "") continue;
    if (w === "--") {
      for (j++; j < words.length && words[j] === ""; j++);
      return j < words.length ? j : undefined;
    }
    if (w.startsWith("--")) {
      if (w.includes("=") || options.long?.has(w)) continue;
      if (TAKES_ONE_DASH.has(name) && BASH_LONG.has(w)) continue;
      if (options.longArgument?.has(w) !== true) return undefined;
      j++;
      continue;
    }
    if (!w.startsWith("-") && !(shell && w.startsWith("+") && w.length > 1)) return j;
    const letters = w.slice(1);
    if (letters === "") return undefined;
    for (let c = 0; c < letters.length; c++) {
      const letter = letters.charAt(c);
      if (options.flags.includes(letter)) continue;
      if (!options.argument.includes(letter)) return undefined;
      if (c === letters.length - 1) j++;
      else if (!options.attached) return undefined;
      break;
    }
  }
  return undefined;
}

/**
 * How an interpreter at `k` gets the code it runs: the operands it is handed
 * (see {@link ProgramWords.operands}), and whether its script is the first
 * of them, what it reads on its input (a shell given `-s` or no operand, a
 * runtime given none), or code written in an argument (`python -c`, `node
 * -e`) or a module found by name (`python -m`). `undefined` when the
 * program is no interpreter. A shell's options take the words
 * {@link readShellOption} says (`-o name`, bash's `-O name`) and `--rcfile
 * file` or zsh's `--emulate sh` the next.
 */
function scanInterpreter(
  words: ReadonlyArray<string>,
  k: number,
  oneDash = true,
):
  | {
      readonly operands: number[];
      readonly script: "operand" | "input" | "inline";
      /** Where the code written in an argument is. */
      readonly code?: number;
    }
  | undefined {
  const name = programName(words[k] as string);
  const code = interpreterCodeOptions(name);
  if (code === undefined) return undefined;
  const shell = SHELLS.has(name);
  const operands: number[] = [];
  let options = true;
  for (let j = k + 1; j < words.length; j++) {
    const w = words[j] as string;
    if (options && w === "--") {
      options = false;
      continue;
    }
    if (w === "") continue;
    if (options && !shell && w.startsWith("--")) {
      const long = w.slice(0, w.includes("=") ? w.indexOf("=") : undefined);
      if (INLINE_CODE_OPTIONS.has(long)) return { operands, script: "inline", code: j + 1 };
      continue;
    }
    if (options && (w.startsWith("-") || (shell && w.startsWith("+") && w.length > 1))) {
      const letters = w.slice(1);
      if (shell) {
        // Its flags, and the words its `-o` (or bash's `-O`) take as names.
        const read = readShellWord(name, w, oneDash);
        if (w.startsWith("-") && read.letters.includes("s")) {
          return { operands: [], script: "input" };
        }
        j += read.takes;
        continue;
      }
      if (code !== "" && code.includes(letters.charAt(letters.length - 1))) {
        return { operands, script: "inline", code: j + 1 };
      }
      continue;
    }
    operands.push(j);
  }
  return { operands, script: operands.length > 0 ? "operand" : "input" };
}

/**
 * Which words of an argv name code it runs: its programs, through any
 * wrappers, and the files an interpreter at the end of the chain is handed;
 * with the directory each wrapper moves to and the PATH each sets on the
 * way. `path` is a PATH the line sets for the command itself (`PATH=dir
 * prog`, or one it set before). The rest are arguments the program reads as
 * it likes.
 *
 * Versions of a wrapper and of a shell read some options apart (`env -a k x`,
 * `bash -login x.sh`). This is what a deny goes by; `allow` for the reading an
 * allow goes by. A caller that decides for both asks for both.
 */
export function programWords(
  words: ReadonlyArray<string>,
  path?: string,
  allow = false,
): ProgramWords {
  if (allow) return asWritten.programWords(words, path);
  if (words.length === 0) return { programs: [], operands: [], chdirs: [], paths: [] };
  const followed = followWrappers(words, 0);
  const programs = [0, ...followed.starts];
  const last = programs[programs.length - 1] as number;
  const scanned = followed.lines.length === 0 ? scanInterpreter(words, last) : undefined;
  const operands = scanned?.operands ?? [];
  // Its script, when it opens it the way the kernel walks it and its
  // options say which word that is. A runtime given code in an argument
  // (`python3 -c`) has no script among them.
  const at = scanned?.script === "operand" ? kernelScriptAt(words, last) : undefined;
  const kernelScript = at !== undefined && operands.includes(at) ? at : undefined;
  const paths = path !== undefined ? [{ from: 0, path }, ...followed.paths] : followed.paths;
  return {
    programs,
    operands,
    ...(kernelScript !== undefined ? { kernelScript } : {}),
    chdirs: followed.chdirs,
    paths,
  };
}

/**
 * Does an interpreter at `k` read the code it runs on its input — a shell
 * given no `-c` and either `-s` or no operand, a runtime given no script
 * and no code? A shell's `-c` line is read by {@link linesRunBy}.
 */
function readsScriptOnInput(words: ReadonlyArray<string>, k: number): boolean {
  if (shellScriptsAt(words, k).scripts.length > 0) return false;
  return [true, false].some((oneDash) => scanInterpreter(words, k, oneDash)?.script === "input");
}

/**
 * Does the argv run a shell, after any wrappers, that reads the line it runs
 * on its input (`["sh"]`, `["bash", "-s", "x"]`, `["env", "sh"]`)? A tool
 * that hands such an argv text on its standard input hands it that line.
 */
export function readsShellOnInput(words: ReadonlyArray<string>): boolean {
  if (words.length === 0) return false;
  if (asWritten.readsShellOnInput(words)) return true;
  const { starts, lines } = followWrappers(words, 0);
  const program = starts.at(-1) ?? 0;
  const shell = SHELLS.has(programName(words[program] as string));
  return lines.length === 0 && shell && readsScriptOnInput(words, program);
}

/** The words of a line's commands; see {@link shellProgramWords}. */
export type ShellLineWords = {
  readonly commands: ReadonlyArray<ShellCommandWords>;
  /**
   * Why the reading stopped before it had each of them, when it did: the line
   * nests deeper, or its texts come to more, than is read. A caller that goes
   * by where the words land cannot tell then.
   */
  readonly stopped?: string;
};

/**
 * The simple commands a shell line runs, each with the words that name code
 * it runs and the directories it may run in — at every level a deny reads
 * ({@link MAX_SHELL_NESTING}): the line's own commands, and those of each
 * `sh -c`, `eval`, `env -S` and substitution inside it, which start where the
 * command that runs them does (where the line starts, once that cannot be
 * told). Read as each shell does, and as the text is written.
 */
export function shellProgramWords(line: string, work: ShellWork = { steps: 0 }): ShellLineWords {
  const commands: ShellCommandWords[] = [...asWritten.shellProgramWords(line, work)];
  const state = restrictState(line, work, commands);
  collectLine(line, state);
  // The shells read most lines alike: each command once.
  const once = new Map(commands.map((command) => [JSON.stringify(command), command]));
  const { stopped } = state;
  return { commands: [...once.values()], ...(stopped !== undefined ? { stopped } : {}) };
}

/** How a deny or ask reads a shell line, beyond the line itself. */
export type ShellRestrictReading = {
  /**
   * Each simple command as written, from its program on, and with its
   * quoting taken off; with each text the line gives a variable put in
   * (`x=rm; $x -rf build` is `rm -rf build`), and nothing where it may not be
   * set by then, and bash's brace lists spread (`{rm,-rf,build}`); with the
   * target of each redirection read the same way, with a blank after its
   * operator and without; the command each wrapper runs; and, read the same
   * way, the lines an `eval`, an `env -S`, a shell's `-c` or a substitution
   * runs — {@link MAX_SHELL_NESTING} levels deep. All of it as each shell
   * `sh` may be reads the line. Not all of it where `unknownProgram` is set,
   * since every deny or ask fires then.
   */
  readonly spellings: ReadonlyArray<string>;
  /**
   * Why the program one of its commands runs cannot be told from the text,
   * when it cannot. Every deny or ask then fires, as for a command whose
   * environment is too large to read.
   */
  readonly unknownProgram?: string;
  /**
   * A program named by a variable or an alias the line itself sets, to text
   * this reader could put in (`x=rm; $x -rf build`), when one is. A deny reads
   * it with the text put in; no scoped allow grants it, since the allow would
   * be matched against the variable's name and not the program.
   */
  readonly programSetByLine?: string;
};

/**
 * Read a shell line the way a deny or ask does: see
 * {@link ShellRestrictReading}. A line that is `respelled`, its words put
 * another way than the shell is handed them, is read for what a rule may name
 * in it: the reading goes on past a program that can't be told, and says so
 * only where the text as written does or a limit stopped it.
 */
export function shellRestrictReading(
  line: string,
  work: ShellWork = { steps: 0 },
  respelled = false,
): ShellRestrictReading {
  const written = asWritten.shellRestrictReading(line, work);
  const state = restrictState(line, work, undefined, respelled);
  collectLine(line, state);
  const out = new Set([...written.spellings, ...state.out]);
  out.delete(line);
  out.delete("");
  const unknown = (respelled ? state.stopped : state.unknown) ?? written.unknownProgram;
  const set = state.setByLine ?? written.programSetByLine;
  return {
    spellings: [...out],
    ...(unknown !== undefined ? { unknownProgram: unknown } : {}),
    ...(set !== undefined ? { programSetByLine: set } : {}),
  };
}

/** The spellings alone; see {@link shellRestrictReading}. */
export function shellRestrictSpellings(line: string, work: ShellWork = { steps: 0 }): string[] {
  return [...shellRestrictReading(line, work).spellings];
}

/** The same for the text a line makes and runs (an `eval`, a `sh -c`, an alias), and what reading one costs. */
const READING_BUDGET_CHARS = 131_072;
const READING_CHARS = 128;

/** The most texts one variable is read with. */
const MAX_TEXTS = 64;
/** The most ways the variables of one command are put together: those that name what it runs, and the rest. */
const MAX_READINGS = 64;
const MAX_ARGUMENT_READINGS = 16;
/** How often a line is read while what its variables may hold still grows. */
const MAX_PASSES = 4;
/** The longest `{1..9}` that is spread. */
const MAX_SEQUENCE = 256;
/** Between the words of `$@`, which stay apart inside quotes too. */
const WORD_BREAK = "\u0000";
const BLANKS = new RegExp(`[ \\t\\n${WORD_BREAK}]+`);

/** All the parameters, or a whole list, each a word of its own. */
const EVERY = /@\]?$/;
/** The positional parameters. */
const POSITIONAL = /^[0-9@*]$/;
/** What the shell itself sets, to text this reader does not have: more than a number, as `$#` is. */
const SET_BY_SHELL = /^(?:_|BASH.*|OPTARG|REPLY|MAPFILE|COPROC|FUNCNAME)$/;
/** Expanded when the shell prompts, traces or starts: a substitution in their text runs. */
const PROMPTS: ReadonlyArray<string> = ["PS0", "PS1", "PS2", "PS4", "ENV", "BASH_ENV"];
/** What `<(…)` and `>(…)` are to a word that holds one: the path of a file the shell opens. */
const PROCESS = "a process substitution";
/** A path that is a descriptor the shell already has open. */
const DESCRIPTOR_PATH = /(?:^|\/)(?:stdin|fd\/+[0-9]+)$/;
/** The same from `/dev/fd` itself. */
const DESCRIPTOR_NAME = /^(?:\.\/+)*[0-9]+$/;

/** Names the file a shell runs first. */
const STARTS_SHELL: ReadonlySet<string> = new Set(["ENV", "BASH_ENV"]);
const FROM_PROCESS = "a shell reading the commands it runs from a process substitution";
const TOO_LONG = "a line whose variables expand past what is read";
/** The limits on what is read. */
const LIMITS: ReadonlySet<string> = new Set([
  TOO_LONG,
  TOO_DEEP,
  TOO_MANY_STARTS,
  TOO_MANY_WRAPPERS,
]);
/** The tables bash looks a program up in. */
const LOOKUP_TABLE = /^BASH_(?:ALIASES|CMDS)$/;
const BY_ANOTHER_NAME = "a program set by a name the line does not show";

type RestrictState = {
  /** See {@link shellRestrictReading}. */
  readonly respelled: boolean;
  unknown: string | undefined;
  /** The same, where a limit on what is read is the reason: see {@link untold}. */
  stopped: string | undefined;
  setByLine: string | undefined;
  budget: number;
  /**
   * How many characters of text are still read as commands: of what the line
   * makes, and to place words, of every text each time it is met.
   */
  readable: number;
  readonly work: ShellWork;
  readonly out: Set<string>;
  /** Where {@link shellProgramWords} collects each simple command, when it asks. */
  readonly commands?: ShellCommandWords[];
  /**
   * Every text the line gives each variable, wherever it does: a loop, a
   * function or a trap runs a command again after what is written below it,
   * and a subshell or an `&&` may leave the variable as it was. `1` stands
   * for each numbered parameter.
   */
  readonly given: Map<string, Set<string | null>>;
  /**
   * The elements of each list that can be told by their place; `null` for one
   * that cannot. See {@link assignList}.
   */
  readonly lists: Map<string, ReadonlyArray<string> | null>;
  /** The names the line does more with than set one list and use it as a whole or by a plain number. */
  readonly loose: ReadonlySet<string>;
  /** What each alias, and each name `hash -p` sets, stands for. */
  readonly aliases: Map<string, Set<string>>;
  readonly functions: Set<string>;
  /** Variables whose text is expanded again: {@link PROMPTS}, and each `${x@P}`. */
  readonly prompts: Set<string>;
  /** The variables that are all there is to the word of a `${x:-$y}`, by its own text. */
  readonly fills: Map<string, ReadonlyArray<string>>;
  /** The line starts a shell by a name that is not `sh`. */
  namesShell: boolean;
  /** Some of the above grew: the line is read again. */
  changed: boolean;
  /** A shell takes its commands from what the rest of the line hands it. */
  shellOnInput: boolean;
  /** What that may be: a pipe, or one of its here-strings. */
  piped: boolean;
  readonly hereStrings: Set<string>;
  /** The line evaluates a name whose subscript bash expands once more. */
  evaluates: boolean;
  /** Each text it gives a variable that holds a substitution: where a name is evaluated, it runs. */
  readonly held: Set<string>;
  /** Each text read in this pass. */
  readonly seen: Set<string>;
};

/** Text read inside a line, and what it is read with. */
type Inner = {
  readonly line: string;
  readonly as: "commands" | "text";
  /** A substitution already read with the line: its commands. */
  readonly list?: ReadList;
  /** Read at the level of the line it stands in. */
  readonly inline?: true;
  /** Its variables are put in before it runs. */
  readonly filled?: true;
  /** It follows a quote or a bracket that is never closed. */
  readonly unclosed?: true;
  /** Text a variable, an alias or a wrapper of the line makes: read from the budget. */
  readonly made?: true;
  readonly dialects: ReadonlyArray<ShellDialect>;
  readonly known: Known;
  readonly dirs: () => DirSet;
  readonly isSet: IsSet;
  /** What it starts with is the text of these aliases, each up to the place given. */
  readonly opened?: Opened;
};

/**
 * The aliases whose own text a line starts with, and where the text of each
 * ends: no shell opens an alias again inside it.
 */
type Opened = ReadonlyMap<string, number>;

/** One word of a command as its program gets it. */
type Field = {
  text: string;
  /** Which word of the command it comes from. */
  readonly word: number;
  /** Why only a run could tell its text. */
  run?: string;
  /** A variable the line sets from something unreadable, or a positional parameter, is in it. */
  unresolved?: true;
  /** A variable's text was put in. */
  put?: true;
  /** A variable outside quotes is in it. */
  splits?: true;
  /** One of those is text the line gives, and an IFS it sets may split that elsewhere than at blanks. */
  divided?: true;
  /** The shell expands it as a pathname pattern. */
  pattern?: true;
};

/** The text one reading gives a variable; `undefined` for one left as written. */
type Pick = (name: string) => string | null | undefined;

function restrictState(
  line: string,
  work: ShellWork,
  commands?: ShellCommandWords[],
  respelled = false,
): RestrictState {
  return {
    respelled,
    work,
    unknown: undefined,
    stopped: undefined,
    setByLine: undefined,
    budget: 0,
    readable: 0,
    out: new Set(),
    given: new Map([["SHELL", new Set(["sh"])]]),
    lists: new Map(),
    loose: looseNames(line),
    aliases: new Map(),
    functions: new Set(),
    prompts: new Set(PROMPTS),
    fills: new Map(),
    namesShell: false,
    changed: false,
    shellOnInput: false,
    piped: false,
    hereStrings: new Set(),
    evaluates: false,
    held: new Set(),
    seen: new Set(),
    ...(commands !== undefined ? { commands } : {}),
  };
}

function expansionBudget(line: string): number {
  return Math.max(EXPANSION_BUDGET_CHARS, 4 * line.length);
}

/**
 * Room for a line of nothing but short `eval`s, however many; and to place
 * words, for texts in one another, each read in the four ways of the shells,
 * two levels deep.
 */
function readingBudget(line: string, places: boolean): number {
  return Math.max(READING_BUDGET_CHARS, (places ? 16 : 32) * line.length);
}

/** A list set or used in a way its elements are told in, and any other word a name may be. */
const LIST_USE = /\$\{\w+(?:\[(?:[@*0]|[1-9][0-9]{0,8})\])?\}|\$\w+|(\w+)=\(|(\w+)/g;

/**
 * Every name `line` holds in some other way than as the one `x=(…)` that sets
 * it and as `$x`, `${x}`, `${x[@]}`, `${x[*]}` or `${x[2]}`.
 */
function looseNames(line: string): Set<string> {
  const loose = new Set<string>();
  const lists = new Set<string>();
  for (const [, list, other] of line.matchAll(LIST_USE)) {
    if (other !== undefined) loose.add(other);
    if (list === undefined) continue;
    if (lists.has(list)) loose.add(list);
    lists.add(list);
  }
  return loose;
}

/** Every deny and every ask fires already: for a respelled line, once a limit stopped its reading. */
const settled = ({ respelled, stopped, unknown }: RestrictState): boolean =>
  (respelled ? stopped : unknown) !== undefined;

/** What the line runs cannot be told; where a limit is why, what is past it is not read. */
function untold(state: RestrictState, why: string = TOO_LONG): void {
  state.unknown ??= why;
  if (LIMITS.has(why)) state.stopped ??= why;
}

/** Add `item` to `set`, and say so when it is new. */
function grow<T>(set: Set<T>, item: T, state: RestrictState): void {
  if (set.has(item)) return;
  set.add(item);
  state.changed = true;
}

/** Add `text` to what `name` may hold: anything (`null`), past {@link MAX_TEXTS}. */
function give(name: string, text: string | null, state: RestrictState): void {
  if (LOOKUP_TABLE.test(name)) state.unknown ??= BY_ANOTHER_NAME;
  const texts = state.given.get(name) ?? new Set();
  state.given.set(name, texts);
  if (text !== null && SUBSTITUTES.test(text)) state.held.add(text);
  grow(texts, texts.size < MAX_TEXTS ? text : null, state);
}

/** The words a function, a `set --` or a shell's `-c` line is given as `$1`, `$2`, …. */
function givePositional(words: ReadonlyArray<string>, state: RestrictState): void {
  for (const [i, word] of words.slice(0, MAX_TEXTS).entries()) {
    give("1", word, state);
    give("@", words.slice(i).join(WORD_BREAK), state);
  }
  lack(words.length, state);
}

/** A function or a line is run with only `n` words: `$1` and the like past them come to nothing. */
function lack(n: number, state: RestrictState): void {
  for (let k = n + 1; k <= 9; k++) give(`lacks ${k}`, "", state);
  if (n === 0) give("lacks @", "", state);
}

/**
 * The fields `words` become: each variable's text put in, split at its
 * blanks outside quotes, and a word that comes to nothing left out. `whole`
 * for a value or a target, which is never split.
 */
function expandWords(
  words: ReadonlyArray<ReadonlyArray<WordPart>>,
  pick: Pick,
  state: RestrictState,
  whole = false,
): Field[] {
  const out: Field[] = [];
  for (const [word, parts] of words.entries()) {
    let field: Field = { text: "", word };
    // Something in it makes it a word, even an empty one.
    let is = whole;
    let unquoted = "";
    const end = (): void => {
      if (/[*?]/.test(unquoted) || (unquoted.includes("[") && field.text.includes("]"))) {
        field.pattern = true;
      }
      if (is) out.push(field);
      field = { text: "", word };
      is = false;
      unquoted = "";
    };
    for (const [p, part] of parts.entries()) {
      // The quotes of a `"$@"` are no word where there is nothing in it.
      const next = parts[p + 1];
      if (part.quoted && part.text === "" && next?.quoted && EVERY.test(next.name ?? "")) continue;
      let text = part.name === undefined ? undefined : pick(part.name);
      if (part.name !== undefined && !part.quoted) field.splits = true;
      if (typeof text === "string" && text.length > state.budget) {
        untold(state);
        text = null;
      }
      if (typeof text !== "string") {
        field.text += part.text;
        is ||= part.quoted || part.text !== "";
        if (part.run !== undefined) field.run ??= part.run;
        if (text === null) field.unresolved = true;
        if (!part.quoted && part.name === undefined && part.run === undefined) {
          unquoted += part.text;
        }
        continue;
      }
      state.budget -= text.length;
      state.work.steps += text.length;
      const divided = !part.quoted && !whole && dividedByLine(text, state);
      const pieces = text.split(part.quoted || whole ? WORD_BREAK : BLANKS);
      for (const [i, piece] of pieces.entries()) {
        if (i > 0 && whole) field.text += " ";
        else if (i > 0) end();
        field.text += piece;
        field.put = true;
        if (divided) field.divided = true;
        if (part.quoted ? text !== "" || !EVERY.test(part.name as string) : piece !== "") is = true;
        if (!part.quoted) {
          field.splits = true;
          unquoted += piece;
        }
      }
    }
    end();
  }
  return out;
}

/** The most characters of an IFS that are looked for in a text. */
const MAX_SEPARATORS = 64;
/** The IFS a shell starts with, as a line names it to keep it (`old=$IFS`), and blanks: read as such already. */
const SPLITS_AT_BLANKS = /\$\{?IFS\}?|[ \t\n]/g;
/** What dash has for `$'\n'`: the letters. Nobody means those to split a word. */
const ESCAPES_AS_LETTERS = /^\$.*\\/;

/**
 * A substitution as an IFS is often set with (`$(printf '\n\t')`,
 * `$(echo -en "\n\b")`): quoted escapes that every shell reads alike, and no
 * other text.
 */
const PRINTS_ESCAPES =
  /^(?:\$\(|`)[ \t]*(?:printf|echo[ \t]+(-e|-en|-ne))[ \t]+(["'])((?:\\[abfnrtv])+)\2[ \t]*(?:\)|`)$/;
const ESCAPED = new Map(
  Object.entries({ a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" }),
);

/** What such a substitution prints; `null` for any other text, and once the line defines its command anew. */
function printedEscapes(text: string, { functions, aliases }: RestrictState): string | null {
  const [found, option = "", , escapes = ""] = PRINTS_ESCAPES.exec(text) ?? [];
  const command = option === "" ? "printf" : "echo";
  if (found === undefined || functions.has(command) || aliases.has(command)) return null;
  // The echo of some shells knows no option, as `sh`, and prints it too.
  return option + escapes.replace(/\\(.)/g, (_, letter: string) => ESCAPED.get(letter) ?? "");
}

/** May an IFS the line sets split `text` elsewhere than at its blanks? */
function dividedByLine(text: string, { given, work }: RestrictState): boolean {
  const all = [...(given.get("IFS") ?? [])];
  if (all.reduce((sum, ifs) => sum + (ifs?.length ?? 0), 0) > MAX_SEPARATORS) return true;
  return all.some((ifs) => {
    work.steps += text.length;
    if (ifs === null) return /[^\w \t\n]/.test(text);
    const letters = ESCAPES_AS_LETTERS.test(ifs);
    const set = (letters ? ifs.replace(/^\$|\\\w+/g, "") : ifs).replace(SPLITS_AT_BLANKS, "");
    return [...set].some((separator) => text.includes(separator));
  });
}

/**
 * Bash spreads an unquoted `pre{a,b}post` into `prea preb`, lists inside
 * lists and `{1..3}` too, before it puts a variable in. Each word it
 * becomes, or `undefined` when nothing in it is spread.
 */
function spreadBraces(
  parts: ReadonlyArray<WordPart>,
  state: RestrictState,
): ReadonlyArray<ReadonlyArray<WordPart>> | undefined {
  if (!parts.some((p) => !p.quoted && !p.name && !p.run && p.text.includes("{"))) return undefined;
  // Each brace and comma on its own, and where each list closes.
  const units: WordPart[] = parts.flatMap((p) =>
    p.quoted || p.name !== undefined || p.run !== undefined
      ? [p]
      : (p.text.match(/[{},]|[^{},]+/g) ?? []).map((text) => ({ text, quoted: false })),
  );
  const is = (i: number, c: string): boolean => units[i]?.text === c && !units[i]?.quoted;
  const closes = new Map<number, { readonly at: number; readonly commas: number[] }>();
  const open: Array<{ readonly at: number; readonly commas: number[] }> = [];
  for (let i = 0; i < units.length; i++) {
    if (is(i, "{")) open.push({ at: i, commas: [] });
    else if (is(i, ",")) open.at(-1)?.commas.push(i);
    else if (is(i, "}")) {
      const list = open.pop();
      if (list !== undefined) closes.set(list.at, { at: i, commas: list.commas });
    }
  }
  let spread = false;
  const read = (from: number, to: number, depth: number): WordPart[][] => {
    let words: WordPart[][] = [[]];
    for (let i = from; i < to; i++) {
      const close = is(i, "{") && depth < MAX_READINGS ? closes.get(i) : undefined;
      let items: WordPart[][] = [[units[i] as WordPart]];
      if (close !== undefined) {
        const inner = units.slice(i + 1, close.at);
        const sequence = inner.length === 1 ? sequenceOf(inner[0] as WordPart) : undefined;
        if (close.commas.length > 0) {
          const ends = [i, ...close.commas, close.at];
          items = ends.slice(1).flatMap((end, k) => read((ends[k] as number) + 1, end, depth + 1));
          spread = true;
          i = close.at;
        } else if (sequence !== undefined) {
          items = sequence.map((text) => [{ text, quoted: false }]);
          spread = true;
          i = close.at;
        }
      }
      if (items.length === 1) {
        for (const word of words) word.push(...(items[0] as WordPart[]));
        continue;
      }
      state.budget -= words.length * items.length * (i - from);
      if (state.budget < 0) {
        untold(state);
        return words;
      }
      words = words.flatMap((word) => items.map((item) => [...word, ...item]));
    }
    state.work.steps += to - from;
    return words;
  };
  const words = read(0, units.length, 0);
  return spread ? words : undefined;
}

/** The members of `{a..e}`, `{1..9}` or `{1..9..2}`, from what stands between its braces. */
function sequenceOf(inner: WordPart): string[] | undefined {
  if (inner.quoted) return undefined;
  const m =
    /^(?:([A-Za-z])\.\.([A-Za-z])|(-?[0-9]{1,9})\.\.(-?[0-9]{1,9}))(?:\.\.(-?[0-9]{1,9}))?$/.exec(
      inner.text,
    );
  if (m === null) return undefined;
  const letters = m[1] !== undefined;
  const from = letters ? (m[1] as string).charCodeAt(0) : Number(m[3]);
  const to = letters ? (m[2] as string).charCodeAt(0) : Number(m[4]);
  const step = Math.abs(Number(m[5] ?? 1)) || 1;
  if (Math.abs(to - from) / step > MAX_SEQUENCE) return undefined;
  const out: string[] = [];
  for (let k = 0; k <= Math.abs(to - from); k += step) {
    const n = to >= from ? from + k : from - k;
    out.push(letters ? String.fromCharCode(n) : String(n));
  }
  return out;
}

/**
 * Why the program a command runs cannot be told from its text, if it cannot.
 * `source` is the word as written: a substitution in it counts, quoted or not.
 */
function unknownProgram(
  field: Field,
  source: string,
  known: Known,
  state: RestrictState,
): string | undefined {
  if (field.run?.endsWith("substitution")) return `a program named by ${field.run}`;
  if (source.includes("$(") || source.includes("`")) {
    return "a program named by a command substitution";
  }
  if (field.unresolved) {
    return "a program named by a variable the line sets from something it cannot read";
  }
  if (field.run !== undefined) return `a program named by ${field.run}`;
  if (field.splits && state.given.has("IFS")) {
    return "a program named by a variable split on an IFS the line sets";
  }
  // To a shell with no arrays `a[0]=1` is one, of files with a `=` in their path.
  if (field.pattern && !ASSIGNMENT.test(source)) return "a program named by a pathname pattern";
  return undefined;
}

/** A substitution, and a parameter expansion that does more than name a variable. */
const SUBSTITUTES = /\$\(|`/;
/** `$name` and `${name}`, for a variable or a special parameter. */
const REFERENCES = /\$\{?([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/g;
/** Has the line surely set a variable by the time a command runs? */
type IsSet = (name: string) => boolean;

const NEVER_SET: IsSet = () => false;
/** In a function, or the line of a `sh -c`, `$1` is what the call gives. */
const setByCall = (name: string): boolean => name.length === 1 && "123456789@*".includes(name);

/** Commands that run together or not at all: a body, a `then`, what follows an `&&`. */
type Block = {
  readonly outer: Block | undefined;
  readonly kind: "whole" | "loop" | "case" | "function" | "part" | "chain" | "other";
  /** What the statement being read has set in it. */
  recent: Array<{ dropped: boolean }>;
};

/**
 * Follows which variables a list of commands has surely set: by an assignment
 * before the command, in the same body or one around it, that no `&&`, `||`,
 * pipe or `&` may have skipped or kept in a shell of its own.
 */
function followSet(outer: IsSet): {
  next(before: string, opened: ReadonlyArray<string>, head: string): void;
  set(name: string, inFunction?: boolean): void;
  isSet(): IsSet;
} {
  type Entry = { readonly block: Block; readonly from: number; dropped: boolean };
  const entries = new Map<string, Entry[]>();
  let block: Block = { outer: undefined, kind: "whole", recent: [] };
  let now = 0;
  // What the next `{` or `(` opens is a function's body.
  let defines = false;
  let last = "";
  const push = (kind: Block["kind"]): void => {
    block = { outer: block, kind, recent: [] };
  };
  const pop = (...kinds: ReadonlyArray<Block["kind"]>): void => {
    if (block.outer !== undefined && kinds.includes(block.kind)) block = block.outer;
  };
  const part = (): void => {
    pop("chain", "other");
    pop("part");
    push("part");
  };
  const read = (token: string): void => {
    // After an operator the line may go on in the next one.
    if (token.startsWith("#") || (token === "\n" && /^(?:&&|\|)/.test(last))) return;
    if (token === "&&") {
      pop("other");
      if (block.kind !== "chain") push("chain");
    } else if (token.startsWith("|") || token === "&") {
      pop("chain", "other");
      if (token !== "||") for (const entry of block.recent) entry.dropped = true;
      if (token !== "&") push("other");
    } else if (token === ";" || token === "\n") {
      pop("chain", "other");
      block.recent = [];
    } else if (token === ";;" || token === ";&" || token === ";;&") {
      pop("chain", "other");
      pop("part");
    } else if (token === "(" || token === "{") {
      if (token === "{" && block.kind === "loop") push("part");
      else if (token === "{" || block.kind !== "case") push(defines ? "function" : "whole");
    } else if (token === "if" || token === "while" || token === "until") push("whole");
    else if (token === "for" || token === "select") push("loop");
    else if (token === "case") push("case");
    else if (["then", "else", "elif", "do"].includes(token)) part();
    else if (token === ")" && (block.kind === "case" || block.outer?.kind === "case")) part();
    else if ([")", "}", "fi", "done", "esac"].includes(token)) {
      pop("chain", "other");
      pop("part");
      pop("whole", "loop", "case", "function");
    }
    defines =
      token === "function" ||
      (last === "(" && token === ")") ||
      (defines && /^[^;&|({]/.test(token));
    last = token;
  };
  const within = (from: Block, target: Block): boolean => {
    let at: Block | undefined = from;
    for (let depth = 0; at !== undefined && depth < MAX_READINGS; depth++, at = at.outer) {
      if (at === target) return true;
    }
    return false;
  };
  const at = (block: Block, now: number): IsSet => {
    return (name) =>
      outer(name) ||
      (setByCall(name) && inFunction(block)) ||
      (entries.get(name) ?? [])
        .slice(-MAX_TEXTS)
        .some((e) => !e.dropped && e.from < now && within(block, e.block));
  };
  const inFunction = (from: Block): boolean => {
    let at: Block | undefined = from;
    for (let depth = 0; at !== undefined && depth < MAX_READINGS; depth++, at = at.outer) {
      if (at.kind === "function") return true;
    }
    return false;
  };
  return {
    next(before, opened, head) {
      now++;
      const text = before.replace(/\\\n/g, "");
      for (const [token] of text.matchAll(/#[^\n]*|&&|\|\||\|&?|;;?&?|&|\n|[()]|[^\s;&|()#]+/g))
        read(token);
      for (const token of opened) read(token);
      if (HEADS.has(head)) read(head);
      last = "";
    },
    set(name, only = false) {
      if (only && !inFunction(block)) return;
      const own = entries.get(name) ?? [];
      entries.set(name, own);
      if (at(block, now)(name)) return;
      const entry = { block, from: now, dropped: false };
      own.push(entry);
      block.recent.push(entry);
    },
    isSet: () => at(block, now),
  };
}
const HEADS: ReadonlySet<string> = new Set(["for", "select", "case"]);

/**
 * Follows where the commands of one list run: each from every directory the
 * ones before it may leave it in.
 */
function followDirs(start: DirSet): {
  /** The directories the next command may run in; `before` is what joins it to the last. */
  next(before: string): DirSet;
  /** It ran with these words: where it moves the ones after it. */
  ran(
    values: ReadonlyArray<string>,
    program: number,
    isPattern: (index: number) => boolean,
    known: Known,
    before: string,
  ): void;
  /** Every directory a command of the list may run in, and so what stands inside one. */
  everywhere(): DirSet;
  /** One of them changes directory: in a loop or a function, where any of them runs cannot be told. */
  changes(): boolean;
} {
  let here: DirSet = start;
  // Where the next command runs when only `&&` joins it to the one
  // before (that one succeeded), and everywhere a command may run by now.
  let current: DirSet = start;
  let all: DirSet = start;
  let level: DirSet = [];
  let orSeen = false;
  let physicalCd = false;
  let changes = false;
  return {
    next(before) {
      if (before.includes("||")) orSeen = true;
      here = onlyAnd(before) && !orSeen ? current : all;
      level = unionDirs(level, here);
      current = here;
      return here;
    },
    ran(values, program, isPattern, known, before) {
      const name = builtinName(values[program] as string);
      if (CHANGES_DIRECTORY.has(name)) {
        changes = true;
        const change = directoryChange(values, program, isPattern, known, physicalCd);
        if (change === undefined) {
          current = undefined;
          all = undefined;
        } else if (change !== null) {
          const moved = movedDirs(here, change.dir, change.physical);
          all = unionDirs(all, moved);
          current = NEGATED.test(before) ? all : moved;
        }
      } else if (name === "set") {
        for (const [j, arg] of values.slice(program + 1).entries()) {
          const next = values[program + 2 + j];
          if (/^-[A-Za-z]*P/.test(arg) || (arg === "-o" && next === "physical")) physicalCd = true;
          if (/^\+[A-Za-z]*P/.test(arg) || (arg === "+o" && next === "physical")) {
            physicalCd = false;
          }
        }
      } else if (name === "eval" && evalMayChangeDirectory(values.slice(program + 1).join(" "))) {
        changes = true;
        current = undefined;
        all = undefined;
      }
    },
    everywhere: () => level,
    changes: () => changes,
  };
}

/** Every name these refer to. */
function namesIn(parts: ReadonlyArray<WordPart>): string[] {
  return parts.flatMap((p) => (p.name !== undefined ? [p.name] : []));
}

/** Where one command is read: its line, the level, and what the line has set by then. */
type Place = {
  readonly line: string;
  readonly dialects: ReadonlyArray<ShellDialect>;
  readonly known: Known;
  readonly dirs: DirSet;
  readonly state: RestrictState;
  readonly isSet: IsSet;
  /** The command names a function it defines. */
  readonly defines: boolean;
  /** This command sets a variable, for every command after it; `local` does in a function only. */
  readonly sets: (name: string, inFunction?: boolean) => void;
  /** Read text this command runs. */
  readonly runs: (
    line: string,
    as?: Inner["as"],
    dialects?: ReadonlyArray<ShellDialect>,
    dirs?: DirSet,
    isSet?: IsSet,
    opened?: Opened,
  ) => void;
  /** See {@link Inner.opened}. */
  readonly opened?: Opened;
};

/** A redirection a shell may not be able to make: the command it stands with then does not run. */
function mayFail(token: ReadToken): boolean {
  if (!token.redirect || token.target === undefined || token.op.startsWith("<<")) return false;
  const file = token.target.parts.map((p) => p.text).join("");
  return !(file === "/dev/null" || (token.op.endsWith("&") && /^[012]$/.test(file)));
}

/** One of the command's redirections may fail: then it does not run, and sets nothing. */
function mayNotRun(tokens: ReadonlyArray<ReadToken>, work: ShellWork): boolean {
  work.steps += tokens.length;
  return tokens.some(mayFail);
}

/** One reading of a command: its fields, and which of them is the program it ends up running. */
type CommandReading = {
  readonly fields: ReadonlyArray<Field>;
  readonly values: ReadonlyArray<string>;
  readonly followed: Followed;
  readonly program: number;
  readonly stdinScript?: string;
};

/**
 * Read a simple command from `tokens[0]` on, each variable first with the
 * text the line has given it by then, and then with every other text it may
 * hold when the command runs. Returns the first reading.
 */
function readCommand(tokens: ReadonlyArray<ReadToken>, place: Place): CommandReading | undefined {
  const { known, state } = place;
  const words = tokens.filter((t): t is ShellWord => !t.redirect);
  let first = words.findIndex((w) => w.assigns === undefined);
  if (first === -1) first = words.length;
  const set = words.slice(0, first);
  const own = words.slice(first).map((w) => w.parts);
  const spread = place.dialects.some((d) => d.bash)
    ? own.map((parts) => spreadBraces(parts, state))
    : [];
  const spreadOwn = spread.some((s) => s !== undefined)
    ? own.flatMap((parts, i) => spread[i] ?? [parts])
    : undefined;
  // A substitution alone in a word, outside quotes, may come to no word at all.
  const lasting = own.filter(
    ([part, more]) => part?.quoted || more !== undefined || part?.run !== "a command substitution",
  );
  const soFar: Pick = (name) => {
    if (name.endsWith("]")) return elementOf(name, place);
    if (known.has(name)) return known.get(name);
    return POSITIONAL.test(name) || SET_BY_SHELL.test(name) ? null : undefined;
  };
  const fails = mayNotRun(tokens, state.work);
  const ownIfs = first < words.length && !sharesVariables(words[first] as ShellWord, state);
  const read = (pick: Pick, now: boolean): CommandReading | undefined => {
    for (const word of set) {
      // `IFS= read x` splits what that one command reads, and nothing the line puts in.
      if (ownIfs && word.assigns?.name === "IFS") continue;
      assignWord(word, pick, now && first === words.length, place);
      if (now && !fails && first === words.length) {
        const { name, append } = word.assigns as NonNullable<ShellWord["assigns"]>;
        // To a shell with no `+=` it is a program.
        if (!append || place.dialects.every((d) => d.bash)) place.sets(name);
      }
      // A name that goes on in the next line is no assignment as written.
      if (!ASSIGNMENT.test(place.line.slice(word.start, word.end))) {
        state.setByLine ??= "a variable set over two lines";
      }
    }
    const reading = readFields(tokens, words, first, own, pick, now, place);
    if (spreadOwn !== undefined) {
      readFields(tokens, words, first, spreadOwn, pick, false, place);
    }
    if (lasting.length < own.length) readFields(tokens, words, first, lasting, pick, false, place);
    return reading;
  };
  const reading = read(soFar, true);
  // Once every deny and ask fires there is nothing more to find.
  if (state.commands !== undefined || settled(state)) return reading;

  // The variables that say what runs: all of them where it runs a line.
  const { followed, program, fields } = reading ?? {};
  let deciding =
    reading && !followed?.lines.length ? (fields?.[program as number]?.word ?? 0) : own.length;
  // One that may come to nothing, or to a wrapper, leaves what runs to the word after it.
  const passing = new Map<string, boolean>();
  const passes = (name: string): boolean => {
    let told = passing.get(name);
    if (told === undefined) {
      told = [soFar(name), ...otherTexts(name, soFar(name), place)].some((text) => {
        state.work.steps += text?.length ?? 0;
        const given = text?.trim().split(BLANKS) ?? [];
        return given[0] === "" || followWrappers([...given, "x"], 0).starts.length > 0;
      });
      passing.set(name, told);
    }
    return told;
  };
  while (own[deciding]?.every((p) => p.name !== undefined && !p.quoted && passes(p.name))) {
    deciding++;
  }
  const naming = [
    ...set.flatMap((w) => namesIn(w.parts)),
    ...own.slice(0, deciding + 1).flatMap(namesIn),
  ];
  const targets = tokens.flatMap((t) => (t.redirect && t.target ? namesIn(t.target.parts) : []));
  const others = [...own.flatMap(namesIn), ...targets];
  let picks: Array<ReadonlyMap<string, string | null>> = [new Map()];
  const alone: Array<ReadonlyMap<string, string | null>> = [];
  const tried = new Set<string>();
  const empty = new Map<string, string | null>();
  for (const [i, name] of [...naming, ...others].entries()) {
    if (tried.has(name)) continue;
    tried.add(name);
    const decides = i < naming.length;
    const texts = otherTexts(name, soFar(name), place).filter((t) => decides || t !== null);
    if (texts.length === 0) continue;
    if (texts.includes("")) empty.set(name, "");
    const limit = decides ? MAX_READINGS : MAX_ARGUMENT_READINGS;
    if (picks.length * (texts.length + 1) <= limit) {
      picks = picks.flatMap((p) => [p, ...texts.map((t) => new Map([...p, [name, t]]))]);
    } else if (decides) {
      untold(state);
    } else if (alone.length < MAX_READINGS) {
      alone.push(...texts.map((t) => new Map([[name, t]])));
    }
  }
  // Where not every combination is read, the one with all of them empty is.
  if (alone.length > 0 && empty.size > 1) alone.push(empty);
  for (const picked of [...picks.slice(1), ...alone]) {
    read((name) => (picked.has(name) ? picked.get(name) : soFar(name)), false);
  }
  return reading;
}

/** Builtins the variables in front of them outlive, or that run text of the line with them. */
const SHARES_VARIABLES: ReadonlySet<string> = new Set([
  ":",
  ".",
  "source",
  "eval",
  "exec",
  "export",
  "readonly",
  "local",
  "return",
  "set",
  "shift",
  "times",
  "trap",
  "unset",
  "break",
  "continue",
  "exit",
  "command",
  "builtin",
]);

/** May the variables in front of `program` be read by more of the line than that one command? */
function sharesVariables({ parts }: ShellWord, { functions, aliases }: RestrictState): boolean {
  const name = parts.map((p) => p.text).join("");
  return (
    parts.some((p) => p.name !== undefined || p.run !== undefined) ||
    SHARES_VARIABLES.has(name) ||
    functions.has(name) ||
    aliases.has(name)
  );
}

/**
 * What else a variable may hold than `text`: what the line gives it anywhere,
 * and nothing where it may not be set.
 */
function otherTexts(
  name: string,
  text: string | null | undefined,
  { state, isSet }: Place,
): Array<string | null> {
  const shared = /^[1-9]$/.test(name) ? "1" : name === "*" ? "@" : name;
  const given = state.given.get(shared);
  // `$!` and `$-` may be empty from the start, as `$1` and `$@` may.
  if (given === undefined && !/^[1-9@*!-]$/.test(name)) return [];
  // `${x:-y}` and `${x:=y}` come to nothing only where `y` does.
  const fills = state.fills.get(name);
  const filled =
    /^\$\{[A-Za-z0-9_]+:[-=]/.test(name) &&
    !given?.has("") &&
    (fills === undefined || fills.some((n) => isSet(n) || !state.given.has(n)));
  const lacks = state.given.has(`lacks ${name === "*" ? "@" : name}`);
  const nothing = !filled && (!isSet(name) || lacks) ? [""] : [];
  return [...new Set([...(given ?? []), ...nothing])].filter((t) => t !== text);
}

/** Record what `name=value` sets, wherever it stands. `now`: from here on, in this shell. */
function assign(name: string, text: string | null, now: boolean, place: Place): void {
  if (now) place.known.set(name, text);
  give(name, text, place.state);
  // A name only a run could tell may be that of any list: see `listOf`.
  if (/[$`]/.test(name)) give("$", null, place.state);
  if (text === null) return;
  if (place.state.prompts.has(name)) {
    // Read when the shell prompts, traces or starts, and by another shell too.
    place.runs(text, "text", ALL_DIALECTS, undefined, NEVER_SET);
    if (DESCRIPTOR_PATH.test(text)) place.state.shellOnInput = true;
  }
  if (name === "PROMPT_COMMAND") place.runs(text);
}

/** Does the word of a `${x:-word}` name the variable `name`? */
function refersIn(expansion: string, name: string): boolean {
  return [...expansion.slice(2).matchAll(REFERENCES)].some((ref) => ref[1] === name);
}

/** What stands outside quotes in an element that is one plain word, and no `[n]=`. */
const PLAIN = /^[\w./:,=%+@^-]*$/;

/**
 * What `name=(…)` gives a variable. Its elements are told by their place while
 * it is the one list the line gives that name, each is written out as a plain
 * word, and nothing else in the line may change it; `$name` is the first.
 * What any other list holds only a run could tell.
 */
function assignList(word: ShellWord, now: boolean, place: Place): void {
  const { name } = word.assigns as NonNullable<ShellWord["assigns"]>;
  const { lists, loose } = place.state;
  const parts = (word.elements as ReadonlyArray<ShellWord>).map((element) => element.parts);
  const plain = (p: WordPart): boolean =>
    p.name === undefined && p.run === undefined && (p.quoted || PLAIN.test(p.text));
  const told = !loose.has(name) && parts.every((element) => element.every(plain));
  lists.set(name, told ? parts.map((element) => element.map((p) => p.text).join("")) : null);
  const list = listOf(name, place.state);
  assign(name, list === undefined ? null : (list[0] ?? ""), now, place);
}

/** The elements of the list `name`, while the line surely gives the variable nothing else. */
function listOf(name: string, { lists, given }: RestrictState): ReadonlyArray<string> | undefined {
  const list = given.has("$") ? undefined : (lists.get(name) ?? undefined);
  const texts = [...(given.get(name) ?? [])];
  return texts.every((text) => text === (list?.[0] ?? "")) ? list : undefined;
}

/** The text of `x[@]`, `x[*]` or `x[2]`, where it can be told when a command runs. */
function elementOf(element: string, { state, isSet }: Place): string | undefined {
  const [name = "", at] = element.slice(0, -1).split("[");
  const list = isSet(name) ? listOf(name, state) : undefined;
  if (at === "@") return list && joined(list, WORD_BREAK, state);
  if (at === "*") return state.given.has("IFS") ? undefined : list && joined(list, " ", state);
  return list && (list[Number(at)] ?? "");
}

/** A list as one text, joined once however often the line uses it. */
const joinedLists = new WeakMap<ReadonlyArray<string>, Map<string, string>>();
function joined(list: ReadonlyArray<string>, by: string, { work }: RestrictState): string {
  const texts = joinedLists.get(list) ?? new Map<string, string>();
  joinedLists.set(list, texts);
  let text = texts.get(by);
  if (text === undefined) {
    text = list.join(by);
    work.steps += text.length;
    texts.set(by, text);
  }
  return text;
}

function assignWord(word: ShellWord, pick: Pick, now: boolean, place: Place): void {
  const { name, append, from } = word.assigns as NonNullable<ShellWord["assigns"]>;
  const { state, known } = place;
  if (word.elements !== undefined) {
    assignList(word, now, place);
    return;
  }
  // `x="$x y"` and `x="${x:+$x }y"` would grow for ever: anything.
  const itself = !now && namesIn(word.parts).some((n) => n === name || refersIn(n, name));
  const [value] = expandWords([word.parts.slice(from)], pick, state, true);
  let read = !itself && !value?.run && !value?.unresolved ? (value?.text ?? "") : null;
  const written = word.parts.slice(from).map((part) => part.text);
  if (name === "IFS") read ??= printedEscapes(written.join(""), state);
  if (append) addTo(name, read, now, place);
  else assign(name, read, now, place);
  if (STARTS_SHELL.has(name) && value?.run === PROCESS) state.unknown ??= FROM_PROCESS;
}

/** What `name+=text` comes to, for each text the variable may hold by then; as a program, anything. */
function addTo(name: string, text: string | null, now: boolean, place: Place): void {
  const { known, state } = place;
  const before = known.has(name) ? known.get(name) : "";
  for (const other of text === null ? [] : otherTexts(name, before, place)) {
    // One it has been added to already would grow for ever.
    if (other !== null && !other.endsWith(text as string)) give(name, other + text, state);
  }
  assign(name, text === null || typeof before !== "string" ? null : before + text, now, place);
  give(name, null, state);
}

/**
 * Whether text that an IFS the line sets divides stands where its words decide
 * what runs: in front of the program, or among the words that say what a
 * program runs in turn — all those of a wrapper with none found behind it, of
 * an `env -S` and of a builtin that runs a line; for a shell or a runtime, its
 * options and the script or the line after them.
 */
function hidesProgram(fields: ReadonlyArray<Field>, program: number): boolean {
  if (!fields.some((field) => field.divided)) return false;
  const values = fields.map((field) => field.text);
  const name = programName(values[program] as string);
  let end = program;
  if (WRAPPERS.has(name) || RUNS_LINE.has(name)) end = fields.length;
  else if (interpreterCodeOptions(name) !== undefined) {
    end = Math.max(...[true, false].map((oneDash) => operandAt(values, program, oneDash) + 1));
  }
  return fields.slice(1, end).some((field, i) => field.divided && i + 1 !== program);
}

/**
 * Where the script or the code of the interpreter at `k` stands, past the last
 * word when it is given none. A word behind an option may be that option's.
 */
function operandAt(words: ReadonlyArray<string>, k: number, oneDash: boolean): number {
  const { operands = [], code } = scanInterpreter(words, k, oneDash) ?? {};
  if (code !== undefined) return code;
  const script = SHELLS.has(programName(words[k] as string))
    ? operands[0]
    : (kernelScriptAt(words, k) ?? operands.find((i) => !words[i - 1]?.startsWith("-")));
  return script ?? words.length;
}

/** A field as a line has it that holds the same word, unless only a run could tell it. */
const spelledField = ({ text, run, unresolved, pattern }: Field): string | undefined =>
  run !== undefined || unresolved || pattern ? undefined : shellLineOf([text]);

/** Read the fields one command's words become. */
function readFields(
  tokens: ReadonlyArray<ReadToken>,
  words: ReadonlyArray<ShellWord>,
  first: number,
  own: ReadonlyArray<ReadonlyArray<WordPart>>,
  pick: Pick,
  now: boolean,
  place: Place,
): CommandReading | undefined {
  const { line, known, state } = place;
  const { out } = state;
  const unspread = own.length === words.length - first;
  const fields = expandWords(own, pick, state);
  const values = fields.map((f) => f.text);
  const end = tokens[tokens.length - 1]?.end ?? 0;
  const targets = tokens.map((t) =>
    t.redirect && t.target !== undefined && (state.commands === undefined || t.op.startsWith("<"))
      ? expandWords([t.target.parts], pick, state, true)[0]
      : undefined,
  );
  for (const [i, t] of tokens.entries()) {
    if (t.redirect && t.op === "<<<") state.hereStrings.add(targets[i]?.text ?? "");
  }
  const followed = followWrappers(values, 0, (at) => spelledField(fields[at] as Field));
  const starts = [0, ...followed.starts];
  if (state.commands === undefined && unspread) {
    spellTargets(tokens, targets, words, first, fields, starts, pick, place);
  }
  if (fields.length === 0) return undefined;
  const program = starts[starts.length - 1] as number;
  const field = fields[program] as Field;
  const from = unspread ? words[first + field.word] : undefined;
  const source = from !== undefined ? line.slice(from.start, from.end) : field.text;
  const why =
    followed.unread ??
    (hidesProgram(fields, program)
      ? "a program behind a variable split on an IFS the line sets"
      : undefined) ??
    unknownProgram(field, source, known, state);
  if (why !== undefined) untold(state, why);
  else if (field.put || (unspread && field.word !== program)) {
    state.setByLine ??= "a program named by a variable the line sets";
  }
  for (const from of starts) {
    const { word } = fields[from] as Field;
    const source = unspread ? words[first + word] : undefined;
    if (now && source !== undefined) out.add(line.slice(source.start, end).trim());
    out.add(values.slice(from).join(" "));
    // And without the files a `<(…)` stands for, which have no name to give.
    const named = fields.slice(from).filter((f) => f.run !== PROCESS);
    if (named.length < values.length - from) out.add(named.map((f) => f.text).join(" "));
    state.work.steps += end - (source ?? (tokens[0] as ReadToken)).start;
    const value = values[from] as string;
    if (state.functions.has(value) && !place.defines) givePositional(values.slice(from + 1), state);
    if (state.aliases.has(value)) {
      state.setByLine ??= "a program named by an alias the line sets";
      const at = source ?? { start: tokens[0]?.start ?? 0, end };
      if (at.start >= (place.opened?.get(value) ?? 0)) unalias(value, at, end, place);
    }
  }
  const name = programName(values[program] as string);
  const shell = SHELLS.has(name);
  for (const [i, value] of values.entries()) {
    if (shell && /^--?(?:rcfile|init-file)$/.test(values[i - 1] as string)) {
      readFile(fields[i] as Field, state);
    }
    if (i === 0 || i >= program) continue;
    const eq = value.indexOf("=");
    if (eq > 0) assign(value.slice(0, eq), value.slice(eq + 1), false, place);
    if (STARTS_SHELL.has(value.slice(0, eq)) && fields[i]?.run === PROCESS) {
      state.unknown ??= FROM_PROCESS;
    }
    if (/^BASH_FUNC_.*=\(\)/.test(value)) {
      // The shell it starts has a function of that name, a builtin's too.
      const handed = value.slice("BASH_FUNC_".length, eq).replace(/(?:%%|\(\))$/, "");
      grow(state.functions, handed, state);
      place.runs(`f ${value.slice(eq + 1)}`, "commands", place.dialects, undefined, NEVER_SET);
    }
  }
  const found = programWords(values);
  for (const run of followed.lines) {
    if (run.shell !== undefined && run.shell !== "sh") state.namesShell = true;
    // The `sh` a `bash -c` or a `dash -c` starts may be any of them again.
    const dialects =
      run.shell === "sh" && state.namesShell
        ? ALL_DIALECTS
        : place.dialects.flatMap((d) => (run.shell ? dialectsNamed(run.shell, d) : [d]));
    // An `eval` runs in this shell; a `sh -c` or an `env -S` where the
    // wrappers before it moved to; a trap, wherever the line is by then.
    const dirs = run.later ? undefined : wrappedDirs(place.dirs, found.chdirs);
    if (run.words !== undefined) {
      give("0", run.words[0] ?? "", state);
      givePositional(run.words.slice(1), state);
    }
    // Another shell has the variables it is handed, and no others.
    // A trap set in a function may run outside it, where `$1` is another.
    const outside: IsSet = (name) => !setByCall(name) && place.isSet(name);
    const other = run.shell ? setByCall : run.written !== undefined ? NEVER_SET : undefined;
    const isSet = other ?? (run.later ? outside : undefined);
    place.runs(run.line, "commands", [...new Set(dialects)], dirs, isSet);
  }
  // `let x` evaluates what `x` holds, and `declare -i x` all it is given.
  const evaluated = (t: string): boolean =>
    t.includes("[") || (t.startsWith("-") && t.includes("i"));
  if (TAKES_NAMES.has(name) && (name === "let" || values.some(evaluated))) {
    state.evaluates = true;
  }
  recordBuiltin(fields, program, now, mayNotRun(tokens, state.work), place);
  const stdinScript =
    followed.lines.length === 0 ? readInput(tokens, targets, fields, program, place) : undefined;
  return {
    fields,
    values,
    followed,
    program,
    ...(stdinScript !== undefined ? { stdinScript } : {}),
  };
}

/** A shell reads its commands from `file`: one a `<(…)` stands for, or its own input. */
function readFile(file: Field, state: RestrictState): void {
  if (file.run === PROCESS) state.unknown ??= FROM_PROCESS;
  if (DESCRIPTOR_PATH.test(file.text) || DESCRIPTOR_NAME.test(file.text)) {
    state.shellOnInput = true;
  }
}

/**
 * A shell (or a runtime) given no script reads one on its input: from a file
 * (`sh < x.sh`), which is returned; a here-string (`sh <<< "rm x"`); a
 * here-document (read with the line); or whatever the rest of the line hands
 * it, which is settled once the whole line is read.
 */
function readInput(
  tokens: ReadonlyArray<ReadToken>,
  targets: ReadonlyArray<Field | undefined>,
  fields: ReadonlyArray<Field>,
  program: number,
  place: Place,
): string | undefined {
  const { state } = place;
  const values = fields.map((f) => f.text);
  const name = programName(values[program] as string);
  const shell = SHELLS.has(name) || name === "." || name === "source";
  const scanned = scanInterpreter(values, program);
  if (scanned === undefined) return undefined;
  const script = scanned.script === "operand" ? fields[scanned.operands[0] as number] : undefined;
  if (shell && script !== undefined) readFile(script, state);
  if (shell && !SHELLS.has(name) && DESCRIPTOR_PATH.test(script?.text ?? "")) {
    state.unknown ??= "commands this shell reads on its input";
  }
  if (!readsScriptOnInput(values, program)) return undefined;
  for (const t of tokens) {
    if (!shell || !t.redirect || t.op !== "<<<") continue;
    for (const name of namesIn(t.target?.parts ?? [])) {
      const texts = state.given.get(name);
      if (texts !== undefined) state.setByLine ??= "commands written as a variable the line sets";
      if (texts?.has(null)) state.unknown ??= "commands named by a variable that cannot be told";
    }
  }
  const at = tokens.findLastIndex(
    (t) => t.redirect && t.op.startsWith("<") && (t.fd === undefined || Number(t.fd) === 0),
  );
  const input = tokens[at];
  const target = targets[at];
  if (input?.redirect && input.op.startsWith("<<") && input.op !== "<<<") return undefined;
  const file = input?.redirect && (input.op === "<" || input.op === "<>") ? target : undefined;
  if (file !== undefined && !DESCRIPTOR_PATH.test(file.text)) {
    if (shell && file.run === PROCESS) state.piped = state.shellOnInput = true;
    return file.text;
  }
  if (!shell) return undefined;
  if (input?.redirect && input.op === "<<<" && target !== undefined) {
    // Another shell has none of the variables of this one.
    place.runs(target.text, "commands", ALL_DIALECTS, place.dirs, NEVER_SET);
  } else state.shellOnInput = true;
  return undefined;
}

/**
 * A command with a redirection, each target in its place with its quoting
 * off and its variables put in, both with a blank after the operator and
 * without: from its first token, from its program and from each command a
 * wrapper runs.
 */
function spellTargets(
  tokens: ReadonlyArray<ReadToken>,
  targets: ReadonlyArray<Field | undefined>,
  words: ReadonlyArray<ShellWord>,
  first: number,
  fields: ReadonlyArray<Field>,
  starts: ReadonlyArray<number>,
  pick: Pick,
  { line, state }: Place,
): void {
  if (!tokens.some((t) => t.redirect)) return;
  const spaced: string[] = [];
  const tight: string[] = [];
  const at: number[] = [];
  let word = 0;
  let field = 0;
  for (const [i, t] of tokens.entries()) {
    if (t.redirect) {
      const target = targets[i]?.text;
      const op = target === undefined ? line.slice(t.start, t.end) : `${t.fd ?? ""}${t.op}`;
      spaced.push(target === undefined ? op : `${op} ${target}`);
      tight.push(`${op}${target ?? ""}`);
      continue;
    }
    if (word < first) {
      const text =
        expandWords([(words[word] as ShellWord).parts], pick, state, true)[0]?.text ?? "";
      spaced.push(text);
      tight.push(text);
    }
    for (; fields[field]?.word === word - first; field++) {
      at[field] = spaced.length;
      spaced.push((fields[field] as Field).text);
      tight.push((fields[field] as Field).text);
    }
    word++;
  }
  for (const from of new Set([0, ...starts.map((s) => at[s] ?? 0)])) {
    for (const texts of [spaced, tight]) {
      const text = texts.slice(from).join(" ");
      state.out.add(text);
      state.work.steps += text.length;
    }
  }
}

/** What sets a variable in any of the shells: the rest are bash's. */
const SETS_EVERYWHERE = /^(?:export|readonly|local|read|getopts|for)$/;

/** Builtins whose arguments set variables, aliases or parameters: how each one names them. */
function recordBuiltin(
  fields: ReadonlyArray<Field>,
  program: number,
  now: boolean,
  redirected: boolean,
  place: Place,
): void {
  const { known, state } = place;
  const args = fields.slice(program + 1);
  const texts = args.map((a) => a.text);
  const builtin = programName((fields[program] as Field).text);
  const inBash = place.dialects.every((d) => d.bash);
  // From here on: with no wrapper, no redirection that may fail, and no option that lists instead.
  const lasts = now && program === 0 && !redirected && (inBash || SETS_EVERYWHERE.test(builtin));
  const declares = inBash && /^(?:declare|typeset|local)$/.test(builtin);
  const surely =
    lasts &&
    (/^(?:read|getopts|for)$/.test(builtin) ||
      texts.every((t) => !/^[-+]/.test(t) || (declares && /^-[airtx]+$/.test(t))));
  const set = (name: string, text: string | null): void => {
    assign(name, text, now, place);
    if (surely) place.sets(name, builtin === "local");
  };
  const unread = (text: string | undefined): void => {
    const name = beforeSubscript(text ?? "");
    if (/^[A-Za-z_][A-Za-z0-9_]*$|[$`]/.test(name)) set(name, null);
  };
  switch (builtin) {
    case "export":
    case "readonly":
    case "declare":
    case "typeset":
    case "local": {
      // A `-n` variable stands for the one it names, and others change the text they are given.
      const flags = texts.filter((t) => t.startsWith("-")).join("");
      const changes = /[cilnu]/.test(flags);
      const own = !/^(?:export|readonly)$/.test(builtin);
      if (own && flags.includes("n")) state.unknown ??= BY_ANOTHER_NAME;
      for (const { text, run, unresolved } of args) {
        const eq = text.indexOf("=");
        if (text.startsWith("-")) continue;
        if (eq <= 0) {
          // `local x` empties it, and `declare -n x` says what it is given later.
          if (own && /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
            give(text, "", state);
            if (changes) give(text, null, state);
          }
          continue;
        }
        const append = text.charAt(eq - 1) === "+";
        const name = beforeSubscript(text.slice(0, append ? eq - 1 : eq));
        const value = run !== undefined || unresolved ? null : text.slice(eq + 1);
        if (!append) set(name, value);
        else {
          addTo(name, value, now, place);
          if (surely && inBash) place.sets(name, builtin === "local");
        }
        // `declare -a 'x=(a b)'` gives it a list.
        if (changes || text.charAt(eq + 1) === "(") give(name, null, state);
      }
      return;
    }
    case "shift":
      lack(0, state);
      return;
    case "read":
    case "mapfile":
    case "readarray":
      // Every operand is a name the command fills from its input, and so is
      // what stands in the word of its `-a`.
      for (const text of texts) unread(/^-[A-Za-z]*a(.+)$/.exec(text)?.[1] ?? text);
      return;
    case "printf": {
      const v = texts.findIndex((t) => t.startsWith("-v"));
      if (v !== -1) unread(texts[v] === "-v" ? texts[v + 1] : texts[v]?.slice(2));
      return;
    }
    case "getopts":
      unread(texts[1]);
      return;
    case "set": {
      const from = texts.findIndex((t) => t === "--" || !/^[-+]/.test(t));
      if (from !== -1) givePositional(texts.slice(texts[from] === "--" ? from + 1 : from), state);
      return;
    }
    case "unset":
      for (const text of texts) {
        if (text.startsWith("-")) continue;
        const name = beforeSubscript(text);
        if (now && name === text) known.delete(name);
        // With no IFS a shell splits at blanks.
        if (name !== "IFS") assign(name, "", false, place);
      }
      return;
    case "for":
    case "select":
      unread(texts[0]);
      if (texts[0] !== undefined && fields[program]?.text === "select") give(texts[0], "", state);
      // With no `in`, each word a function, a `set --` or a line is given.
      if (texts[0] !== undefined && texts[1] !== "in") {
        for (const text of state.given.get("1") ?? []) give(texts[0], text, state);
      }
      for (const { text, run } of args.slice(2)) {
        if (texts[0]) assign(texts[0], run === undefined ? text : null, false, place);
      }
      return;
    case "alias":
    case "hash": {
      // `hash -p path name`
      const at = texts.findIndex((t) => /^-[a-z]*p/.test(t));
      const glued = texts[at]?.replace(/^-[a-z]*?p/, "");
      const [path, name] = glued ? [glued, texts[at + 1]] : texts.slice(at + 1);
      if (at !== -1 && path !== undefined && name !== undefined) setAlias(name, path, state);
      for (const { text, run, unresolved } of args) {
        const eq = text.indexOf("=");
        if (eq > 0) setAlias(text.slice(0, eq), text.slice(eq + 1), state);
        if ((run ?? unresolved) && !/^[^$`]+=/.test(text)) state.unknown ??= BY_ANOTHER_NAME;
      }
      return;
    }
    default:
      return;
  }
}

function setAlias(name: string, text: string, state: RestrictState): void {
  const stands = state.aliases.get(name) ?? new Set();
  state.aliases.set(name, stands);
  if (stands.size < MAX_TEXTS) grow(stands, text, state);
  else if (!stands.has(text)) untold(state);
}

/**
 * Read what each text the alias `name` stands for runs with the rest of its
 * command behind it, `line` from the word at `at` to `end`, where one that ends
 * in a blank goes on to the next word: at most {@link MAX_TEXTS} texts for one
 * command, however its aliases combine. `so` is what the ones before it gave.
 */
function unalias(
  name: string,
  at: { readonly start: number; readonly end: number },
  end: number,
  place: Place,
  so: { readonly text: string; readonly opened: Opened } = { text: "", opened: new Map() },
  read = { texts: 0 },
): void {
  const { state } = place;
  const rest = place.line.slice(at.end, end);
  for (const stands of state.aliases.get(name) ?? []) {
    const text = `${so.text}${stands} `;
    state.budget -= text.length + rest.length;
    if (++read.texts > MAX_TEXTS || state.budget < 0) {
      untold(state);
      return;
    }
    const opened = new Map(so.opened);
    // The text of one this command stands in may go on behind it.
    for (const [outer, to] of place.opened ?? []) {
      if (to > at.start) opened.set(outer, text.length + Math.max(0, to - at.end));
    }
    opened.set(name, Math.max(text.length, opened.get(name) ?? 0));
    place.runs(`${text}${rest}`, "commands", place.dialects, undefined, place.isSet, opened);
    const [before, next] = /^[ \t]*([^\s;&|<>()]+)/.exec(rest) ?? [];
    if (next === undefined || !/[ \t]$/.test(stands) || !state.aliases.has(next)) continue;
    const after = at.end + (before as string).length;
    // Still inside the text this alias stands for: no shell opens it again there.
    if (after - next.length < (place.opened?.get(next) ?? 0)) continue;
    unalias(next, { start: after - next.length, end: after }, end, place, { text, opened }, read);
  }
}

/**
 * Read `inner` as each of its shells does, every reading that differs once:
 * its commands, and then the text inside it that is read again.
 */
function collectRestrict(inner: Inner, level: number, state: RestrictState): void {
  const { line, as, known } = inner;
  const places = state.commands !== undefined;
  // Every deny and ask fires already: there is nothing more to find.
  if (places ? state.stopped !== undefined : settled(state)) return;
  if (inner.list !== undefined) {
    collectList(inner.list, inner, level, new Map(known), state);
    return;
  }
  // A rule needs a text once, at whatever level: past the last one it runs an unknown
  // program. To place its words it is read each time it is met, since what comes before
  // it may give it others.
  if (!places) {
    const key = textKey(inner);
    if (state.seen.has(key)) return;
    state.seen.add(key);
  }
  if (inner.made || places) {
    state.readable -= line.length + READING_CHARS;
    if (state.readable < 0) {
      untold(state);
      return;
    }
  }
  const shells = dialectsOf(line, inner.dialects);
  const alike = shells.length < inner.dialects.length;
  const readings = new Map<string, { readonly read: ShellRead; readonly by: ShellDialect[] }>();
  for (const dialect of shells) {
    const read = readShell(line, dialect, as, MAX_SHELL_NESTING - level, state.work);
    const key = JSON.stringify(read);
    const same = readings.get(key);
    if (same !== undefined) same.by.push(dialect);
    else readings.set(key, { read, by: alike ? [...inner.dialects] : [dialect] });
  }
  for (const { read, by } of readings.values()) {
    if (read.unread !== undefined) untold(state, read.unread);
    if (read.piped) state.piped = true;
    if (read.evaluates) state.evaluates = true;
    for (const name of read.functions) grow(state.functions, name, state);
    for (const name of read.prompts) grow(state.prompts, name, state);
    for (const { name, text, sets, parts } of read.defaults) {
      const names = [...new Set(namesIn(parts))];
      if (parts.every((p) => p.name !== undefined || p.text === "")) state.fills.set(text, names);
      // Each variable in it with each of its texts, the rest with their first.
      const first = new Map(
        names.map((n) => [n, known.get(n) ?? [...(state.given.get(n) ?? [])][0]]),
      );
      const picks = names.flatMap((n) =>
        [...(state.given.get(n) ?? [])].map((t) => [n, t] as const),
      );
      for (const [one, held] of [["", ""] as const, ...picks.slice(0, MAX_ARGUMENT_READINGS)]) {
        const pick: Pick = (n) => (n === one ? held : first.get(n));
        const [value] = expandWords([parts], pick, state, true);
        const word = value?.run || value?.unresolved ? null : (value?.text ?? "");
        give(text, word, state);
        if (sets) give(name, word, state);
      }
      const filled = text.startsWith(`\${${name}:`);
      for (const held of state.given.get(name) ?? []) if (held || !filled) give(text, held, state);
    }
    collectList(read.list, { ...inner, dialects: by }, level, new Map(known), state);
  }
}

function collectList(
  list: ReadList,
  inner: Inner,
  level: number,
  known: Known,
  state: RestrictState,
): void {
  const { line, dialects } = inner;
  // Where that cannot be told, a line is read from where the whole one starts.
  const moves = followDirs(inner.dirs() ?? [START_DIR]);
  const { commands, out } = state;
  // Each text read inside this one, with what the line has set by then and
  // where it starts — asked once the whole level is read, since a loop or a
  // function found later can make where every command runs unknown.
  const nested: Inner[] = [];
  const levelStart = commands?.length ?? 0;
  // A loop or a function definition with a change of directory in it:
  // where any command of this level runs cannot be told.
  let lost = false;
  const follow = followSet(inner.isSet);
  // What is surely set where each command starts, for what stands inside it.
  const setAt: IsSet[] = [];
  for (const { tokens, starts, before, defines } of list.commands) {
    const last = starts.at(-1) ?? 0;
    const texts = tokens
      .slice(0, last + 1)
      .map((t) => (t.redirect ? "" : line.slice(t.start, t.end)));
    // What stands ahead of the first of them is in `before`.
    follow.next(before, texts.slice(starts[0] ?? 0, last), texts[last] as string);
    const isSet = follow.isSet();
    setAt.push(isSet);
    const dirsIn = moves.next(before);
    const place: Place = {
      line,
      dialects,
      known,
      dirs: dirsIn,
      state,
      isSet,
      defines: defines === true,
      sets: (name, inFunction) => {
        if (starts.length === 1 && !inner.filled) follow.set(name, inFunction);
      },
      opened: inner.opened,
      runs: (text, as = "commands", by = dialects, dirs?: DirSet, set = isSet, opened?: Opened) => {
        nested.push({
          line: text,
          as,
          dialects: by,
          known,
          dirs: () => (lost ? undefined : dirs),
          isSet: set,
          made: true,
          ...(opened !== undefined ? { opened } : {}),
        });
      },
    };
    for (const start of starts) {
      let from = tokens.slice(start);
      out.add(
        line.slice((from[0] as ReadToken).start, (from[from.length - 1] as ReadToken).end).trim(),
      );
      // What a gate places are the words the line itself gives.
      if (commands !== undefined) from = from.filter((t) => t.redirect || !isProcess(t));
      const reading = readCommand(from, place);
      if (commands === undefined || reading === undefined) continue;
      const { fields, values, program } = reading;
      const path = linePathOf(from, known, state);
      commands.push({
        words: values,
        programs: programWords(values, path),
        dirs: dirsIn,
        patterns: fields.flatMap((f, i) => (f.pattern ? [i] : [])),
        ...(reading.stdinScript !== undefined ? { stdinScript: reading.stdinScript } : {}),
      });
      const isPattern = (at: number): boolean => fields[at]?.pattern === true;
      moves.ran(values, program, isPattern, known, before);
    }
  }
  if (list.repeats && moves.changes() && commands !== undefined) {
    lost = true;
    for (let c = levelStart; c < commands.length; c++) {
      commands[c] = { ...(commands[c] as ShellCommandWords), dirs: undefined };
    }
  }
  // A substitution runs in the directory of the command it sits in.
  const dirs = (): DirSet => (lost ? undefined : moves.everywhere());
  for (const item of list.nested) {
    const isSet = setAt[item.at ?? 0] ?? follow.isSet();
    const { at: _at, ...rest } = item;
    if ("commands" in item) {
      nested.push({ line, as: "commands", list: item, dialects, known, dirs, isSet });
    } else {
      const { elsewhere, ...text } = rest as ReadAgain;
      // What a here-document holds may be for a shell of another name.
      const by = elsewhere || text.filled ? ALL_DIALECTS : dialects;
      nested.push({ ...text, dialects: by, known, dirs, isSet: elsewhere ? NEVER_SET : isSet });
    }
  }
  // The same text read inside this one twice is read once, from everywhere
  // either runs.
  const once = new Map<string, { item: Inner; dirs: DirSet }>();
  for (const [i, item] of nested.entries()) {
    const key = item.list ? `${i}` : textKey(item);
    const same = once.get(key);
    if (same === undefined) once.set(key, { item, dirs: item.dirs() });
    else same.dirs = unionDirs(same.dirs, item.dirs());
  }
  for (const { item, dirs } of once.values()) {
    // A here-document is read with the line it belongs to; one inside it, deeper.
    const inline = item.inline && !inner.inline;
    if (!inline && level + 1 >= MAX_SHELL_NESTING) {
      untold(state, TOO_DEEP);
      continue;
    }
    if (item.as === "commands") out.add((item.list?.text ?? item.line).trim());
    const { inline: _inline, ...rest } = item;
    collectRestrict(
      {
        ...rest,
        ...(inline || inner.inline ? { inline: true } : {}),
        ...(inner.filled ? { filled: true } : {}),
        dirs: () => dirs,
      },
      inline ? level : level + 1,
      state,
    );
  }
}

/** What a text inside a line is read by: the same one, read the same way, is read once. */
function textKey({ as, dialects, isSet, line, filled, unclosed, opened }: Inner): string {
  const set = [...line.matchAll(REFERENCES)]
    .slice(0, MAX_READINGS)
    .filter((m) => isSet(m[1] as string));
  return `${as} ${filled ?? ""} ${unclosed ?? ""} ${dialects.map((d) => d.name)} ${set.map((m) => m[1])} ${[...(opened ?? [])].join(" ")} ${line}`;
}

/** Is a word one process substitution, and nothing else? */
function isProcess({ parts }: ShellWord): boolean {
  return parts.length === 1 && parts[0]?.run === PROCESS;
}

/**
 * Read a whole line: again while what its variables may hold still grows,
 * and then what a shell in it is handed by the rest of it.
 */
function collectLine(line: string, state: RestrictState): void {
  const inner = (text: string, dirs: DirSet, as: Inner["as"] = "commands"): Inner => ({
    line: text,
    as,
    dialects: ALL_DIALECTS,
    known: new Map(),
    dirs: () => dirs,
    isSet: NEVER_SET,
  });
  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    state.changed = false;
    state.budget = expansionBudget(line);
    state.readable = readingBudget(line, state.commands !== undefined);
    state.seen.clear();
    const before = new Map([...state.given].map(([name, texts]) => [name, texts.size]));
    collectRestrict(inner(line, [START_DIR]), 0, state);
    if (!state.changed || settled(state) || state.commands !== undefined) break;
    if (pass < MAX_PASSES - 1) continue;
    // Still growing: anything.
    for (const [name, texts] of state.given) if (texts.size !== before.get(name)) texts.add(null);
  }
  // What the line holds for a name it evaluates or a shell it starts, either of
  // which may hold more of the same.
  const read = new Set<string>();
  for (let level = 1; ; level++) {
    const fresh = [
      ...(state.evaluates ? [...state.held].map((text) => ["text", text] as const) : []),
      ...(state.shellOnInput ? [...state.hereStrings].map((t) => ["commands", t] as const) : []),
    ].filter(([as, text]) => !read.has(`${as} ${text}`));
    if (fresh.length === 0) break;
    if (level >= MAX_SHELL_NESTING) untold(state, TOO_DEEP);
    for (const [as, text] of fresh) {
      read.add(`${as} ${text}`);
      if (as === "commands") state.out.add(text.trim());
      collectRestrict({ ...inner(text, undefined, as), made: true }, level, state);
    }
    if (settled(state)) break;
  }
  if (state.shellOnInput && state.piped) {
    state.unknown ??= "a shell reading the commands it runs from a pipe";
  }
}

/**
 * The PATH the line sets for a command: in front of it (`PATH=dir prog`), or
 * by an assignment or an `export` before it. `undefined` when it sets none,
 * or one this reader cannot put in (`PATH=$(…)`): the harness's own.
 */
function linePathOf(
  tokens: ReadonlyArray<ReadToken>,
  known: Known,
  state: RestrictState,
): string | undefined {
  let path = known.get("PATH") ?? undefined;
  for (const token of tokens) {
    if (token.redirect) continue;
    if (token.assigns === undefined) break;
    if (token.assigns.name !== "PATH") continue;
    const parts = token.parts.slice(token.assigns.from);
    const [value] = expandWords([parts], (name) => known.get(name), state, true);
    path = value?.run || value?.unresolved ? undefined : value?.text;
  }
  return path;
}
