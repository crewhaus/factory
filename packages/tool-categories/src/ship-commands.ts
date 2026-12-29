/**
 * The command lines that merge, push, release, publish or promote (#514, #517), and the
 * programs that run another command.
 *
 * A draft class's listed command prefixes run on their own. A command line that names one of
 * the families asks a person ({@link SHIP_COMMAND_GLOBS}), whatever is listed. So a prefix
 * that reads as one of them is refused, and so is one that starts with one of the runners
 * below and does not name the program it runs: the spec refuses it, the agreement writes no
 * allow for it, and the growth proposals never offer it.
 *
 * DATA ONLY, like `./builtins.ts`.
 */

/** Each family as its program and the words that name the ship action. */
export const SHIP_COMMAND_FAMILIES: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(["git", "push"]),
  Object.freeze(["git", "send-pack"]),
  Object.freeze(["git", "http-push"]),
  Object.freeze(["gh", "pr", "merge"]),
  Object.freeze(["gh", "release"]),
  Object.freeze(["gh", "api"]),
  Object.freeze(["npm", "publish"]),
  Object.freeze(["bun", "publish"]),
  Object.freeze(["pnpm", "publish"]),
  Object.freeze(["yarn", "publish"]),
  Object.freeze(["yarn", "npm", "publish"]),
  Object.freeze(["crewhaus", "deploy"]),
  Object.freeze(["crewhaus", "work", "merge"]),
  Object.freeze(["crewhaus", "work", "revert"]),
]);

/** The programs that start a ship family, each once. */
export const SHIP_PROGRAM_NAMES: readonly string[] = Object.freeze([
  ...new Set(SHIP_COMMAND_FAMILIES.map((f) => f[0] ?? "")),
]);

const SHIP_PROGRAMS: ReadonlySet<string> = new Set(SHIP_PROGRAM_NAMES);

/** Each ship program with the words that end one of its families (`gh`: merge, release, api). */
const SHIP_VERBS: ReadonlyMap<string, readonly string[]> = new Map(
  SHIP_PROGRAM_NAMES.map((name) => [
    name,
    SHIP_COMMAND_FAMILIES.filter((f) => f[0] === name).map((f) => f[f.length - 1] ?? ""),
  ]),
);

/**
 * What each pattern of {@link SHIP_COMMAND_GLOBS} names, as the words of the commands (a word
 * that holds `**` is a pattern of its own). Built from {@link SHIP_COMMAND_FAMILIES}.
 */
export const SHIP_COMMANDS_BY_GLOB: ReadonlyMap<string, readonly (readonly string[])[]> = (() => {
  const named = new Map<string, (readonly string[])[]>();
  const add = (glob: string, words: readonly string[]): void => {
    named.set(glob, [...(named.get(glob) ?? []), Object.freeze([...words])]);
  };
  for (const family of SHIP_COMMAND_FAMILIES) {
    const [program, last] = [family[0] ?? "", family[family.length - 1] ?? ""];
    // npm takes the start of a command's name for the command: `npm pu` publishes.
    add(`**${program}** ${program === "npm" ? "pu" : last}**`, family);
    // git's own commands are programs too (`git-push`).
    if (program === "git") add(`**git-${last}**`, [`git-${last}`]);
  }
  // A line that gives one of git's commands another name, as a setting for the one call
  // (`-c`, `--config-env`) or in git's settings. A file called `alias.ts` counts as one only
  // where a `=` stands behind it in the line.
  add("**git**alias.**=**", ["git", "-c", "alias.**=**"]);
  add("**git** config** alias.**", ["git", "config", "alias.**"]);
  add("**git** config** alias.**", ["git", "config", "set", "alias.**"]);
  return named;
})();

/**
 * The families as a rule names them in a command line, each once: the family's program with
 * its last word further on (`**git** push**`), wherever in the line the two stand. So a
 * family is named behind any runner, by a path or at a version of its program, with options
 * or other commands of the program between the two (`git -C . push`, `yarn workspace web npm
 * publish`), and inside text handed to another shell. git's are also named as the programs
 * they are (`git-push`), and a line that sets a git alias (`git -c alias.p=push p`) counts as
 * one of them.
 *
 * A line that only looks like one is named too: `bun test publish.test.ts`, and `npm run
 * pull`, since npm's is any later word that starts with `pu`.
 *
 * An agreement asks on each of these before its allows, and the park of a command tool's
 * call reads the same list: `@crewhaus/permission-engine/authority`.
 */
export const SHIP_COMMAND_GLOBS: readonly string[] = Object.freeze([
  ...SHIP_COMMANDS_BY_GLOB.keys(),
]);

/** Each of {@link SHIP_COMMAND_GLOBS} as the texts it holds, in order, and the command it names. */
const SHIP_TEXTS: ReadonlyArray<{ readonly texts: readonly string[]; readonly command: string }> = [
  ...SHIP_COMMANDS_BY_GLOB,
].map(([glob, commands]) => ({
  texts: glob.split("**").filter((text) => text !== ""),
  command: (commands[0] ?? []).join(" ").replaceAll("**", "<name>"),
}));

/** The command `line` reads as under one of {@link SHIP_COMMAND_GLOBS}, or `undefined`. */
function readsAsShip(line: string): string | undefined {
  const text = line.toLowerCase();
  return SHIP_TEXTS.find(({ texts }) => {
    let from = 0;
    return texts.every((part) => {
      const at = text.indexOf(part, from);
      from = at + part.length;
      return at >= 0;
    });
  })?.command;
}

/** The GNU runners that Homebrew installs with a `g` in front (`gtimeout`). */
const G_NAMED: ReadonlySet<string> = new Set([
  "genv",
  "gtimeout",
  "gtime",
  "gnice",
  "gnohup",
  "gstdbuf",
  "gchroot",
  "gxargs",
]);

/**
 * A program word as a command names it: quotes taken out, its last path part, without a
 * Windows suffix, and without a package version or tag (`npm@10`, `@scope/cli@latest`), so
 * a ship program run at any version is the ship program. A GNU runner under its `g` name is
 * that runner.
 */
function programOf(word: string): string {
  const base = unquoted(word).split(/[\\/]/).pop() ?? word;
  const named = base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  const at = named.indexOf("@", 1);
  const program = at > 0 ? named.slice(0, at) : named;
  return G_NAMED.has(program) ? program.slice(1) : program;
}

/**
 * The ship program a command's word names (`/usr/bin/git`, `npm@10` and `"git"` do), or
 * `undefined` when it names none.
 */
export function shipProgramOf(word: string): string | undefined {
  const program = programOf(word);
  return SHIP_PROGRAMS.has(program) ? program : undefined;
}

/** The npm commands read here, by every full name npm knows them under. */
const NPM_COMMANDS: readonly (readonly [string, string])[] = [
  ["exec", "exec"],
  ["publish", "publish"],
  ["explore", "explore"],
  ["run-script", "run"],
  ["rum", "run"],
  ["urn", "run"],
];

/**
 * The word after a program, as that program reads it, in lower case. npm takes the start of
 * a command's name for the command (`npm publis`), and `runScript` for `run-script`. One
 * letter alone names none of these but `x`.
 */
function verbOf(program: string, word: string): string {
  if (program === "npm" && word.length > 1) {
    const typed = word.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    for (const [name, command] of NPM_COMMANDS) if (name.startsWith(typed)) return command;
  }
  return word.toLowerCase();
}

/** A word as a shell reads it once its quotes are taken out (`"git"` is `git`). */
function unquoted(word: string): string {
  return word.replace(/["'`]/g, "");
}

/** A prefix's words, as a shell reads them. */
function wordsOf(prefix: string): string[] {
  return prefix
    .trim()
    .split(/\s+/)
    .map(unquoted)
    .filter((w) => w !== "");
}

/**
 * The ship family a command prefix covers, as the words a person reads (`"git push"`), or
 * `undefined` when it covers none. A prefix covers a family when it starts one
 * ({@link startsFamily}), and when a line that starts with it asks as a ship command every
 * time, by {@link SHIP_COMMAND_GLOBS} (`git config alias.p`, `npm run pull`). One that
 * {@link commandWrapperOf} refuses is left to it (`strace git push`).
 */
export function shipCommandFamilyOf(prefix: string): string | undefined {
  const words = wordsOf(prefix);
  const named = startsFamily(words);
  if (named !== undefined || commandWrapperOf(prefix) !== undefined) return named;
  const command = readsAsShip(words.join(" "));
  return command === undefined ? undefined : `a line that reads as ${command}`;
}

/**
 * The ship family `words` start with: one of the two word lists starts with the other (`git`,
 * `git push`, `git push origin`), they name a ship program followed by an option, which can
 * come before any verb (`git -C .`, `npm --registry x`), or a ship program's verb stands
 * further on (`yarn workspace web publish`, `git subtree push`). A command of git's run as the
 * program it is (`git-push`) is the same command.
 */
function startsFamily(given: readonly string[]): string | undefined {
  const own = /^git-(.+)$/.exec(programOf(given[0] ?? ""))?.[1];
  const words = own === undefined ? given : ["git", own, ...given.slice(1)];
  const first = words[0];
  if (first === undefined) return undefined;
  const program = programOf(first);
  if (!SHIP_PROGRAMS.has(program)) return undefined;
  const second = words[1];
  if (second?.startsWith("-") === true) return `${program} with an option before its command`;
  const read = [program, ...words.slice(1).map((w) => w.toLowerCase())];
  if (second !== undefined) read[1] = verbOf(program, second);
  for (const family of SHIP_COMMAND_FAMILIES) {
    if (family[0] !== program) continue;
    const n = Math.min(family.length, read.length);
    let same = true;
    for (let i = 1; i < n; i++) {
      if (family[i] !== read[i]) {
        same = false;
        break;
      }
    }
    if (same) return family.join(" ");
  }
  const verb = SHIP_VERBS.get(program)?.find((v) => read.includes(v, 1));
  return verb === undefined ? undefined : `${program} with ${verb} after its command`;
}

/**
 * The programs that run another command they are given, as one word: the wrappers and
 * shells the permission matcher reads a command through, and the other programs that run
 * the command their arguments name (a package runner, a scheduler, an environment loader,
 * another user's shell). A name here counts where a program stands: at the start of a
 * prefix, where a runner's own words end, or right after `run`, `exec` or `x` (`vitest
 * watch` names no `watch`). A test in `@crewhaus/permission-engine` holds every wrapper and
 * shell the matcher knows among them.
 */
export const COMMAND_WRAPPER_PROGRAMS: readonly string[] = Object.freeze([
  // What the matcher reads a command through.
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "nice",
  "timeout",
  "sudo",
  "doas",
  "xargs",
  "setsid",
  "caffeinate",
  "stdbuf",
  "busybox",
  // Shells.
  "sh",
  "bash",
  "dash",
  "zsh",
  "ksh",
  "mksh",
  "ash",
  "yash",
  "posh",
  "fish",
  "csh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "eval",
  // Package runners and environment loaders.
  "npx",
  "bunx",
  "uvx",
  "pnpx",
  "corepack",
  "cross-env",
  "dotenv",
  "env-cmd",
  // Programs that run several commands.
  "concurrently",
  "npm-run-all",
  "parallel",
  // Other programs that run the command they are given.
  "arch",
  "watch",
  "flock",
  "ionice",
  "unbuffer",
  "chrt",
  "taskset",
  "su",
  "runuser",
  "chroot",
  "unshare",
  "nsenter",
  "script",
]);

const WRAPPER_PROGRAMS: ReadonlySet<string> = new Set(COMMAND_WRAPPER_PROGRAMS);

/** Whether a runner's, a ship program's or a ship verb's name starts with `start`. */
const startsRunnerOrShipName = (start: string): boolean =>
  [...COMMAND_WRAPPER_PROGRAMS, ...SHIP_COMMAND_FAMILIES.flat()].some((name) =>
    name.startsWith(start.toLowerCase()),
  );

/**
 * The programs whose second word makes them run another command (`bun x`, `pnpm dlx`), or
 * one of their own commands in another place or by another name (`yarn workspace web
 * publish`, `git rebase --exec`). A word is read by {@link verbOf}.
 */
const WRAPPER_VERBS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  bun: new Set(["x", "run"]),
  npm: new Set(["exec", "x", "explore"]),
  pnpm: new Set(["dlx", "exec", "recursive", "multi", "m"]),
  yarn: new Set(["dlx", "exec", "run", "workspace", "workspaces"]),
  git: new Set([
    "submodule",
    "bisect",
    "rebase",
    "subtree",
    "filter-branch",
    "for-each-repo",
    "difftool",
  ]),
  uv: new Set(["run"]),
  pipx: new Set(["run"]),
  pipenv: new Set(["run"]),
  poetry: new Set(["run"]),
  pdm: new Set(["run"]),
  hatch: new Set(["run"]),
  rye: new Set(["run"]),
  conda: new Set(["run"]),
  pixi: new Set(["run", "exec"]),
  // Version managers and development environments.
  volta: new Set(["run"]),
  mise: new Set(["exec", "x"]),
  asdf: new Set(["exec"]),
  fnm: new Set(["exec"]),
  direnv: new Set(["exec"]),
  nix: new Set(["run", "shell", "develop"]),
  devbox: new Set(["run"]),
  foreman: new Set(["run"]),
  // Secret and environment loaders.
  doppler: new Set(["run"]),
  op: new Set(["run"]),
  dotenvx: new Set(["run"]),
  infisical: new Set(["run"]),
  chamber: new Set(["exec"]),
});

/**
 * The runners that take one word of their own before the program they run: a lock file, a
 * directory, a priority, a CPU mask, a duration. That word names no program, so the one
 * after it has to.
 */
const OWN_WORD_FIRST: ReadonlySet<string> = new Set([
  "flock",
  "chroot",
  "chrt",
  "taskset",
  "timeout",
  "direnv exec",
]);

/**
 * The runners after which no plain word fixes the program they run. Each is here for one of
 * these reasons:
 *
 * - its next word is, or can be, something else: a tool, a service, a package, a file, a
 *   user whose shell reads the rest, a switch;
 * - its words are handed to a shell as one line, or each can be a command of its own;
 * - the command comes in a later option, or after words that say where to run it.
 */
const NEVER_NAMES_PROGRAM: ReadonlySet<string> = new Set([
  "mise exec",
  "mise x",
  "chamber exec",
  "nix run",
  "nix shell",
  "nix develop",
  "env-cmd",
  "su",
  "runuser",
  "script",
  "cmd",
  "powershell",
  "eval",
  "watch",
  "devbox run",
  "concurrently",
  "npm-run-all",
  "parallel",
  "npm explore",
  "pnpm recursive",
  "pnpm multi",
  "pnpm m",
  "yarn workspace",
  "yarn workspaces",
  "git submodule",
  "git bisect",
  "git rebase",
  "git subtree",
  "git filter-branch",
  "git for-each-repo",
  "git difftool",
]);

/**
 * The ship programs that run a project's program or script by its name alone (`yarn
 * concurrently`), so their second word stands where a program stands.
 */
const RUNS_SECOND_WORD: ReadonlySet<string> = new Set(["bun", "pnpm", "yarn"]);

/** The words that, after any program, announce a command. */
const RUN_WORDS: ReadonlySet<string> = new Set(["run", "exec", "x", "run-script"]);

/**
 * The commands that end in a run word and are whole as they stand. A name joins only when
 * its `run` can start no other command: a test runner's `run` that takes test files and
 * options.
 */
const COMPLETE_RUN_COMMANDS: ReadonlySet<string> = new Set(["vitest run", "cypress run"]);

/** The most words a ship family has. */
const LONGEST_FAMILY = Math.max(...SHIP_COMMAND_FAMILIES.map((f) => f.length));

/** A word that is an option (`-c`, `--yes`) or an assignment (`FOO=1`). */
const isOptionOrAssignment = (word: string): boolean => word.startsWith("-") || word.includes("=");

/** A word that is no program of its own: an option, an assignment or a number. */
const isArgumentWord = (word: string): boolean => isOptionOrAssignment(word) || /^[0-9]/.test(word);

/**
 * Whether one of a line's words announces a command (`run`, `exec`, `x`), in any letter
 * case. A prefix cut off in front of such a word leads to whatever command follows it.
 */
export const holdsRunWord = (words: readonly string[]): boolean =>
  words.some((w) => RUN_WORDS.has(unquoted(w).toLowerCase()));

/**
 * What a command prefix starts with, as the words a person reads, when it can run a command
 * it does not name; `undefined` for a prefix none of these rules refuses. A prefix is
 * refused when, in this order:
 *
 * 1. its first word is an option or an assignment (`FOO=1 make`);
 * 2. its program has a verb that runs another command, and the verb can still come (`uv`,
 *    `uv --quiet`);
 * 3. it starts with one of the runners above and fixes no plain program after it
 *    ({@link fixesPlainProgram}): `npx`, `npx npm`, `sudo git`, `env FOO=1`, `bash -c`,
 *    `direnv exec .`, `mise exec node@20`, `yarn workspace web`, `yarn concurrently`;
 * 4. a later word is `--`, or a ship family starts at it (`sometool git push`), or it is the
 *    ship verb of a ship program before it (`sometool git subtree push`);
 * 5. after its program, `run`, `exec` or `x` is followed by nothing, by an option, an
 *    assignment or a number, or by another runner, whatever the program (`sometool run`,
 *    `sometool run --quiet`, `bundle exec bash`). A project's script named like a runner
 *    reads the same (`npm run watch`).
 *
 * `npx tsc`, `time make` and `vitest watch` name their program and answer `undefined`.
 */
export function commandWrapperOf(prefix: string): string | undefined {
  const words = wordsOf(prefix);
  const first = words[0];
  if (first === undefined) return undefined;
  if (isOptionOrAssignment(first)) return first;
  if (awaitsRunnerVerb(words)) return programOf(first);
  const runner = runnerOf(words);
  if (runner !== undefined && !fixesPlainProgram(words, runner)) return runner.name;
  if (runner === undefined && runsRunnerByName(words)) return words.slice(0, 2).join(" ");
  const shipVerbs = new Set<string>();
  for (const [i, word] of words.entries()) {
    if (i > 0) {
      // As many words as the longest family has: a whole command line is read once.
      const here = words.slice(i, i + LONGEST_FAMILY);
      if (word === "--" || shipVerbs.has(word.toLowerCase()) || startsFamily(here) !== undefined) {
        return runner?.name ?? words.slice(0, i + 1).join(" ");
      }
    }
    for (const verb of SHIP_VERBS.get(programOf(word)) ?? []) shipVerbs.add(verb);
  }
  for (const [i, word] of words.entries()) {
    if (i === 0 || !RUN_WORDS.has(runWordOf(words, i, word))) continue;
    const next = words[i + 1];
    const named = next !== undefined && !isArgumentWord(next);
    // As many words as `startsRunner` reads: a whole command line is read once.
    if (named && !startsRunner(words.slice(i + 1, i + 4))) continue;
    if (!COMPLETE_RUN_COMMANDS.has(words.slice(0, i + 1).join(" "))) return words.join(" ");
  }
  return undefined;
}

/**
 * Whether a line of a ship program can go on to a command it runs for another program, where
 * its words `before` are whole and the next one goes on behind `start` (`npm run g...`, `git
 * sub...`, `yarn w...`). The program itself has to run others: `gh run` and `crewhaus run`
 * start none. A word that goes on behind a runner names what runs, so it counts where a
 * runner or a ship command can start that way: `npm run test:...` does not.
 */
export function goesOnToCommand(
  program: string,
  before: readonly string[],
  start: string,
): boolean {
  const verbs = runnerVerbsOf(program);
  if (verbs === undefined) return false;
  const runs = (own: readonly string[]): boolean =>
    own.length > 0 && commandWrapperOf([program, ...own].join(" ")) !== undefined;
  if (start !== "" && runs([...before, start])) return true;
  if (before.length > 0) return runs(before) && startsRunnerOrShipName(start);
  // The word is the program's own command: one of those that run another, or for a package
  // manager one of the run words.
  const names = [
    ...verbs,
    ...(program === "npm" ? NPM_COMMANDS.map(([name]) => name) : []),
    ...([...RUN_WORDS].some((word) => verbs.has(word)) ? RUN_WORDS : []),
  ];
  return names.some((name) => name.startsWith(start.toLowerCase()));
}

/** The word at `i`, as the program reads it when it stands right after the program. */
const runWordOf = (words: readonly string[], i: number, word: string): string =>
  i === 1 ? verbOf(programOf(words[0] ?? ""), word) : word.toLowerCase();

/** A program that runs another command: its words, and how many of the line's they are. */
type Runner = { readonly name: string; readonly width: number };

/** The program that runs another command `words` start with, or `undefined`. */
function runnerOf(words: readonly string[]): Runner | undefined {
  const program = programOf(words[0] ?? "");
  if (WRAPPER_PROGRAMS.has(program)) return { name: program, width: 1 };
  if (words[1] === undefined) return undefined;
  const verb = verbOf(program, words[1]);
  return runnerVerbsOf(program)?.has(verb) === true
    ? { name: `${program} ${verb}`, width: 2 }
    : undefined;
}

/**
 * Whether the words after a runner fix a plain program: past the runner's own word, when it
 * takes one, stands a program that is no runner and starts no ship family. An option, an
 * assignment or a number on the way fixes none.
 */
function fixesPlainProgram(words: readonly string[], runner: Runner): boolean {
  if (NEVER_NAMES_PROGRAM.has(runner.name)) return false;
  const at = runner.width + (OWN_WORD_FIRST.has(runner.name) ? 1 : 0);
  const program = words[at];
  if (program === undefined || words.slice(runner.width, at + 1).some(isArgumentWord)) return false;
  return !SHIP_PROGRAMS.has(programOf(program)) && !startsRunner(words.slice(at));
}

/**
 * Whether `words` start with a runner, with a program whose runner verb can still come, or
 * with a ship program that runs one of these by its name. Reads three words at most.
 */
const startsRunner = (words: readonly string[]): boolean =>
  startsOwnRunner(words) || runsRunnerByName(words);

/** {@link startsRunner} for the program the words start with, and no other. */
const startsOwnRunner = (words: readonly string[]): boolean =>
  runnerOf(words) !== undefined || awaitsRunnerVerb(words);

/** Whether `words` start with a ship program and the name of a runner it runs (`yarn watch`). */
const runsRunnerByName = (words: readonly string[]): boolean =>
  RUNS_SECOND_WORD.has(programOf(words[0] ?? "")) && startsOwnRunner(words.slice(1));

/**
 * Whether `words` name a program with a runner verb that can still come: the program alone,
 * or followed by an option. A ship program is {@link shipCommandFamilyOf}'s to refuse.
 */
function awaitsRunnerVerb(words: readonly string[]): boolean {
  const program = programOf(words[0] ?? "");
  if (SHIP_PROGRAMS.has(program) || runnerVerbsOf(program) === undefined) return false;
  return words[1] === undefined || words[1].startsWith("-");
}

/** A program's runner verbs. Own properties only: a prefix's word can be `constructor`. */
function runnerVerbsOf(program: string): ReadonlySet<string> | undefined {
  return Object.hasOwn(WRAPPER_VERBS, program) ? WRAPPER_VERBS[program] : undefined;
}
