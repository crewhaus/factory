/**
 * Every way a tool package starts a process, with how it marks what it starts, or why it
 * needs no marker.
 *
 * The rule: a tool that starts a program the project chooses (its linter, a test suite, a
 * git hook, the agent's own command) passes the child's finished environment through
 * `agentChildEnv` (`@crewhaus/tool-safety/env`). The child then carries the tool's name in
 * `CREWHAUS_AGENT_TOOL` and an empty `CREWHAUS_SERVER`, which `crewhaus` reads. It is a
 * marker, not a boundary: a program can change either name for what it starts itself.
 *
 * Two reviewed lists, and each fails on an entry that is missing or no longer true:
 *
 * - {@link REVIEWED}: the files that start a process themselves, with the number of starts
 *   in each, so one more start in a listed file is reviewed too;
 * - {@link BORROWED}: what a tool takes from a file that can start one for it, in another
 *   package or in its own runner of fixed programs. These files are found by reading every
 *   package, not from a list of function names: a file that starts a process, and each file
 *   of the same package that imports one, down to the names it exports.
 *
 * A start is found without a list of the ways to write one ({@link bunStartsIn}): every use
 * of `Bun`, and everything taken from the module `bun`, counts as a start unless it is a
 * member known to start nothing ({@link STARTS_NOTHING}), a type, or a question whether `Bun`
 * is there. A use that only reads is listed in {@link ONLY_READS} once somebody has looked.
 *
 * What this cannot see: a start by a package that itself only hands the call on to a third
 * one, what a listed file passes to a runner it already uses, a name or a module's name put
 * together or kept in a value while the program runs, code made from text, and a start by
 * another module of the runtime than `bun` and `child_process`.
 * The behaviour itself is tested in each package, with a real child in a folder whose `.env`
 * sets both names.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, posix, sep } from "node:path";
import ts from "typescript";
import { isTestOnly } from "./test-only";

const ROOT = dirname(import.meta.dir);

/** The members of `Bun`, and the names of the module `bun`, that start no process. */
const STARTS_NOTHING: ReadonlySet<string> = new Set([
  "CryptoHasher",
  "Glob",
  "TOML",
  "Transpiler",
  "YAML",
  "deepEquals",
  "file",
  "gunzipSync",
  "hash",
  "listen",
  "main",
  "semver",
  "serve",
  "sleep",
  "version",
  "write",
]);

/** Files that keep `Bun` itself under another name, how often, and what they do with it. */
const ONLY_READS: Readonly<Record<string, { readonly uses: number; readonly why: string }>> = {
  "packages/eval-runner/src/index.ts": { uses: 1, why: "reads Bun's version, when it is there" },
  "packages/permission-engine/src/index.ts": {
    uses: 1,
    why: "reads which file the process was started with",
  },
};

/** The other ways a source file starts a process, each with a line that must be found. */
const RUNNERS: ReadonlyArray<{ readonly pattern: RegExp; readonly planted: string }> = [
  { pattern: /\bchild_process\b/, planted: 'import { execFile } from "node:child_process";' },
  { pattern: /\bspawnBounded\b/, planted: "const r = await spawnBounded({ cmd: argv });" },
  {
    pattern: /\brunToEnd\b/,
    planted: "const r = runToEnd({ cmd: argv, timeoutMs, maxOutputBytes });",
  },
];

/** One hit for each call of a runner, and for each place that declares one. */
const RUNNER_CALLS = /\b(function\s+)?(?:spawnBounded|runToEnd)\s*\(/g;
/** The same under a bare name, in a file that takes one from `bun` or `child_process`. */
const BARE_CALLS =
  /(?<![.\w])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(|(?<![\w$])\$`/g;

type Review = {
  /** How many places in the file start a process: one more is reviewed as a new file is. */
  readonly starts: number;
} & (
  | { /** The child is marked; how its environment gets there. */ readonly marks: string }
  | { /** The child is not marked; why it needs no marker. */ readonly none: string }
);

const FIXED = "starts fixed programs only, with a small environment of its own";

const REVIEWED: Readonly<Record<string, Review>> = {
  "packages/tool-bash/src/index.ts": {
    starts: 2,
    marks: "agentToolEnv, for both ways Bash runs a command",
  },
  "packages/tool-code/src/run.ts": {
    starts: 1,
    marks: "runProcess, over both of its environments",
  },
  "packages/tool-fsx/src/proc.ts": {
    starts: 1,
    marks: "runProcess, over the whole environment tar and zip get",
  },
  "packages/tool-git/src/git-run.ts": {
    starts: 1,
    marks: "runGit, over each of its three environments",
  },
  "packages/tool-media/src/proc.ts": {
    starts: 1,
    marks: "runProcess, over the whole environment ffprobe gets",
  },
  "packages/tool-proc/src/registry.ts": {
    starts: 1,
    marks: "given what lib/env.ts's buildSpawnEnv returned",
  },
  "packages/tool-proc/src/spawn.ts": {
    starts: 1,
    marks: "given what lib/env.ts's buildSpawnEnv returned",
  },
  "packages/tool-work/src/workspace/checks.ts": {
    starts: 2,
    marks:
      "localCheckRunner, when an agent's tool asked for the check; taskkill is a fixed program",
  },

  "packages/tool-cron/src/lib/run.ts": {
    starts: 1,
    none: `${FIXED}: the operating system's schedulers`,
  },
  "packages/tool-desktop/src/run.ts": { starts: 2, none: `${FIXED}: the desktop's own helpers` },
  "packages/tool-host/src/run.ts": {
    starts: 1,
    none: `${FIXED}: probes that read this computer`,
  },
  "packages/tool-hostfs/src/run.ts": {
    starts: 1,
    none: `${FIXED}: the operating system's file search`,
  },
  "packages/tool-pkgmgr/src/run.ts": {
    starts: 1,
    none: `${FIXED}: the system's package managers`,
  },
  "packages/tool-secrets/src/lib/run.ts": {
    starts: 1,
    none: `${FIXED}: the password managers' own commands`,
  },

  "packages/tool-safety/src/streams/spawn.ts": {
    starts: 2,
    none: "the shared way to run a program: its callers choose the environment and are listed here themselves",
  },
  "packages/tool-safety/src/streams/run-to-end.ts": {
    starts: 2,
    none: "the shared way to run a program synchronously: its callers choose the environment and are listed here themselves",
  },
  "packages/tool-safety/src/streams/process-tree.ts": {
    starts: 2,
    none: `${FIXED}: the system's own process listing, to a file or through a pipe`,
  },
  "packages/tool-safety/src/streams/index.ts": { starts: 0, none: "passes that one on" },
};

/** Its `spawnBounded` and `runToEnd` are among the patterns, so whoever calls one is found by that. */
const SHARED = "tool-safety";

const CONTAINER =
  "a container is given none of this process's environment, so neither name is in it";

/**
 * What a tool takes from a file that can start a process for it: who takes it, from where,
 * the names, and what comes of them. A name that only reads or plans is listed too, because
 * its file, or one that file imports, starts a process as well.
 */
const BORROWED: Readonly<
  Record<string, { readonly names: readonly string[]; readonly why: string }>
> = {
  "tool-changeset -> tool-git": {
    names: [
      "bareRefusal",
      "inheritedIndexEnv",
      "locateRepository",
      "probeRepositoryFilters",
      "runGit",
    ],
    why: "runGit marks every git it starts; DiffLint gives its name",
  },
  "tool-code-execution -> sandbox": {
    names: ["SANDBOX_DEFAULT_TIMEOUT_MS", "createSandbox", "sandboxAvailableFromEnv"],
    why: `${CONTAINER}; the noop backend is chosen only by trusted code`,
  },
  "tool-distribution -> single-binary-cli": {
    names: [
      "BUILD_MATRIX",
      "CREWHAUS_PRODUCT",
      "formatTarget",
      "renderDebianControl",
      "renderHomebrewFormula",
      "renderScoopManifest",
      "renderWingetManifest",
    ],
    why: "renders package manifests as text and starts nothing",
  },
  "tool-fleet -> harness-supervisor": {
    names: [
      "bundleStaleness",
      "compileIfStale",
      "compileOutDir",
      "createProcessOps",
      "hookLogPath",
      "readHookRunLog",
      "resolveHookCommand",
      "runPrepareCommand",
    ],
    why: "compileIfStale and runPrepareCommand are given spawnEnv's environment (lib/bundle.ts), which is marked; createProcessOps runs the system's own process listing; the others read files",
  },
  "tool-harness-synthesizer -> sandbox": {
    names: ["createSandbox"],
    why: `${CONTAINER}; the noop backend is refused`,
  },
  "tool-project -> tool-git": {
    names: ["runGit"],
    why: "runGit marks every git it starts",
  },
  "tool-project -> tool-work": {
    names: ["createWorkspaceEngine", "syncOutcomes"],
    why: "used to sync a clone and to read outcomes: git through runGit, and no project check",
  },
  "tool-proof -> sandbox": {
    names: ["createSandbox", "sandboxAvailableFromEnv"],
    why: `${CONTAINER}; the checkers refuse the noop backend`,
  },
  "tool-work -> sandbox": {
    names: ["createSandbox", "resolveSandboxBackend", "sandboxAvailableFromEnv"],
    why: CONTAINER,
  },
  "tool-work -> tool-git": {
    names: ["runGit"],
    why: "runGit marks every git it starts",
  },
  "packages/tool-cron/src/index.ts -> run.ts": {
    names: ["_setRunner", "checkArgument", "isMissingProgram", "runHost", "unreadableReason"],
    why: "starts the operating system's schedulers only",
  },
  "packages/tool-desktop/src/host.ts -> run.ts": {
    names: ["_realHostAllowed", "_runnerInstalled"],
    why: "asks whether a test's runner is in place",
  },
  "packages/tool-desktop/src/index.ts -> run.ts": {
    names: [
      "_allowRealHost",
      "_resetRunSeams",
      "_setDetacher",
      "_setRunner",
      "capText",
      "detachHostCommand",
      "runHostCommand",
    ],
    why: "starts what lib/ planned: the desktop's own helpers",
  },
  "packages/tool-host/src/index.ts -> run.ts": {
    names: ["ALL_HOST_COMMANDS", "HOST_COMMANDS", "_setRunner", "hostSpawnEnv", "runHostCommand"],
    why: "starts a command from HOST_COMMANDS only",
  },
  "packages/tool-hostfs/src/index.ts -> run.ts": {
    names: ["_setRunner", "runHostCommand"],
    why: "starts the operating system's file search only",
  },
  "packages/tool-pkgmgr/src/host.ts -> run.ts": {
    names: ["_runnerInstalled"],
    why: "asks whether a test's runner is in place",
  },
  "packages/tool-pkgmgr/src/index.ts -> run.ts": {
    names: ["_setRunner"],
    why: "a test's runner",
  },
  "packages/tool-pkgmgr/src/lib/query.ts -> run.ts": {
    names: ["runHostCommand"],
    why: "starts the system's package managers only",
  },
  "packages/tool-secrets/src/index.ts -> run.ts": {
    names: ["_setRunner", "runCommand"],
    why: "starts the password managers' own commands only",
  },
  "packages/tool-secrets/src/lib/resolve.ts -> run.ts": {
    names: ["runCommand"],
    why: "starts the password managers' own commands only",
  },
};

/** `read`, once for each text. */
function once<T>(read: (source: string) => T): (source: string) => T {
  const known = new Map<string, T>();
  return (source) => {
    const before = known.get(source);
    if (before !== undefined) return before;
    const now = read(source);
    known.set(source, now);
    return now;
  };
}

/** A line that is only comment: no code follows the end of one, and no generator's `*` is one. */
const COMMENT_LINE = /^\s*(?:\/\/|(?!.*\*\/\s*\S)(?:\/\*|\*(?![\w[$])))/;

/** `source` without the lines that are only comment. */
const codeOf = once((source: string): string =>
  source
    .split("\n")
    .filter((line) => !COMMENT_LINE.test(line))
    .join("\n"),
);

/** Whether every `Bun` in `code` is followed by a member that starts nothing. */
function plainUseOnly(code: string): boolean {
  if (/["'`]bun["'`]/.test(code)) return false;
  for (const { index } of code.matchAll(/\bBun\b/g)) {
    const member = /^\??\.(\w+)/.exec(code.slice(index + 3, index + 40))?.[1];
    if (member === undefined || !STARTS_NOTHING.has(member)) return false;
  }
  return true;
}

const COMPARES: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.InKeyword,
]);

/** Whether `node`, which stands for `Bun`, is only asked about, or a member starts nothing. */
function startsNothing(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return STARTS_NOTHING.has(parent.name.text);
  }
  if (ts.isTypeOfExpression(parent)) return true;
  return ts.isBinaryExpression(parent) && COMPARES.has(parent.operatorToken.kind);
}

/** Whether an import or an export of the module `bun` takes only types and harmless names. */
function takesNoStart(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (clause === undefined || clause.isTypeOnly) return true;
  if (ts.isImportClause(clause) && clause.name !== undefined) return false;
  const names = ts.isImportClause(clause) ? clause.namedBindings : clause.exportClause;
  if (names === undefined || !(ts.isNamedImports(names) || ts.isNamedExports(names))) return false;
  return names.elements.every(
    (one: ts.ImportSpecifier | ts.ExportSpecifier) =>
      one.isTypeOnly || STARTS_NOTHING.has((one.propertyName ?? one.name).text),
  );
}

/** What a source does with Bun: how many starts, and whether one is taken under a bare name. */
type BunUse = { readonly starts: number; readonly bare: boolean };

/** `node` with the parentheses and the types written around it. */
function wrapped(node: ts.Node): ts.Node {
  let at = node;
  while (
    ts.isParenthesizedExpression(at.parent) ||
    ts.isAsExpression(at.parent) ||
    ts.isSatisfiesExpression(at.parent)
  ) {
    at = at.parent;
  }
  return at;
}

/** Every use of `Bun` and of the module `bun` in `source` that is not known to start nothing. */
const bunStartsIn = once((source: string): BunUse => {
  if (plainUseOnly(codeOf(source))) return { starts: 0, bare: false };
  let starts = 0;
  let bare = false;
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      // What a class extends is written as a type is, and is a value.
      if (!ts.isExpressionWithTypeArguments(node)) return;
    }
    if (ts.isIdentifier(node) && node.text === "Bun") {
      // `globalThis.Bun` stands for `Bun` as a whole.
      const { parent } = node;
      const whole = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
      if (!startsNothing(whole)) {
        starts++;
        bare ||= !(
          ts.isPropertyAccessExpression(whole.parent) && whole.parent.expression === whole
        );
      }
    } else if (ts.isStringLiteralLike(node) && node.text === "Bun") {
      if (!startsNothing(node)) starts++;
    } else if (ts.isStringLiteralLike(node) && node.text === "bun") {
      const { parent } = wrapped(node);
      const taken =
        ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)
          ? !takesNoStart(parent)
          : // `import("bun")`, `require("bun")`, or the same under a name of its own.
            (ts.isCallExpression(parent) &&
              (parent.arguments.length === 1 ||
                parent.expression.kind === ts.SyntaxKind.ImportKeyword)) ||
            ts.isExternalModuleReference(parent);
      if (taken) {
        starts++;
        bare = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true));
  return { starts, bare };
});

/** Whether `source` starts a process, beside the uses of `Bun` that were looked at. */
const startsProcess = (source: string, lookedAt = 0): boolean => {
  if (bunStartsIn(source).starts !== lookedAt) return true;
  const code = codeOf(source);
  return RUNNERS.some(({ pattern }) => pattern.test(code));
};

/** Whether the file `file`, which holds `source`, starts a process ({@link ONLY_READS}). */
const canStartOne = (file: string, source: string): boolean =>
  startsProcess(source, Object.hasOwn(ONLY_READS, file) ? ONLY_READS[file]?.uses : 0);

/** How many places in `source` start a process. */
function startsIn(source: string): number {
  const code = codeOf(source);
  const use = bunStartsIn(source);
  const bare = use.bare || /\bchild_process\b/.test(code);
  const runners = [...code.matchAll(RUNNER_CALLS)].filter(([, declared]) => declared === undefined);
  return use.starts + runners.length + (bare ? [...code.matchAll(BARE_CALLS)].length : 0);
}

/** Every non-test source file of every package, by its path from the root. */
function readSources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const found of new Bun.Glob("packages/*/src/**/*.{ts,tsx}").scanSync({ cwd: ROOT })) {
    const file = found.split(sep).join("/");
    if (!isTestOnly(file)) out.set(file, readFileSync(join(ROOT, file), "utf8"));
  }
  return out;
}

const packageOf = (file: string): string => file.split("/")[1] as string;
const isTool = (file: string): boolean => packageOf(file).startsWith("tool-");

type Import = { readonly from: string; readonly names: readonly string[] };

const IMPORT =
  /\b(?:import|export)\s+(?!type\b)((?:\*(?:\s+as\s+[\w$]+)?|[\w$]+|\{[^}]*\})(?:\s*,\s*(?:\*\s+as\s+[\w$]+|\{[^}]*\}))?)\s*from\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["'`]([^"'`]+)["'`]/g;

/** What `code` imports or passes on, types left out; `*` for a whole module. */
function importsOf(code: string): Import[] {
  const out: Import[] = [];
  for (const [, clause = "", from = "", loaded] of code.matchAll(IMPORT)) {
    if (loaded !== undefined) {
      out.push({ from: loaded, names: ["*"] });
      continue;
    }
    const names = (/\{([^}]*)\}/.exec(clause)?.[1] ?? "")
      .split(",")
      .map((word) => word.trim())
      .filter((word) => word !== "" && !/^type\s/.test(word))
      .map((word) => word.split(/\s+as\s+/)[0] as string);
    if (clause.replace(/\{[^}]*\}/, "").replace(/[\s,]/g, "") !== "") names.push("*");
    if (names.length > 0) out.push({ from, names });
  }
  return out;
}

/** What each tool takes that can start a process for it: `<who> -> <from where>`, and the names. */
function borrowedIn(sources: ReadonlyMap<string, string>): Record<string, string[]> {
  const imports = new Map(
    [...sources].map(([file, source]) => [file, importsOf(codeOf(source))] as const),
  );
  const fileAt = (importer: string, from: string): string => {
    const base = posix.join(posix.dirname(importer), from).replace(/\.js$/, "");
    const found = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base];
    return found.find((path) => sources.has(path)) ?? "";
  };
  const starting = [...sources]
    .filter(([file, source]) => canStartOne(file, source))
    .map(([file]) => file);
  const packages = new Set(starting.map(packageOf));
  // The files that start a process, and those of the same package that import one of them.
  const canStart = new Set(starting);
  for (let before = -1; before !== canStart.size; ) {
    before = canStart.size;
    for (const [file, list] of imports) {
      if (list.some(({ from }) => from.startsWith(".") && canStart.has(fileAt(file, from)))) {
        canStart.add(file);
      }
    }
  }
  /** Where `name` is declared in `files`: as a plain number or text, or as anything else. */
  const declaredIn = (files: readonly string[], name: string) => {
    const word = name.replaceAll("$", "\\$");
    const any = new RegExp(
      `\\bexport\\s+(?:async\\s+)?(?:function\\b\\*?|const|let|class|enum)\\s+${word}(?![\\w$])`,
    );
    const plain = new RegExp(`\\bexport\\s+const\\s+${word}\\s*(?::\\s*\\w+\\s*)?=\\s*[\\d"'\`]`);
    return files
      .filter((file) => any.test(codeOf(sources.get(file) as string)))
      .map((file) => ({ file, plain: plain.test(codeOf(sources.get(file) as string)) }));
  };
  /** A name whose declaration is not found is taken as one that can start a process. */
  const mayStart = (files: readonly string[], name: string): boolean => {
    const at = name === "*" ? [] : declaredIn(files, name);
    return at.length === 0 || at.some(({ file, plain }) => canStart.has(file) && !plain);
  };
  const byPackage = new Map<string, string[]>();
  for (const file of sources.keys()) {
    byPackage.set(packageOf(file), [...(byPackage.get(packageOf(file)) ?? []), file]);
  }
  const found: Record<string, string[]> = {};
  const add = (key: string, names: readonly string[]): void => {
    if (names.length === 0) return;
    found[key] = [...new Set([...(found[key] ?? []), ...names])].sort();
  };
  for (const file of [...sources.keys()].filter(isTool)) {
    for (const { from, names } of imports.get(file) ?? []) {
      const other = /^@crewhaus\/([^/]+)/.exec(from)?.[1];
      if (other !== undefined && other !== packageOf(file) && other !== SHARED) {
        if (!packages.has(other)) continue;
        const inside = byPackage.get(other) ?? [];
        add(
          `${packageOf(file)} -> ${other}`,
          names.filter((name) => mayStart(inside, name)),
        );
      }
      // A runner of fixed programs marks nothing, so who in its package uses it is reviewed.
      const runner = from.startsWith(".") ? fileAt(file, from) : "";
      const review = Object.hasOwn(REVIEWED, runner) ? REVIEWED[runner] : undefined;
      if (review !== undefined && "none" in review && packageOf(file) !== SHARED) {
        add(
          `${file} -> ${posix.basename(runner)}`,
          names.filter((name) => mayStart([runner], name)),
        );
      }
    }
  }
  return found;
}

const SOURCES = readSources();
const RULE =
  "a tool that starts a program the project chooses passes its environment through `agentChildEnv`";

test("each way to start a process is found in code, and not in a comment", () => {
  for (const { pattern, planted } of RUNNERS) {
    expect({ planted, found: pattern.test(codeOf(planted)) }).toEqual({ planted, found: true });
  }
  for (const line of [
    ...RUNNERS.map(({ planted }) => planted),
    'const p = Bun.spawn(["ls"], { env });',
    'Bun.spawnSync(["ls"]);',
    "await Bun.$`ls`;",
    'const p = Bun?.spawn(["ls"]);',
    "globalThis.Bun?.spawn(argv);",
    'const p = Bun\n  .spawn(["ls"]);',
    'const p = Bun ?. spawn(["ls"]);',
    'Bun["spawn"](["ls"]);',
    'Bun!.spawn(["ls"]);',
    '(Bun).spawn(["ls"]);',
    '(Bun as unknown as Runner).spawn(["ls"]);',
    'globalThis["Bun"].spawn(["ls"]);',
    'Reflect.get(globalThis, "Bun").spawn(["ls"]);',
    // `Bun` itself under another name, or handed on.
    "const b = Bun;",
    "const b = globalThis.Bun;",
    "const b = (Bun);",
    "const b = given ?? Bun;",
    "const b = { bun: Bun };",
    "const { Bun: b } = globalThis;",
    "const { spawn: start } = Bun;",
    "const get = () => { return Bun; };",
    "start(Bun);",
    // The module, whole or a name of it that is not known to start nothing.
    'import * as bun from "bun";',
    'import bun from "bun";',
    'import bun, { Glob } from "bun";',
    'import { default as bun } from "bun";',
    'import {\n  type Subprocess,\n  $,\n} from "bun";',
    'import { Glob, spawn as start } from "bun";',
    'export { spawn } from "bun";',
    'export * from "bun";',
    'export * as bun from "bun";',
    'import bun = require("bun");',
    'const bun = await import("bun");',
    "const bun = await import(`bun`);",
    'const bun = require("bun");',
    'const bun = createRequire(import.meta.url)("bun");',
    // A comment in front of code hides none of it.
    '/* the child */ Bun.spawn(["ls"]);',
    ' * the child */ Bun.spawn(["ls"]);',
    "class Runs {\n  *all() { yield Bun.spawnSync(argv); }\n}",
  ]) {
    const source = line.startsWith(" * ") ? `/*\n${line}` : line;
    expect({ line, found: startsProcess(source) }).toEqual({ line, found: true });
    const comment = `/**\n * ${line.replaceAll("*/", "").replaceAll("\n", "\n * ")}\n */\n`;
    expect({ comment, found: startsProcess(comment) }).toEqual({ comment, found: false });
    const note = `// ${line.replaceAll("\n", " ")}\n`;
    expect({ note, found: startsProcess(note) }).toEqual({ note, found: false });
  }
  for (const line of [
    'import { Glob } from "bun";\nconst spawned = 1;\n',
    'import { type Subprocess, Glob as Files } from "bun";',
    'import type { Subprocess } from "bun";',
    'import type * as bun from "bun";',
    'export type { Subprocess } from "bun";',
    'type T = typeof import("bun");',
    "type Child = ReturnType<typeof Bun.spawn>;",
    "let child: Bun.Subprocess | undefined;",
    "const main = Bun.main;",
    "const text = await Bun\n  .file(path).text();",
    "if (typeof Bun === undefined || runtime === Bun) return;",
    'const here = "Bun" in globalThis;',
    "const words = `what Bun's loader reads`;",
    'const runners = ["bun", "npm"];',
    // As runtime-core reads which file the process was started with.
    "const main = (globalThis as { readonly Bun?: { readonly main?: string } }).Bun?.main;",
  ]) {
    expect({ line, found: startsProcess(line) }).toEqual({ line, found: false });
  }
  expect(startsIn("Bun?.spawn(a);\nBun?.spawnSync(b);\nawait Bun?.$`c`;")).toBe(3);
  expect(startsIn("function runToEnd(a) {}\nrunToEnd(b);\nspawnBounded(c);")).toBe(2);
  // A start taken under a bare name is counted where it is called too.
  expect(startsIn('import { spawn } from "bun";\nspawn(a);\nspawn(b);')).toBe(3);
});

test("a file that only reads from Bun does that and nothing else with it", () => {
  for (const [file, { uses }] of Object.entries(ONLY_READS)) {
    const source = SOURCES.get(file) ?? "";
    expect({ file, uses: bunStartsIn(source).starts }).toEqual({ file, uses });
    expect({ file, starts: canStartOne(file, source) }).toEqual({ file, starts: false });
    // One more use of any kind is looked at again.
    for (const more of ["Bun.spawn(argv);", "const b = Bun;", "spawnBounded({ cmd: argv });"]) {
      const starts = canStartOne(file, `${"use(Bun);\n".repeat(uses)}${more}`);
      expect({ file, more, starts }).toEqual({ file, more, starts: true });
    }
  }
});

test("every tool file that starts a process is reviewed: it marks the child, or says why not", () => {
  const tools = [...SOURCES].filter(([file]) => isTool(file));
  const found = tools.filter(([file, source]) => canStartOne(file, source)).map(([file]) => file);
  // The scan read the packages and found the files known to start one.
  expect(tools.length).toBeGreaterThan(500);
  expect(found.length).toBeGreaterThanOrEqual(15);

  const problems = [
    ...found
      .filter((file) => !Object.hasOwn(REVIEWED, file))
      .map(
        (file) =>
          `${file} starts a process and is not reviewed: ${RULE}. Do that, then list the file in REVIEWED with how it marks the child, or why it needs no marker.`,
      ),
    ...Object.entries(REVIEWED).flatMap(([file, { starts }]) => {
      if (!found.includes(file)) {
        return [`${file} is listed in REVIEWED and starts no process: remove its entry.`];
      }
      const now = startsIn(SOURCES.get(file) as string);
      return now === starts
        ? []
        : [
            `${file} starts a process in ${now} places and was reviewed with ${starts}: ${RULE}. See that each one does, then change the number.`,
          ];
    }),
  ];
  expect(problems).toEqual([]);
  // It reads every tool's source; a CI runner is far slower than a laptop.
}, 30_000);

test("what a tool takes from a file that can start a process for it is reviewed, name by name", () => {
  const found = borrowedIn(SOURCES);
  const listed = Object.fromEntries(
    Object.entries(BORROWED).map(([key, { names }]) => [key, [...names].sort()]),
  );
  const problems = [
    ...Object.entries(found).flatMap(([key, names]) => {
      const more = names.filter((name) => !listed[key]?.includes(name));
      return more.length === 0
        ? []
        : [
            `${key} takes ${more.join(", ")}, from a file that can start a process: ${RULE}. See what it starts, then list it in BORROWED with why.`,
          ];
    }),
    ...Object.entries(listed).flatMap(([key, names]) => {
      const gone = names.filter((name) => !found[key]?.includes(name));
      return gone.length === 0
        ? []
        : [`${key} no longer takes ${gone.join(", ")}: remove it from BORROWED.`];
    }),
  ];
  expect(problems).toEqual([]);
  // It reads what every package imports; a CI runner is far slower than a laptop.
}, 30_000);

test("a new start is found, whatever its function is called", () => {
  const RUNNER = "packages/tool-pkgmgr/src/lib/build.ts";
  const PROJECT = "packages/tool-project/src/index.ts";
  // Through another package, under a name of its own: by the name, whole, loaded or passed on.
  const ways = [
    'import { runManagerHook as go } from "@crewhaus/harness-supervisor";',
    'import * as supervisor from "@crewhaus/harness-supervisor";',
    'const { go } = await import("@crewhaus/harness-supervisor");',
    'export { runManagerHook } from "@crewhaus/harness-supervisor";',
  ];
  const found = borrowedIn(
    new Map([
      ...SOURCES,
      ...ways.map((text, i) => [`packages/tool-new${i}/src/index.ts`, text] as const),
      [
        PROJECT,
        `${SOURCES.get(PROJECT)}\nimport { localCheckRunner } from "@crewhaus/tool-work/workspace";`,
      ],
      // Through its own package's runner of fixed programs.
      [
        RUNNER,
        'import { runHostCommand } from "../run";\nawait runHostCommand({ argv: ["npm", "run", "build"] });',
      ],
      // A type, a plain number and a function whose file starts nothing are no way to start one.
      [
        "packages/tool-none/src/index.ts",
        'import { type SpawnPlan, DEFAULT_HOOK_TIMEOUT_MS } from "@crewhaus/harness-supervisor";\nimport { compareSemver } from "@crewhaus/tool-code";',
      ],
    ]),
  );
  ways.forEach((text, i) => {
    const names = found[`tool-new${i} -> harness-supervisor`];
    expect({ text, names }).toEqual({
      text,
      names: [/runManagerHook/.test(text) ? "runManagerHook" : "*"],
    });
  });
  expect(found["tool-project -> tool-work"]).toContain("localCheckRunner");
  expect(found[`${RUNNER} -> run.ts`]).toEqual(["runHostCommand"]);
  expect(Object.keys(found).filter((key) => key.startsWith("tool-none "))).toEqual([]);
  // A second start in a listed file.
  const git = SOURCES.get("packages/tool-git/src/git-run.ts") as string;
  expect(startsIn(`${git}\nBun.spawn(argv, { env: { ...process.env } });`)).toBe(startsIn(git) + 1);
  // It reads what every package imports; a CI runner is far slower than a laptop.
}, 30_000);

test("a package said to mark its children calls agentChildEnv", () => {
  const marking = Object.entries(REVIEWED).filter(([, review]) => "marks" in review);
  expect(marking.length).toBeGreaterThanOrEqual(8);
  for (const file of [...marking.map(([file]) => file), "packages/tool-fleet/src/index.ts"]) {
    const root = file.slice(0, file.indexOf("/src/") + 5);
    const calls = [...SOURCES].some(
      ([path, source]) =>
        path.startsWith(root) && /\bagentChildEnv\s*(?:<[^>]*>)?\(/.test(codeOf(source)),
    );
    expect({ file, calls }).toEqual({ file, calls: true });
  }
});
