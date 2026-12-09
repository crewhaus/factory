/**
 * What judges a merge, read from the base itself: whether the merge commit changes anything
 * that decides how its checks judge it. Run before any check, on the managed clone, with
 * git reads only; nothing in the repository runs.
 *
 * A change is judged by its checks only when it leaves all of these as the base has them:
 * - every path `judgePathsOf` protects for these checks (runner configuration, each
 *   program's configuration files, every path a check's words select);
 * - the existence of every file or directory named like a make target a check names;
 * - every symbolic link (a link can stand in for any protected directory or file);
 * - every path that the files defining a check name: the runner's own files in the base
 *   (Makefile, justfile, `package.json`'s scripts, bunfig, `.npmrc`, test-framework
 *   configuration, Python and Cargo test configuration, `go.mod`) and the files a check's
 *   words name, and, one step further, every path the files they name in turn name. A word
 *   in them that names a path in the base or in the merge result protects that path and
 *   everything below it, and a command in them that a known runner starts protects what its
 *   words select.
 *
 * When that cannot be told (a git read fails, a list or a file is cut, too many files to
 * read), the answer says so and nothing is judged.
 */
import {
  foldProtectedPath,
  judgePathsOf,
  protectedPathMatches,
  runnerOf,
  selectorGlobsOf,
  selectorPathsOf,
} from "@crewhaus/ir";
import type { GitRun } from "@crewhaus/tool-git/run";
import type { GitCall } from "./git";

type Step = (call: GitCall) => Promise<GitRun>;

/** `edited`: the first path the merge changes that decides how a check judges it. */
export type JudgeAnswer = { readonly edited?: string } | { readonly unreadable: true };

/** At most this many files are read as a check's definition; more is a refusal. */
export const MAX_DEFINITION_FILES = 128;
/** Lines per `cat-file --batch-check` call. */
const BATCH = 1000;

const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const JS_RUNNERS = new Set(["bun", "bunx", "npm", "npx", "pnpm", "pnpx", "yarn", "node"]);
const PY_RUNNERS = new Set(["python", "python3", "py", "pytest", "py.test", "tox", "nox"]);

/** How a definition file is read: whole, or only the part a runner reads. */
type Part = "whole" | "scripts" | "pytest-toml" | "pytest-cfg" | "cargo";

/** The base's root files that define how a runner runs, by folded name, and how each is read. */
function rootFilesOf(runner: string): (name: string) => Part | undefined {
  if (runner === "make" || runner === "gmake") {
    return (n) => (["makefile", "gnumakefile"].includes(n) ? "whole" : undefined);
  }
  if (runner === "just") {
    return (n) => (n === "justfile" || n === ".justfile" ? "whole" : undefined);
  }
  if (JS_RUNNERS.has(runner)) {
    return (n) => {
      if (n === "package.json") return "scripts";
      if (["bunfig.toml", ".bunfig.toml", ".npmrc"].includes(n)) return "whole";
      return /^(?:(?:jest|vitest|vite|babel)\.config\.|vitest\.workspace\.|\.babelrc|\.mocharc)/.test(
        n,
      )
        ? "whole"
        : undefined;
    };
  }
  if (PY_RUNNERS.has(runner)) {
    return (n) => {
      if (["pytest.ini", ".pytest.ini", "tox.ini", "noxfile.py"].includes(n)) return "whole";
      if (n === "setup.cfg") return "pytest-cfg";
      if (n === "pyproject.toml") return "pytest-toml";
      return undefined;
    };
  }
  if (runner === "cargo") return (n) => (n === "cargo.toml" ? "cargo" : undefined);
  if (runner === "go") return (n) => (n === "go.mod" || n === "go.work" ? "whole" : undefined);
  return () => undefined;
}

/** The lines of the tables whose header `keep` accepts, from an ini or TOML text. */
function sectionsOf(text: string, keep: (header: string) => boolean): string {
  const out: string[] = [];
  let on = false;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[+\s*([^\]]*?)\s*\]+\s*$/.exec(line);
    if (header !== null) on = keep(header[1] ?? "");
    else if (on) out.push(line);
  }
  return out.join("\n");
}

/** The part of a definition file a runner reads; `undefined` when it cannot be read as one. */
function partOf(text: string, part: Part): string | undefined {
  switch (part) {
    case "whole":
      return text;
    case "scripts": {
      try {
        const scripts = (JSON.parse(text) as { scripts?: unknown }).scripts;
        if (scripts === undefined) return "";
        if (scripts === null || typeof scripts !== "object") return undefined;
        return Object.values(scripts)
          .map((v) => (typeof v === "string" ? v : ""))
          .join("\n");
      } catch {
        return undefined;
      }
    }
    case "pytest-toml":
      return sectionsOf(text, (h) => /^tool\.(?:pytest|tox)\b/.test(h));
    case "pytest-cfg":
      return sectionsOf(text, (h) => /^(?:tool:pytest|pytest|tox\b|testenv)/.test(h));
    case "cargo":
      return [
        sectionsOf(text, (h) => /^(?:test|bench|example)$/.test(h)),
        ...text.split(/\r?\n/).filter((l) => /^\s*build\s*=/.test(l)),
      ].join("\n");
  }
}

/** Every word of a definition text that may name a path, as written. */
function tokensOf(text: string): string[] {
  return text
    .split(/[\s"'`=,;:&|()[\]{}<>$]+/)
    .map((t) => t.replace(/^[@+-]+/, ""))
    .filter((t) => t !== "" && t.length <= 1024);
}

/** The commands of a definition text, each as an argv, with make's and the shell's prefixes gone. */
function commandsOf(text: string): string[][] {
  const commands: string[][] = [];
  for (const piece of text.split(/\r?\n|;|&&|\|\||\||`|\$\(|\(|\)/)) {
    const words = piece
      .replace(/["']/g, " ")
      .split(/\s+/)
      .filter((w) => w !== "");
    while (words.length > 0) {
      const w = (words[0] ?? "").replace(/^[@+-]+/, "");
      if (w === "" || w.endsWith(":") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
        words.shift();
        continue;
      }
      if (["exec", "env", "command", "time", "then", "do", "else"].includes(w)) {
        words.shift();
        continue;
      }
      words[0] = w;
      break;
    }
    if (words.length > 0) commands.push(words);
  }
  return commands;
}

/** A command's program is one Home knows how to read the words of. */
function knownProgram(argv: readonly string[]): boolean {
  const last = (argv[0] ?? "").split(/[\\/]/).at(-1) ?? "";
  return runnerOf(argv) !== undefined || SHELLS.has(foldProtectedPath(last));
}

/** A path relative to a directory, `..` resolved; `undefined` when it leaves the repository. */
function joined(dir: string, word: string): string | undefined {
  const parts: string[] = dir === "" ? [] : dir.split("/");
  for (const part of word.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length === 0 ? undefined : parts.join("/");
}

export async function judgeEdited(input: {
  readonly step: Step;
  readonly repoDir: string;
  readonly baseSha: string;
  readonly commit: string;
  readonly declared: readonly (readonly string[])[];
  readonly heldOut: readonly (readonly string[])[];
}): Promise<JudgeAnswer> {
  const { step, repoDir, baseSha, commit, declared, heldOut } = input;
  const unreadable = { unreadable: true } as const;
  const checks = [...declared, ...heldOut];

  // What the merge changes, with each side's file mode.
  const diff = await step({
    repoDir,
    args: ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", baseSha, commit],
  });
  if (diff.code !== 0 || diff.timedOut || diff.truncated) return unreadable;
  const changed: string[] = [];
  const fields = diff.stdout.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i] ?? "";
    const path = fields[i + 1] ?? "";
    if (!meta.startsWith(":") || path === "") return unreadable;
    const [oldMode, newMode] = meta.slice(1).split(" ");
    // A link stands in for whatever it points at: never judged by the checks.
    if (oldMode === "120000" || newMode === "120000") return { edited: path };
    changed.push(path);
  }
  if (changed.length === 0) return {};

  /** The first changed path one of these globs matches. */
  const hit = (globs: readonly string[]): string | undefined =>
    changed.find((path) => globs.some((glob) => protectedPathMatches(glob, path)));

  const protectedHit = hit(judgePathsOf({ checks: declared, heldOut }).paths);
  if (protectedHit !== undefined) return { edited: protectedHit };

  /** What each path is in a revision: `blob`, `tree`, `commit`, or absent. */
  const kinds = async (
    rev: string,
    paths: readonly string[],
  ): Promise<Map<string, string> | undefined> => {
    const out = new Map<string, string>();
    for (let at = 0; at < paths.length; at += BATCH) {
      const chunk = paths.slice(at, at + BATCH);
      const got = await step({
        repoDir,
        args: ["cat-file", "--batch-check"],
        stdin: `${chunk.map((p) => `${rev}:${p}`).join("\n")}\n`,
      });
      if (got.code !== 0 || got.timedOut || got.truncated) return undefined;
      const lines = got.stdout.split("\n");
      if (lines.at(-1) === "") lines.pop();
      if (lines.length !== chunk.length) return undefined;
      for (const [k, line] of lines.entries()) {
        const m = /^[0-9a-f]{40,64} (blob|tree|commit|tag) \d+$/.exec(line);
        if (m !== null) out.set(chunk[k] ?? "", m[1] ?? "");
      }
    }
    return out;
  };

  // A make target's own name: a file or directory by it decides whether its recipe runs.
  const targets = [...new Set(checks.flatMap((argv) => selectorPathsOf(argv).targets))];
  if (targets.length > 0) {
    const before = await kinds(baseSha, targets);
    const after = await kinds(commit, targets);
    if (before === undefined || after === undefined) return unreadable;
    const moved = targets.find((t) => before.has(t) !== after.has(t));
    if (moved !== undefined) return { edited: moved };
  }

  // The files that define the checks, as the base has them.
  const root = await step({ repoDir, args: ["ls-tree", "-z", "--name-only", baseSha] });
  if (root.code !== 0 || root.timedOut || root.truncated) return unreadable;
  const rootNames = root.stdout.split("\0").filter((n) => n !== "");
  const definitions = new Map<string, Part>();
  for (const argv of checks) {
    const last = (argv[0] ?? "").split(/[\\/]/).at(-1) ?? "";
    const runner = runnerOf(argv) ?? foldProtectedPath(last);
    const partFor = rootFilesOf(runner);
    for (const name of rootNames) {
      const part = partFor(foldProtectedPath(name));
      if (part !== undefined) definitions.set(name, part);
    }
    if (runner === "cargo") {
      for (const p of [".cargo/config.toml", ".cargo/config"]) definitions.set(p, "whole");
    }
    const selected = selectorPathsOf(argv);
    for (const word of [...selected.contains, ...selected.targets]) {
      if (!definitions.has(word)) definitions.set(word, "whole");
    }
  }

  /** Words a runner reads as paths or filters: every path holding one is judged. */
  const words = new Set<string>();
  /** Paths the definitions name: each, and everything below it, is judged. */
  const paths = new Set<string>();
  const read = new Set<string>();
  /** Reads these files from the base; answers the paths their words name, as candidates. */
  const readAll = async (files: readonly [string, Part][]): Promise<string[] | undefined> => {
    const present = await kinds(
      baseSha,
      files.map(([p]) => p),
    );
    if (present === undefined) return undefined;
    const candidates: string[] = [];
    for (const [path, part] of files) {
      if (present.get(path) !== "blob" || read.has(path)) continue;
      read.add(path);
      if (read.size > MAX_DEFINITION_FILES) return undefined;
      const blob = await step({ repoDir, args: ["cat-file", "blob", `${baseSha}:${path}`] });
      if (blob.code !== 0 || blob.timedOut || blob.truncated) return undefined;
      if (blob.stdout.includes("\0")) continue;
      const text = partOf(blob.stdout, part);
      if (text === undefined) return undefined;
      for (const argv of commandsOf(text)) {
        if (knownProgram(argv)) for (const w of selectorPathsOf(argv).contains) words.add(w);
      }
      const dir = path.split("/").slice(0, -1).join("/");
      for (const token of tokensOf(text)) {
        for (const p of [joined("", token), dir === "" ? undefined : joined(dir, token)]) {
          if (p !== undefined) candidates.push(p);
        }
      }
    }
    return [...new Set(candidates)];
  };
  /** The candidates that name a path in the base or in the merge result. */
  const named = async (candidates: readonly string[]): Promise<string[] | undefined> => {
    const before = await kinds(baseSha, candidates);
    const after = await kinds(commit, candidates);
    if (before === undefined || after === undefined) return undefined;
    const found = candidates.filter((p) => before.has(p) || after.has(p));
    for (const p of found) paths.add(p);
    return found.filter((p) => before.get(p) === "blob");
  };

  const first = await readAll([...definitions.entries()]);
  if (first === undefined) return unreadable;
  const next = await named(first);
  if (next === undefined) return unreadable;
  // One step further: what the files a definition names name in turn.
  const second = await readAll(next.map((p) => [p, "whole"] as [string, Part]));
  if (second === undefined) return unreadable;
  if ((await named(second)) === undefined) return unreadable;

  const textHit = hit([
    ...[...words].flatMap((w) => selectorGlobsOf(w)),
    ...[...paths].flatMap((p) => selectorGlobsOf(p).slice(0, 2)),
  ]);
  return textHit !== undefined ? { edited: textHit } : {};
}
