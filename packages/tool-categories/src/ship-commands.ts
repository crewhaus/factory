/**
 * The command lines that merge, push, release, publish or promote (#514, #517), and the
 * programs that run another command.
 *
 * A draft class's listed command prefixes run on their own, and none of them runs one of
 * these families, directly or through a program that runs another command: the spec
 * refuses such a prefix, the agreement writes no allow for it, and the growth proposals
 * never offer one.
 *
 * DATA ONLY, like `./builtins.ts`.
 */

/** Each family as its program and the words that name the ship action. */
export const SHIP_COMMAND_FAMILIES: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(["git", "push"]),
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

const SHIP_PROGRAMS: ReadonlySet<string> = new Set(SHIP_COMMAND_FAMILIES.map((f) => f[0] ?? ""));

/**
 * A program word as a command names it: quotes taken out, its last path part, without a
 * Windows suffix, and without a package version or tag (`npm@10`, `@scope/cli@latest`), so
 * a ship program run at any version is the ship program.
 */
function programOf(word: string): string {
  const base = unquoted(word).split(/[\\/]/).pop() ?? word;
  const named = base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  const at = named.indexOf("@", 1);
  return at > 0 ? named.slice(0, at) : named;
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
 * `undefined` when it covers none. A prefix covers a family when one of the two word lists
 * starts with the other (`git`, `git push`, `git push origin`), or when it names a ship
 * program followed by an option, which can come before any verb (`git -C .`, `npm
 * --registry x`).
 */
export function shipCommandFamilyOf(prefix: string): string | undefined {
  const words = wordsOf(prefix);
  const first = words[0];
  if (first === undefined) return undefined;
  const program = programOf(first);
  if (!SHIP_PROGRAMS.has(program)) return undefined;
  const second = words[1];
  if (second?.startsWith("-") === true) return `${program} with an option before its command`;
  const own = [program, ...words.slice(1).map((w) => w.toLowerCase())];
  for (const family of SHIP_COMMAND_FAMILIES) {
    if (family[0] !== program) continue;
    const n = Math.min(family.length, own.length);
    let same = true;
    for (let i = 1; i < n; i++) {
      if (family[i] !== own[i]) {
        same = false;
        break;
      }
    }
    if (same) return family.join(" ");
  }
  return undefined;
}

/**
 * The programs that run another command they are given, as one word: the wrappers and
 * shells the permission matcher reads a command through, and the other programs that run
 * the command their arguments name (a package runner, a scheduler, an environment loader,
 * another user's shell). A test in `@crewhaus/permission-engine` holds every wrapper and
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
  // Package runners and environment loaders.
  "npx",
  "bunx",
  "uvx",
  "cross-env",
  "dotenv",
  "env-cmd",
  // Other programs that run the command they are given.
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

/** The programs whose second word makes them run another command (`bun x`, `pnpm dlx`). */
const WRAPPER_VERBS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  bun: new Set(["x", "run"]),
  npm: new Set(["exec", "x"]),
  pnpm: new Set(["dlx", "exec"]),
  yarn: new Set(["dlx", "exec", "run"]),
  uv: new Set(["run"]),
  pipx: new Set(["run"]),
  poetry: new Set(["run"]),
  pdm: new Set(["run"]),
  hatch: new Set(["run"]),
  rye: new Set(["run"]),
  conda: new Set(["run"]),
  pixi: new Set(["run", "exec"]),
});

/**
 * A word that is no program of its own: an option (`-c`, `--yes`), an assignment
 * (`FOO=1`) or a number (a `timeout` or `nice` value).
 */
const isArgumentWord = (word: string): boolean =>
  word.startsWith("-") || word.includes("=") || /^[0-9]/.test(word);

/**
 * The program a command prefix names that runs another command, as the words a person
 * reads (`"npx"`, `"bun x"`), when its next word does not fix a plain program: the next
 * word is missing, an option, an assignment or a number, or names a program that runs
 * another command or one a ship family starts with (`npx npm`, `sudo git`, `env FOO=1`,
 * `bash -c`, `time bun`). `undefined` for a prefix whose program runs no other command, or
 * whose next word is another program (`npx tsc`, `time make`).
 */
export function commandWrapperOf(prefix: string): string | undefined {
  const words = wordsOf(prefix);
  const width = wrapperWidth(words);
  if (width === 0) return undefined;
  const wrapper = [programOf(words[0] ?? ""), ...words.slice(1, width)].join(" ");
  const next = words[width];
  if (next === undefined || isArgumentWord(next)) return wrapper;
  const program = programOf(next);
  if (SHIP_PROGRAMS.has(program) || wrapperWidth(words.slice(width)) > 0) return wrapper;
  return undefined;
}

/** How many words of `words` name a program that runs another command: 0, 1 or 2. */
function wrapperWidth(words: readonly string[]): number {
  const first = words[0];
  if (first === undefined) return 0;
  const program = programOf(first);
  if (WRAPPER_PROGRAMS.has(program)) return 1;
  const second = words[1]?.toLowerCase();
  const verbs = WRAPPER_VERBS[program];
  return verbs !== undefined && second !== undefined && verbs.has(second) ? 2 : 0;
}
