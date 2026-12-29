/**
 * Whether an allow's argument part narrows what a tool may be given, told by the kind of
 * value the tool says decides where it acts. No list of values is tried: each kind says which
 * part of a value has to be written out, so a pattern is as wide as what it leaves open.
 *
 * | Kind | Narrow when |
 * |---|---|
 * | `id`, `text` | it is one whole value, with no wildcard |
 * | `url` | it is one whole address, or its host is written out after `://`, or ends in a name of its own (`*.example.com`, never `*.com`) |
 * | `recipient` | it is one whole address, or whose it is is written out (`acme/*`, `*@example.com`) |
 * | `path` | its first folder in the harness is written out, and nothing else the tool takes (an address, a command) could begin like it |
 * | `command` | each of its commands is written out whole, or the program it runs is; a shell's own word and the runners listed here (`bash`, `npx`, `sudo`) with their `run` are none |
 * | any other, or none | never |
 *
 * The runners are the ones this release knows, not every program that can run another. And a
 * program that is named may do with its own arguments whatever it does: `git *` and `find *`
 * name one. A name below which many people register their own (`*.github.io`) counts as a name
 * like any other: what makes an added allow safe to activate is the owner's approval of the
 * change, not this table.
 *
 * Pure.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, posix, relative, resolve } from "node:path";
import { COMMAND_WRAPPER_PROGRAMS } from "@crewhaus/tool-categories";
import {
  INTERPRETER_PROGRAMS,
  SHELL_PROGRAMS,
  WRAPPER_PROGRAMS,
} from "@crewhaus/tool-permission-matcher";

/** A `*` and a `?` of a pattern, once what is escaped in it is written as itself. */
const RUN = "\u0001";
const ONE = "\u0002";
const OPEN = new RegExp(`[${RUN}${ONE}]`);

const unescaped = (glob: string): string =>
  glob.replace(/\\([*?\\])|[*?]/g, (at, literal: string | undefined) =>
    literal !== undefined ? literal : at === "*" ? RUN : ONE,
  );

const isWritten = (text: string): boolean => text !== "" && !OPEN.test(text);

/** Whether a host is written out, or as far as the name somebody registered. */
function isNamedHost(given: string): boolean {
  const host = given.replace(new RegExp(`:[\\d${RUN}${ONE}]+$`), "");
  // A run that crosses a slash may end the host wherever it likes, and a login hides it.
  if (given.includes(`${RUN}${RUN}`) || host.includes("@")) return false;
  if (host.includes(":") && !/^\[[\da-f:.]+\]$/i.test(host)) return false;
  if (!OPEN.test(host)) return host !== "";
  const labels = host.split(".");
  const open = labels.findLastIndex((label) => !isWritten(label));
  const own = labels.slice(open + 1);
  const [last = "", before = ""] = [...own].reverse();
  if (/^\d*$/.test(last)) return false;
  // `co.uk` and its like are a country's, not a name.
  const isCountrys = last.length === 2 && before.length <= 3;
  return own.length >= (isCountrys ? 3 : 2);
}

/** A scheme as written, or `http*`: a wider one may hold an address of its own. */
const SCHEME = new RegExp(`^(?:[a-z][a-z\\d+.-]*|http[${RUN}${ONE}])$`, "i");

function isNamedUrl(text: string): boolean {
  const [scheme = "", rest] = text.split(/:\/\/(.*)/s);
  // Without `://` nothing says where a host begins: only a whole address names a place.
  if (rest === undefined) return isWritten(text) && /^[a-z][a-z\d+.-]*:[^/]/i.test(text);
  return SCHEME.test(scheme) && isNamedHost(rest.split(/[/?#]/)[0] ?? "");
}

function isNamedRecipient(text: string): boolean {
  if (isWritten(text)) return true;
  // What the address is of, and the sign before it, are its form and name nobody.
  const own = text.replace(/^[a-z]+:/i, "");
  const at = own.lastIndexOf("@");
  if (at > 0) return isNamedHost(own.slice(at + 1));
  const [owner = ""] = own.replace(/^[#@+]/, "").split("/");
  return own.includes("/") && isWritten(owner);
}

const realOf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Whether `inner` is `outer`, or lies in it. */
function within(inner: string, outer: string): boolean {
  const rel = relative(outer, inner);
  return rel === "" || (rel !== ".." && !/^\.\.[\\/]/.test(rel) && !isAbsolute(rel));
}

function isNamedPath(text: string, harnessDir: string): boolean {
  const names = text.split(/[\\/]/).filter((name) => name !== "" && name !== ".");
  if (names.includes("..")) return false;
  if (!/^(?:[\\/]|[A-Za-z]:[\\/])/.test(text)) return isWritten(names[0] ?? "");
  // A place written from the root covers the harness when it is one the harness lies in.
  const open = names.findIndex((name) => !isWritten(name));
  const written = open === -1 ? names : names.slice(0, open);
  const from = /^[A-Za-z]:/.test(text) ? written.join("/") : `/${written.join("/")}`;
  return ![resolve(harnessDir), realOf(harnessDir)].some((dir) => within(dir, from));
}

/** Words of the shell itself that stand before a command. */
const BEFORE_A_COMMAND: ReadonlySet<string> = new Set(
  "! { ( if elif while until then else do".split(" "),
);
/** Words of the shell itself after which no program is named where one usually is. */
const SHELL_WORDS: ReadonlySet<string> = new Set(
  "for case esac select function coproc } ) fi done [[ ((".split(" "),
);

const wordsOf = (text: string): ReadonlySet<string> => new Set(text.split(" "));

/**
 * Programs whose arguments are a line, a script or a command after words of their own. What
 * follows one is never read as a program, so only a command written out whole names it.
 */
const LINE_RUNNERS: ReadonlySet<string> = wordsOf(
  "eval trap su runuser sg ssh watch script parallel concurrently npm-run-all entr at batch hyperfine " +
    "arch chroot chrt taskset flock cmd pwsh powershell awk gawk mawk nawk " +
    "gosu su-exec setpriv setuidgid s6-setuidgid chpst bwrap firejail cgexec numactl setarch " +
    "screen tmux byobu zellij dtach abduco reflex nodemon watchexec foreman overmind honcho pm2 " +
    "forever socat start-stop-daemon launchctl gdb valgrind perf xvfb-run dbus-run-session",
);

/** Programs that run the script or the program their next word names. */
const RUNNERS: ReadonlySet<string> = new Set([
  ...SHELL_PROGRAMS,
  ...WRAPPER_PROGRAMS,
  ...INTERPRETER_PROGRAMS,
  ...COMMAND_WRAPPER_PROGRAMS,
  ...wordsOf(
    "python pypy ipython expect tclsh wish npm pnpm yarn uv poetry pipenv pipx bundle rye pdm " +
      "hatch conda mamba mise direnv toybox pkexec run0 systemd-run fakeroot strace ltrace rlwrap " +
      "rbash rksh rzsh oksh nu elvish xonsh tini dumb-init catchsegv eatmydata torsocks torify " +
      "proxychains proxychains4 faketime",
  ),
]);

/** What a runner calls running something: the word after it is what runs. */
const RUNS_NEXT: ReadonlySet<string> = wordsOf(
  "run run-script rum urn x exec dlx task tool create init innit",
);

/** Runners that keep what they run in packages, and take these options before its name. */
const PACKAGE_RUNNERS: ReadonlySet<string> = wordsOf("npm npx pnpm pnpx yarn bun bunx uv uvx");
const PLAIN_OPTIONS: ReadonlySet<string> = wordsOf("-y --yes --frozen");
const PLACE_OPTIONS: ReadonlySet<string> = wordsOf("--prefix --filter --cwd");

/**
 * Programs that do something of their own with most words, and run what follows after these.
 * What runs is named only behind a `--`, since options of theirs stand before it.
 */
const RUN_AFTER: Readonly<Record<string, ReadonlySet<string>>> = {
  ...Object.fromEntries(
    ["docker", "podman", "nerdctl", "docker-compose", "podman-compose"].map(
      (name) => [name, wordsOf("exec run")] as const,
    ),
  ),
  ...Object.fromEntries(
    ["kubectl", "oc"].map((name) => [name, wordsOf("exec run debug")] as const),
  ),
  ...Object.fromEntries(
    ["op", "doppler", "dotenvx", "infisical", "chamber", "aws-vault", "teller", "varlock"].map(
      (name) => [name, wordsOf("run exec")] as const,
    ),
  ),
  direnv: wordsOf("exec"),
  mise: wordsOf("exec x"),
  npm: wordsOf("explore"),
  yarn: wordsOf("workspaces"),
  find: wordsOf("-exec -execdir -ok -okdir"),
  fd: wordsOf("-x -X --exec --exec-batch"),
};

/** Python modules that run code or a script their arguments, or their input, hold. */
const CODE_MODULES: ReadonlySet<string> = wordsOf(
  "timeit trace cprofile profile pdb runpy code asyncio",
);

/** A program's word: no option, and nothing in it a shell reads as anything else. */
const isPlainWord = (word: string): boolean => /^(?!-)[\p{L}\p{N}_@%+.,:/~-]+$/u.test(word);

/** A device a program reads its input by, as if it were a file. */
const isDevice = (word: string): boolean =>
  /^(?:\/|(?:\.\.\/)+)(?:dev|proc)\//i.test(posix.normalize(word));

/** What a program is called: no folder, ending or version. */
const nameOf = (word: string): string =>
  (word.split("/").at(-1) ?? "")
    .toLowerCase()
    .replace(/(?<=.)@.*$/, "")
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/, "")
    .replace(/(?<=[a-z])[-.]?\d[\d.]*$/, "");

const isListed = (name: string): boolean =>
  RUNNERS.has(name) || LINE_RUNNERS.has(name) || Object.hasOwn(RUN_AFTER, name);

/** The same, by the name these lists have: `gtimeout` is what macOS calls GNU's `timeout`. */
function calledOf(word: string): string {
  const name = nameOf(word);
  const plain = name.replace(/^g/, "");
  return !isListed(name) && isListed(plain) ? plain : name;
}

/** Whether the words of one command that has a wildcard name the program it runs. */
function isNamedProgram(words: readonly string[]): boolean {
  const [program = "", ...rest] = words;
  if (BEFORE_A_COMMAND.has(program)) return isNamedProgram(rest);
  if (SHELL_WORDS.has(program)) return false;
  // What is set for a program stands before it.
  if (/^[A-Za-z_]\w*=/.test(program)) return isWritten(program) && isNamedProgram(rest);
  if (!isPlainWord(program) || isDevice(program)) return false;
  const called = calledOf(program);
  if (called === "" || LINE_RUNNERS.has(called)) return false;
  const after = Object.hasOwn(RUN_AFTER, called) ? RUN_AFTER[called] : undefined;
  if (after !== undefined && rest.some((word) => after.has(word))) {
    const end = rest.indexOf("--");
    return end !== -1 && rest.slice(0, end).every(isWritten) && isNamedProgram(rest.slice(end + 1));
  }
  if (!RUNNERS.has(called)) return true;
  // How long it may take stands before what `timeout` runs.
  if (called === "timeout") return isPlainWord(rest[0] ?? "") && isNamedNext(called, rest.slice(1));
  return isNamedNext(called, rest);
}

/** The words after a runner without the options that change nothing about what it runs. */
function afterOptions(runner: string, words: readonly string[]): readonly string[] {
  if (!PACKAGE_RUNNERS.has(runner)) return words;
  let from = 0;
  for (;;) {
    const [option = "", given] = (words[from] ?? "").split(/=(.*)/s);
    if (PLAIN_OPTIONS.has(option) && given === undefined) from += 1;
    else if (PLACE_OPTIONS.has(option) && isPlainWord(given ?? words[from + 1] ?? "")) {
      from += given === undefined ? 2 : 1;
    } else return words.slice(from);
  }
}

/** The same for what stands after a runner. */
function isNamedNext(runner: string, given: readonly string[]): boolean {
  const words = afterOptions(runner, given);
  const [first = "", ...rest] = words;
  if (first === "--") return !(rest[0] ?? "-").startsWith("-") && isNamedNext(runner, rest);
  if (first === "-m" && /^(?:python|pypy)$/.test(runner)) {
    return !CODE_MODULES.has(nameOf(rest[0] ?? "")) && isNamedProgram(rest);
  }
  if (first.startsWith("-") || first === "eval") return false;
  // One package of several, or all of them: what runs there comes after.
  if (runner === "yarn" && first === "workspace") {
    return isPlainWord(rest[0] ?? "") && isNamedNext(runner, rest.slice(1));
  }
  if (runner === "pnpm" && /^(?:recursive|multi|m)$/.test(first)) return isNamedNext(runner, rest);
  if (!RUNS_NEXT.has(first)) return isNamedProgram(words);
  // Bun's own `exec` takes a line.
  return !(runner === "bun" && first === "exec") && isNamedNext(runner, rest);
}

/** What stands between two commands: no `&` or `|` of a redirection (`2>&1`, `&>`, `>|`). */
const BETWEEN = /(&&|\|\||[;\n]|(?<![<>])(?:\||&(?!>)))/;

/** What ends a command of the shell's own, and runs nothing. */
const ENDS_A_COMMAND: ReadonlySet<string> = wordsOf("fi done esac } )");

/**
 * Whether a command that reads another one's output, and is written out whole, still says what
 * runs: a runner may take that from its input.
 */
function isNamedReader(words: readonly string[]): boolean {
  const [program = "", ...rest] = words;
  if (rest.length === 0 && ENDS_A_COMMAND.has(program)) return true;
  // What awk runs is its first word, unless it is told to read that from somewhere.
  if (/^[gmn]?awk$/.test(nameOf(program)) && isPlainWord(program)) {
    return !rest.some((word) => /^-(?:[fEi]|-(?:file|exec|include))/.test(word));
  }
  return isNamedProgram(words);
}

/** One command as a pattern has it. `fed`: another command's output may be what it reads. */
function isNamedPiece(piece: string, fed: boolean): boolean {
  const words = piece.split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return false;
  // A command in another one's words reads the same input.
  if (fed && /[`]|[$<>]\(/.test(piece)) return false;
  if (!words.every(isWritten)) return isNamedProgram(words);
  return !fed || isNamedReader(words);
}

function isNamedCommand(text: string): boolean {
  const parts = text.split(BETWEEN);
  // A command of the shell's own goes on over several parts, and all of it reads the input.
  const fedFrom = parts.indexOf("|");
  return parts.every((part, i) => i % 2 === 1 || isNamedPiece(part, fedFrom !== -1 && i > fedFrom));
}

/**
 * Whether a pattern that names a folder could name what else the tool takes: an address, whose
 * scheme reads as a folder, or a command, which may begin with any program outside the harness
 * or go on after a blank.
 */
function isOtherKind(text: string, kinds: readonly string[], harnessDir: string): boolean {
  const isAbsolutePath = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(text);
  if (kinds.includes("url") && !isAbsolutePath && /^[^\\/]*:/.test(text)) return true;
  if (!kinds.includes("command")) return false;
  const written = text.slice(0, `${text}${RUN}`.search(OPEN));
  const isOwn = [resolve(harnessDir), realOf(harnessDir)].some((dir) => within(written, dir));
  return /\s/.test(text) || (isAbsolutePath && !isOwn);
}

/**
 * Whether an allow with this argument part (`null`: none) lets a tool act only on what is
 * named in it. `kinds` are what decides where the tool acts.
 *
 * First consumer: the check of a build before it is activated.
 */
export function isScopedAllow(
  argGlob: string | null,
  kinds: readonly string[],
  harnessDir: string,
): boolean {
  if (argGlob === null) return false;
  const text = unescaped(argGlob.trim());
  return kinds.some((kind) => {
    switch (kind) {
      case "id":
      case "text":
        return isWritten(text);
      case "url":
        return isNamedUrl(text);
      case "recipient":
        return isNamedRecipient(text);
      case "path":
        return !isOtherKind(text, kinds, harnessDir) && isNamedPath(text, harnessDir);
      case "command":
        return isNamedCommand(text);
      default:
        return false;
    }
  });
}

/**
 * What an allow that is not scoped leaves open, and what would name it, for its owner.
 *
 * First consumer: the finding of the same check.
 */
export function whatIsOpen(
  argGlob: string | null,
  kinds: readonly string[],
): { readonly on: string; readonly fix: string } {
  const text = unescaped((argGlob ?? "").trim());
  if (new RegExp(`^[${RUN}${ONE}]*$`).test(text)) {
    return { on: "on anything", fix: "Name what it may reach" };
  }
  return kinds.includes("command")
    ? {
        on: "to run more than one program",
        fix: "Write out the program it runs, with a space before any *, and right after a program that runs others (npx, sudo). Or write the whole command",
      }
    : { on: "on more than it names", fix: "Name what it may reach" };
}
