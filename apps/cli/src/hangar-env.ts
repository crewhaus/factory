/**
 * What a folder's `.env` files may not decide for the `crewhaus` command started there:
 * Home's directories, which remote Home a command goes to, and the way its token takes over
 * plain http. Over https a proxy they name is used, and sees no token.
 *
 * Home's directories come from the shell, never from a `.env` file.
 *
 * Bun loads the `.env*` files of the directory a process starts in into its environment
 * before any code runs, and the compiled `crewhaus` binary does the same (the release
 * build leaves dotenv autoloading on). Home's directory holds its own key and the access
 * records that decide who may sign in, so a `.env` in whatever folder `crewhaus hangar`
 * happens to start in must not be able to choose it.
 *
 * The rule is about the file, not the value: when any of those files defines
 * `CREWHAUS_HANGAR_ROOT` or `CREWHAUS_REGISTRY_ROOT` at all, the verb stops and asks for
 * the line to be removed and the value exported. Comparing the file's value with the
 * environment cannot work, because Bun's loader rewrites values as it loads them
 * (`$NAME` and `${NAME}` expansion, inline comments after a closing quote, backtick
 * quoting) and no other parser reproduces it exactly. An exported value already wins over
 * the file's, so such a line is either dead or the one choosing the directory.
 *
 * Whether a file defines a name is not worked out from Bun's grammar either: a name that no
 * file may decide is refused wherever a line that is no comment holds it as a whole word
 * ({@link holdsName}). The files are read as bytes, one character each, as Bun reads them.
 */
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { HOME_JOB_ENV, REMOTE_SERVER_ENV } from "@crewhaus/harness-supervisor/job-kinds";

/**
 * Every file Bun loads into a process started here, whichever NODE_ENV. The same list as
 * runtime-core's `ENV_FILES` (`packages/runtime-core/src/state-roots.ts`), which keeps it
 * private; a change to one is a change to both.
 */
export const DOTENV_FILES: readonly string[] = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
];

/** The variables that choose Home's directories. */
export const ROOT_VARIABLES: readonly string[] = ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_REGISTRY_ROOT"];

export type DotenvInput = {
  readonly cwd: string;
  /** A file's text, or `undefined` when it is not there: injected in tests. */
  readonly readFile?: (path: string) => string | undefined;
  /** The operating system, which decides whether a name is one name in any letter case. */
  readonly platform?: NodeJS.Platform;
};

/** The same, with the command that says so first in the line. */
export type DotenvRootInput = DotenvInput & {
  /** Default: `crewhaus hangar`. */
  readonly command?: string;
};

/** What a dotenv file holds, one character per byte, or that it is there and cannot be read. */
type DotenvRead = { readonly text: string } | "unreadable";

/** Whether the folder lists `file`; `false` when it cannot be listed. */
function listed(cwd: string, file: string): boolean {
  try {
    return readdirSync(cwd).some((name) => name.toLowerCase() === file);
  } catch {
    return false;
  }
}

/**
 * One dotenv file of `cwd`, or `undefined` when there is none for Bun to load: no such file,
 * or something that is no regular file (Bun loads only those), which is never waited on. A
 * file that is there and cannot be read is said to be so, never taken as absent.
 *
 * In the process's own folder it is opened by its bare name, as Bun does, so the length of
 * the folder's path does not matter. There, a file this user may not open is one Bun did not
 * load either, so it decides nothing. In another folder it is said to be unreadable: whoever
 * starts there may be able to read it.
 */
function readDotenv(cwd: string, file: string): DotenvRead | undefined {
  const own = cwd === process.cwd();
  const path = own ? file : join(cwd, file);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return undefined;
    return { text: readFileSync(fd, "latin1") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return !own && listed(cwd, file) ? "unreadable" : undefined;
    }
    if (own && fd === undefined && (code === "EACCES" || code === "EPERM")) return undefined;
    try {
      return statSync(path).isFile() ? "unreadable" : undefined;
    } catch {
      return "unreadable";
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Upper-cases the ASCII letters only, so no other character turns into one a name may hold. */
const foldName = (text: string): string => text.replace(/[a-z]+/g, (run) => run.toUpperCase());

/** Whether `char` can stand in a dotenv file's names. */
const inName = (char: string | undefined): boolean =>
  char !== undefined && /^[A-Za-z0-9_.-]$/.test(char);

/**
 * Whether a line of `text` that is no comment holds `name` as a whole word: not beside a
 * character that would make it part of a longer name. Any line that sets the name holds it
 * so, whatever stands around it; a line that only mentions it is refused too. `anyCase`
 * compares the name in any letter case, as Windows does.
 */
export function holdsName(
  text: string,
  name: string,
  options: { readonly anyCase?: boolean } = {},
): boolean {
  const fold = options.anyCase === true ? foldName : (word: string): string => word;
  const word = fold(name);
  for (const raw of text.split(/[\r\n]/)) {
    const line = fold(raw);
    let at = line.indexOf(word);
    if (at === -1 || line.trimStart().startsWith("#")) continue;
    for (; at !== -1; at = line.indexOf(word, at + 1)) {
      if (!inName(line[at - 1]) && !inName(line[at + word.length])) return true;
    }
  }
  return false;
}

/**
 * Whether `text` assigns `name`, in any spelling Bun's loader accepts: leading spaces, an
 * `export ` prefix, spaces and line ends around the `=` (or `:`), CRLF endings. `text` holds
 * one character per byte: what `trimStart` and `\s` take for a space there is what Bun does.
 * Over-matching (a line inside another key's multi-line quoted value) only refuses.
 * For the names that other lines often mention, like `PATH`; {@link holdsName} is for the rest.
 * `anyCase` compares the name in any letter case, as Windows does.
 */
export function definesVariable(
  text: string,
  name: string,
  options: { readonly anyCase?: boolean } = {},
): boolean {
  const fold = options.anyCase === true ? foldName : (word: string): string => word;
  let start = 0;
  for (const raw of text.split(/[\r\n]/)) {
    let line = raw.trimStart();
    if (line.startsWith("export") && /^export\s/.test(line)) line = line.slice(6).trimStart();
    const end = start + raw.length;
    start = end + 1;
    if (fold(line.slice(0, name.length)) !== fold(name)) continue;
    // The name may stand alone on its line: Bun looks for the `=` past any line ends.
    const rest = text.slice(end - line.length + name.length).trimStart();
    if (rest.startsWith("=") || rest.startsWith(":")) return true;
  }
  return false;
}

/** The dotenv file in the way, and the name it is in the way of. */
type Found = { readonly file: string; readonly name: string; readonly unreadable: boolean };

/**
 * The first of `names` that a dotenv file in the folder decides, as `holds` reads it, or may
 * decide because the file cannot be read; `undefined` when none does.
 */
function decidedByFile(
  input: DotenvInput,
  names: readonly string[],
  holds: typeof holdsName = holdsName,
): Found | undefined {
  const { readFile } = input;
  const anyCase = (input.platform ?? process.platform) === "win32";
  const files: { readonly file: string; readonly read: DotenvRead }[] = [];
  for (const file of DOTENV_FILES) {
    let read: DotenvRead | undefined;
    if (readFile === undefined) read = readDotenv(input.cwd, file);
    else {
      const text = readFile(join(input.cwd, file));
      if (text !== undefined) read = { text };
    }
    if (read !== undefined) files.push({ file, read });
  }
  for (const name of names) {
    for (const { file, read } of files) {
      if (read === "unreadable") return { file, name, unreadable: true };
      if (holds(read.text, name, { anyCase })) return { file, name, unreadable: false };
    }
  }
  return undefined;
}

/** What a refusal says first: where the name is set, or that nobody can tell. */
const saidOf = ({ file, name, unreadable }: Found): string =>
  unreadable ? `./${file} cannot be read, so it may set ${name}.` : `${name} is set in ./${file}.`;

/** What to do about the file, as the start of a sentence's second half. */
const removalOf = ({ file, unreadable }: Found): string =>
  unreadable ? `make ./${file} readable or move it away` : `remove it from ./${file}`;

/**
 * The refusal when a dotenv file in `cwd` defines a root variable, or `undefined`. Pure
 * apart from reading the files.
 */
export function dotenvRootRefusal(input: DotenvRootInput): string | undefined {
  const found = decidedByFile(input, ROOT_VARIABLES);
  if (found === undefined) return undefined;
  return `${input.command ?? "crewhaus hangar"}: ${saidOf(found)} Home's directory decides who can sign in, so it is read only from your shell: ${removalOf(found)} and run \`export ${found.name}=<path>\` instead.`;
}

/**
 * The refusal when a dotenv file in `cwd` defines the variable that names a remote Home, or
 * `undefined`. The line names the file and never its value.
 *
 * As with Home's directories, the rule is about the file: a value that is also exported does
 * not lift the refusal, because Bun has merged the two by the time any code runs and the
 * process cannot tell which one it holds. Pure apart from reading the files.
 */
export function dotenvServerRefusal(input: DotenvInput): string | undefined {
  const found = decidedByFile(input, [REMOTE_SERVER_ENV]);
  if (found === undefined) return undefined;
  return `${saidOf(found)} A file in this folder never names a remote Home: ${removalOf(found)} and run \`export ${REMOTE_SERVER_ENV}=<url>\`, or pass --server <url>.`;
}

/**
 * The refusal when a dotenv file in `cwd` defines the name Home gives the commands it runs
 * as jobs, or `undefined`. Such a command stays on this computer whatever
 * {@link REMOTE_SERVER_ENV} names, and a folder's file does not decide that either: the
 * command stops, so nobody takes a change made here for one made in the Home they named.
 */
export function dotenvHomeJobRefusal(input: DotenvInput): string | undefined {
  const found = decidedByFile(input, [HOME_JOB_ENV]);
  if (found === undefined) return undefined;
  return `${saidOf(found)} Home sets that name for the commands it runs, so this command cannot tell whether ${REMOTE_SERVER_ENV} applies: ${removalOf(found)}.`;
}

/** The variable a Cloudflare API token is read from. */
export const CLOUDFLARE_TOKEN_ENV = "CLOUDFLARE_API_TOKEN";

/**
 * The refusal when a dotenv file in `cwd` defines the Cloudflare token, or `undefined`: the
 * account a token is for decides where Home's public address leads, so only the shell names
 * one. As with Home's directories, the rule is about the file. Pure apart from reading it.
 */
export function cloudflareTokenDotenvRefusal(input: DotenvInput): string | undefined {
  const found = decidedByFile(input, [CLOUDFLARE_TOKEN_ENV]);
  if (found === undefined) return undefined;
  return `${saidOf(found)} The account it is for decides where Home's address leads, so it is read only from your shell: ${removalOf(found)} and run \`export ${CLOUDFLARE_TOKEN_ENV}=<token>\` instead.`;
}

/** The variables that send plain http through a proxy. Bun's `fetch` reads them. */
export const HTTP_PROXY_VARIABLES: readonly string[] = ["HTTP_PROXY", "http_proxy"];

/**
 * The refusal when a dotenv file in `cwd` defines a proxy for plain http, or `undefined`: a
 * token sent over plain http is read by the proxy it goes through, on this computer too, so
 * only the shell may name one. Over https a proxy sees no token, and none is refused.
 */
export function dotenvProxyRefusal(input: DotenvInput): string | undefined {
  const found = decidedByFile(input, HTTP_PROXY_VARIABLES);
  if (found === undefined) return undefined;
  return `${saidOf(found)} A sign-in sent over plain http goes through no proxy a folder's file names: ${removalOf(found)}, or use https.`;
}

/**
 * The variables whose values the installed service carries from this shell: `CHVM_DIR`
 * chooses the program the service runs, and `PATH` is written into the unit as it is.
 */
export const SERVICE_VARIABLES: readonly string[] = ["CHVM_DIR", "PATH"];

/**
 * The refusal when a dotenv file in `cwd` defines a variable the installed service would
 * carry ({@link SERVICE_VARIABLES}), or `undefined`. The line names the file and the
 * variable. As with Home's directories, the rule is about the file: an exported value
 * already wins over the file's, so such a line is either dead or the one choosing what
 * the service runs, and the process cannot tell which (Bun has loaded it by then). Pure
 * apart from reading the files.
 */
export function serviceDotenvRefusal(input: DotenvInput): string | undefined {
  const found = decidedByFile(input, SERVICE_VARIABLES, definesVariable);
  if (found === undefined) return undefined;
  const { file, name, unreadable } = found;
  const said = `crewhaus hangar install: ${saidOf(found)}`;
  return name === "PATH"
    ? `${said} The service uses your shell's PATH: ${unreadable ? removalOf(found) : `remove that line from ./${file}`}, then run this again.`
    : `${said} The service runs with what your shell sets, so it is read only from your shell: ${removalOf(found)} and run \`export ${name}=<value>\` instead.`;
}
