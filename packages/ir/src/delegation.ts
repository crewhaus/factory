/**
 * The delegation ceiling (#514, #517): how long an owner's delegation rules on this
 * harness may last, and the most each action's rule may cover, lowered from
 * `permissions.delegation`. Carried on `IrPermissions` only when the spec declares it, so
 * it moves the policy revision and nothing an emitter prints. The control plane reads it
 * from the active deployment's record.
 */
export type IrDelegationCeiling = {
  /** 1 to 90; 30 when the spec names none. */
  readonly maxDays: number;
  /** Merging pull requests this harness opened; absent when the spec allows none. */
  readonly merge?: IrDelegationMerge;
};

/** The most a merge rule may cover. Keys sorted. */
export type IrDelegationMerge = {
  /**
   * Checks Home runs on the merge result, each an argv: in a fresh export of their own, after
   * the bindings' own ran in theirs.
   */
  readonly heldOutChecks: readonly (readonly string[])[];
  readonly maxFiles: number;
  readonly maxLines: number;
  readonly method: "merge" | "squash" | "rebase";
  /**
   * Built-ins first, then the paths {@link judgePathsOf} names (the files that define how each
   * check runs, every path a check names and everything below it), then the spec's own; no
   * repeats.
   */
  readonly protectedPaths: readonly string[];
  /** Binding names, sorted. */
  readonly repositories: readonly string[];
  readonly watchMs: number;
};

/**
 * The paths a delegated merge never touches, whatever a spec or a rule adds: CI
 * definitions, ownership files and CrewHaus's own files. The compiler writes them first into
 * a ceiling's `protectedPaths`, and the control plane checks them again at its own gate, so
 * a record that lists fewer never narrows them. Matched under the full case fold
 * {@link foldProtectedPath} applies, so every spelling a case-insensitive file system opens as
 * one of them is one of them.
 */
export const BUILTIN_PROTECTED_PATHS: readonly string[] = Object.freeze([
  ".github/**",
  ".gitlab/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  ".buildkite/**",
  "CODEOWNERS",
  "**/CODEOWNERS",
  ".crewhaus/**",
  "crewhaus.yaml",
  "crewhaus.yml",
]);

/**
 * The fold a case-insensitive file system applies to a name, as far as Unicode defines it:
 * compatibility forms composed (NFKC), then lower, upper and lower case again (so `ſ`, `ı`,
 * `ß` and the Kelvin sign land on `s`, `i`, `ss` and `k`), every final sigma written `σ`, and
 * the result composed (NFC). Two spellings such a file system opens as one file fold to the
 * same string; a fold that joins more names than a file system does only protects more.
 */
export function foldProtectedPath(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .replaceAll("ς", "σ")
    .normalize("NFC");
}

/**
 * Whether a repository path matches a protected-path glob, `**` across directories, both
 * folded by {@link foldProtectedPath}: on a case-insensitive file system
 * `.CrewHaus/settings.json` is `.crewhaus/settings.json`. A path a glob covers everything
 * below matches it too, so `node_modules` itself is protected by `**\/node_modules/**`
 * whatever it is (a directory, a file or a link). A glob that cannot be compiled matches
 * everything.
 */
export function protectedPathMatches(glob: string, path: string): boolean {
  try {
    const matcher = new Bun.Glob(foldProtectedPath(glob));
    const folded = foldProtectedPath(path);
    // No glob part matches a NUL, so only a glob covering every name below `path` does.
    return matcher.match(folded) || matcher.match(`${folded}/\u0000`);
  } catch {
    return true;
  }
}

/** A path glob as a protected path holds it: relative, plain, never climbing out. */
const PATH_GLOB_RE = /^[A-Za-z0-9._*?{}[\],!@+=-][A-Za-z0-9._*?/{}[\],!@+=-]{0,199}$/;

/**
 * A check word as the repository path it selects: `""` for the whole repository, or
 * `undefined` when it names nothing inside the repository (an absolute path, a path that
 * climbs out, a word holding a control character). Every spelling a runner reads as one
 * path is one word here: `\` is `/`; a leading `./`, `.` parts, repeated and trailing `/`
 * go, and `a/../b` is `b`; a pytest node id (`x.py::test`) and a `:line` suffix name their
 * file; a Go pattern (`./holdout/...`) names its directory, and `...` alone the whole
 * repository.
 */
export function canonicalCheckWord(word: string): string | undefined {
  if (word === "" || word.length > 1024 || /\p{Cc}/u.test(word)) return undefined;
  let w = word.replaceAll("\\", "/");
  const node = w.indexOf("::");
  if (node >= 0) w = w.slice(0, node);
  w = w.replace(/:\d+(?::\d+)?$/, "");
  if (w === "...") w = "";
  else if (w.endsWith("/...")) w = w.slice(0, -4);
  if (w.startsWith("/") || /^[A-Za-z]:/.test(w) || w === "~" || w.startsWith("~/")) {
    return undefined;
  }
  const parts: string[] = [];
  for (const part of w.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/**
 * The repository path an argv word names, or `undefined`: a word that is not an option and,
 * in {@link canonicalCheckWord}'s spelling, holds a `/` or ends in a file extension
 * (`scripts/ci.sh`, `test/unit.test.ts`; `Makefile` is not one). A check that names a file
 * makes that file part of how a change is judged, so a change to it waits for a person.
 */
export function checkPathOf(word: string): string | undefined {
  if (word.startsWith("-") || word.includes("=")) return undefined;
  const plain = canonicalCheckWord(word);
  if (plain === undefined || plain === "") return undefined;
  if (!plain.includes("/") && !/\.[A-Za-z0-9]{1,8}$/.test(plain)) return undefined;
  if (!PATH_GLOB_RE.test(plain)) return undefined;
  return plain;
}

/** A string as a glob that matches exactly it. */
function escapeGlob(s: string): string {
  return s.replace(/[*?{}[\]!,\\]/g, "\\$&");
}

/**
 * The protected-path globs a check word puts under protection: the path it names and
 * everything below it, and every path that holds the word anywhere, since a runner may read
 * it as a filter over paths (`bun test tests/holdout` also runs `xtests/holdout-a.test.ts`).
 * The word is folded by {@link foldProtectedPath} and matched literally.
 */
export function selectorGlobsOf(word: string): readonly string[] {
  const w = escapeGlob(foldProtectedPath(word));
  return [w, `${w}/**`, `**/*${w}*`, `**/*${w}*/**`];
}

const frozen = (paths: readonly string[]): readonly string[] => Object.freeze([...paths]);

/** The package files a JavaScript runner reads before it runs anything. */
const JS_PACKAGE_PATHS = frozen([
  "package.json",
  "**/package.json",
  "bunfig.toml",
  ".bunfig.toml",
  ".npmrc",
  "**/.npmrc",
  ".yarnrc*",
  ".yarn/**",
  ".pnp.*",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "**/node_modules/**",
]);

/** The TypeScript and JavaScript project files a runner resolves modules through. */
const TS_PROJECT_PATHS = frozen([
  "tsconfig*.json",
  "**/tsconfig*.json",
  "jsconfig.json",
  "**/jsconfig.json",
]);

/** The configuration files Python's test runners read, nearest first. */
const PYTHON_CONFIG_PATHS = frozen([
  "**/pyproject.toml",
  "**/setup.cfg",
  "**/tox.ini",
  "**/pytest.ini",
  "**/.pytest.ini",
  "setup.py",
  "**/conftest.py",
  "noxfile.py",
]);

/**
 * What Python imports from a directory on its import path before the standard library and
 * installed packages: modules, compiled modules and packages. Python puts the working
 * directory there for `-m`, a script's own directory for a script, and pytest the directory
 * of its root `conftest.py`, so a module added there would stand in for the runner or for
 * anything it imports.
 */
function pythonImportSurface(dir: string): readonly string[] {
  const at = dir === "" ? "" : `${escapeGlob(dir)}/`;
  return [
    `${at}*.py`,
    `${at}*.pyc`,
    `${at}*.pyo`,
    `${at}*.pyd`,
    `${at}*.so`,
    `${at}*/__init__.*`,
    `${at}__pycache__/**`,
  ];
}

const PYTHON_RUNNER_PATHS = frozen([...PYTHON_CONFIG_PATHS, ...pythonImportSurface("")]);
/** tox and nox also install what their requirement files name. */
const PYTHON_ENV_PATHS = frozen([
  ...PYTHON_RUNNER_PATHS,
  "**/requirements*.txt",
  "**/constraints*.txt",
]);

const MAKE_PATHS = frozen([
  "Makefile",
  "makefile",
  "GNUmakefile",
  "**/Makefile",
  "**/makefile",
  "**/GNUmakefile",
  "**/*.mk",
]);
const JUST_PATHS = frozen(["justfile", ".justfile", "**/justfile", "**/.justfile", "**/*.just"]);
const JS_RUNNER_PATHS = frozen([...JS_PACKAGE_PATHS, ...TS_PROJECT_PATHS, ".env*"]);
const CARGO_PATHS = frozen([
  "Cargo.toml",
  "**/Cargo.toml",
  "Cargo.lock",
  ".cargo/**",
  "build.rs",
  "**/build.rs",
  "rust-toolchain*",
]);
const GO_PATHS = frozen(["go.mod", "go.sum", "go.work", "go.work.sum", "vendor/**"]);
const NO_PATHS = frozen([]);

/**
 * The files that decide how a held-out check runs, whatever program runs it: package and
 * lock files, runner and compiler configuration, environment files, build files. A change to
 * one of them waits for a person whenever a spec sets held-out checks, so a held-out check
 * always runs under the base's own configuration.
 */
export const HELD_OUT_RUNNER_PATHS: readonly string[] = frozen([
  ...JS_PACKAGE_PATHS,
  ...TS_PROJECT_PATHS,
  "{vitest,vite,jest,babel}.config.*",
  "**/{vitest,vite,jest,babel}.config.*",
  "vitest.workspace.*",
  ".babelrc*",
  "**/.babelrc*",
  ".mocharc*",
  ".env*",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "**/*.mk",
  "justfile",
  ".justfile",
  "**/pyproject.toml",
  "**/setup.cfg",
  "setup.py",
  "**/tox.ini",
  "**/pytest.ini",
  "**/.pytest.ini",
  "noxfile.py",
  "**/conftest.py",
  "Pipfile*",
  "poetry.lock",
  "uv.lock",
  "go.mod",
  "go.sum",
  "go.work",
  "go.work.sum",
  "Cargo.toml",
  "Cargo.lock",
  ".cargo/**",
  "Gemfile*",
  "Rakefile",
]);

/**
 * The files that define how a check runs, by the program it starts with (its file name, case
 * folded, without `.exe` or `.cmd`; `python3.12` and `pythonw` are `python`). A program this
 * table does not name is unknown: Home cannot tell which files define it.
 */
export const RUNNER_DEFINITION_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  make: MAKE_PATHS,
  gmake: MAKE_PATHS,
  just: JUST_PATHS,
  bun: JS_RUNNER_PATHS,
  bunx: JS_RUNNER_PATHS,
  npm: JS_RUNNER_PATHS,
  npx: JS_RUNNER_PATHS,
  pnpm: JS_RUNNER_PATHS,
  pnpx: JS_RUNNER_PATHS,
  yarn: JS_RUNNER_PATHS,
  node: JS_RUNNER_PATHS,
  python: PYTHON_RUNNER_PATHS,
  python3: PYTHON_RUNNER_PATHS,
  py: PYTHON_RUNNER_PATHS,
  pytest: PYTHON_RUNNER_PATHS,
  "py.test": PYTHON_RUNNER_PATHS,
  tox: PYTHON_ENV_PATHS,
  nox: PYTHON_ENV_PATHS,
  cargo: CARGO_PATHS,
  go: GO_PATHS,
  true: NO_PATHS,
  false: NO_PATHS,
});

/** The configuration a JavaScript test framework reads, when a check runs it. */
const FRAMEWORK_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  vitest: frozen([
    "vitest.config.*",
    "**/vitest.config.*",
    "vitest.workspace.*",
    "vite.config.*",
    "**/vite.config.*",
  ]),
  jest: frozen([
    "jest.config.*",
    "**/jest.config.*",
    "babel.config.*",
    "**/babel.config.*",
    ".babelrc*",
    "**/.babelrc*",
  ]),
  mocha: frozen([".mocharc*", "**/.mocharc*"]),
});

/** Programs that read a script from a file, or a command line from a word. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const PYTHONS = new Set(["python", "python3", "py"]);
const JS_RUNNERS = new Set(["bun", "bunx", "npm", "npx", "pnpm", "pnpx", "yarn"]);
const JS_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
/** Subcommands after which a JavaScript runner's next word names a script or a package. */
const JS_RUN_VERBS = new Set(["run", "run-script", "rum", "urn", "x", "exec", "dlx"]);
const VITEST_VERBS = new Set(["run", "watch", "related", "bench", "dev", "list"]);
/** Python's options that take no value, as one letter each. */
const PYTHON_FLAGS = new Set([..."bBdEhiIOPqRsSuvVx?"]);
const PY_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_DOTTED_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;

/** A dotted Python module name's first part, when it is a plain identifier. */
function pythonTop(module: string | undefined): string | undefined {
  const top = (module ?? "").split(".")[0] ?? "";
  return PY_MODULE_RE.test(top) ? top : undefined;
}

/** A word's last path part, folded, without a Windows program suffix. */
function programName(word: string): string {
  const last = word.split(/[\\/]/).at(-1) ?? "";
  const name = foldProtectedPath(last).replace(/\.(?:exe|cmd)$/, "");
  return /^python\d+(?:\.\d+)*$/.test(name) || name === "pythonw" ? "python" : name;
}

/**
 * The runner a check starts with, as {@link RUNNER_DEFINITION_PATHS} names it, or `undefined`
 * when the table does not know its program. Read from the program's file name, so
 * `/usr/local/bin/bun` and `C:\bun\bun.exe` are both `bun`, and `python3.11` is `python`.
 */
export function runnerOf(argv: readonly string[]): string | undefined {
  const name = programName(argv[0] ?? "");
  return Object.hasOwn(RUNNER_DEFINITION_PATHS, name) ? name : undefined;
}

/**
 * How Python starts a check: the module `-m` names, or the script it runs, and the words
 * after it; `undefined` when Home cannot tell (code given with `-c`, a script read from
 * standard input, an option Home does not know).
 */
function pythonStart(
  rest: readonly string[],
  launcher: boolean,
):
  | { readonly module?: string; readonly script?: string; readonly after: readonly string[] }
  | undefined {
  for (let i = 0; i < rest.length; i += 1) {
    const w = rest[i] ?? "";
    if (w === "--") {
      const script = rest[i + 1];
      return script === undefined ? undefined : { script, after: rest.slice(i + 2) };
    }
    if (w === "-" || w.startsWith("--")) return undefined;
    // The Windows launcher's version choice (`py -3.12`).
    if (launcher && /^-\d+(?:\.\d+)?(?:-\d+)?$/.test(w)) continue;
    if (!w.startsWith("-")) return { script: w, after: rest.slice(i + 1) };
    const letters = w.slice(1);
    for (let j = 0; j < letters.length; j += 1) {
      const ch = letters[j] ?? "";
      if (ch === "m") {
        const inline = letters.slice(j + 1);
        if (inline !== "") return { module: inline, after: rest.slice(i + 1) };
        const module = rest[i + 1];
        return module === undefined ? undefined : { module, after: rest.slice(i + 2) };
      }
      if (ch === "W" || ch === "X") {
        // The rest of the word is the option's value, or the next word is.
        if (j === letters.length - 1) i += 1;
        break;
      }
      if (!PYTHON_FLAGS.has(ch)) return undefined;
    }
  }
  return undefined;
}

/**
 * What one check's words select in the repository, beyond its program's own files:
 * `contains`, the words a runner may read as a path or as a filter over paths (each in
 * {@link canonicalCheckWord}'s spelling; a dotted Python module also as its path); `targets`,
 * the make targets it names (a file by a target's name decides whether its recipe runs); and
 * `whole`, set when a word selects the whole repository. Subcommands, script and recipe
 * names and option names are no path; an option's `=value` and a `NAME=value` word's value
 * are words.
 */
export function selectorPathsOf(argv: readonly string[]): {
  readonly contains: readonly string[];
  readonly targets: readonly string[];
  readonly whole: boolean;
} {
  const contains: string[] = [];
  const targets: string[] = [];
  let whole = false;
  const first = argv[0] ?? "";
  const name = programName(first);
  let rest: readonly string[] = argv.slice(1);
  let context = name;
  const python = PYTHONS.has(name);
  const jest = argv.some((w) => programName(w) === "jest");
  const add = (raw: string): void => {
    let word = raw;
    if (jest) {
      // jest reads its words as regular expressions over each test file's path: a plain
      // one selects every path holding its longest literal run; any other, everything.
      if (/[|*+?{}()[\]\\]/.test(word)) {
        whole = true;
        return;
      }
      word = word.split(/[.^$]/).reduce((a, b) => (b.length > a.length ? b : a), "");
      if (word === "") {
        whole = true;
        return;
      }
    }
    const canonical = canonicalCheckWord(word);
    if (canonical === undefined) return;
    if (canonical === "") {
      whole = true;
      return;
    }
    contains.push(canonical);
    if ((python || context === "pytest" || context === "py.test") && PY_DOTTED_RE.test(word)) {
      contains.push(word.replaceAll(".", "/"));
    }
  };
  if (/[\\/]/.test(first)) add(first);
  if (python) {
    const start = pythonStart(rest, name === "py");
    if (start === undefined) return { contains, targets, whole };
    if (start.script !== undefined) add(start.script);
    context = start.module !== undefined ? (start.module.split(".")[0] ?? "") : "";
    rest = start.after;
  }
  const positional: string[] = [];
  let options = true;
  for (const word of rest) {
    if (options && word === "--") {
      options = false;
      continue;
    }
    if (options && word.length > 1 && (word.startsWith("-") || word.startsWith("+"))) {
      const eq = word.indexOf("=");
      if (eq > 0) add(word.slice(eq + 1));
      // pytest's `-pname` names a plugin module the way `-p name` does.
      else if ((context === "pytest" || context === "py.test") && /^-p[^-]/.test(word))
        add(word.slice(2));
      continue;
    }
    const assign = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(word);
    if (assign !== null) {
      add(word.slice(assign[0].length));
      continue;
    }
    const pos = positional.length;
    const prev = positional.at(-1);
    positional.push(word);
    let verb: boolean;
    if (context === "make" || context === "gmake") {
      verb = true;
      const target = canonicalCheckWord(word);
      if (target !== undefined && target !== "") targets.push(target);
    } else if (JS_RUNNERS.has(context)) {
      verb =
        (pos === 0 && !(name === "bun" && checkPathOf(word) !== undefined)) ||
        (pos === 1 && JS_RUN_VERBS.has(positional[0] ?? "")) ||
        (prev !== undefined && programName(prev) === "vitest" && VITEST_VERBS.has(word));
    } else if (context === "cargo") {
      verb = pos === 0 || (pos === 1 && positional[0] === "nextest");
    } else if (context === "unittest") {
      verb = pos === 0 && word === "discover";
    } else if (context === "just" || context === "go") {
      // A recipe's name; go's subcommand.
      verb = pos === 0;
    } else if (
      context === "node" ||
      SHELLS.has(context) ||
      Object.hasOwn(RUNNER_DEFINITION_PATHS, context) ||
      context === ""
    ) {
      // node, shells, pytest, tox, nox, a Python script's words: every word.
      verb = false;
    } else {
      // A program Home does not know: its first word is a subcommand.
      verb = pos === 0;
    }
    if (!verb) add(word);
  }
  return { contains, targets, whole };
}

/**
 * The files that define how one check runs, beyond the paths its words name, or `undefined`
 * when Home cannot tell: a program the table does not know (a bare program name is looked up
 * on the search path, never in the repository), a shell or an interpreter given its code on
 * the command line or on standard input, or a Python module whose name is not a plain
 * identifier.
 */
function definitionOf(argv: readonly string[]): readonly string[] | undefined {
  const first = argv[0] ?? "";
  const name = programName(first);
  const rest = argv.slice(1);
  if (SHELLS.has(name)) {
    for (let i = 0; i < rest.length; i += 1) {
      const w = rest[i] ?? "";
      if (w === "--") return checkPathOf(rest[i + 1] ?? "") !== undefined ? NO_PATHS : undefined;
      if (w.length > 1 && (w.startsWith("-") || w.startsWith("+"))) {
        if (w.startsWith("--") || /[cs]/.test(w.slice(1))) return undefined;
        if (w.slice(1).includes("o")) i += 1;
        continue;
      }
      return checkPathOf(w) !== undefined ? NO_PATHS : undefined;
    }
    return undefined;
  }
  const runner = runnerOf(argv);
  if (runner === undefined) {
    // A program named by its path in the repository is its own definition.
    return /[\\/]/.test(first) && checkPathOf(first) !== undefined ? NO_PATHS : undefined;
  }
  const table = RUNNER_DEFINITION_PATHS[runner] ?? NO_PATHS;
  if (table === JS_RUNNER_PATHS) {
    if (rest.some((w) => JS_EVAL_FLAGS.has(w))) return undefined;
    const extra = rest.flatMap((w) => FRAMEWORK_PATHS[programName(w)] ?? []);
    return [...table, ...extra];
  }
  if (table === PYTHON_RUNNER_PATHS || table === PYTHON_ENV_PATHS) {
    const modules: string[] = [];
    let args: readonly string[] = rest;
    let pytest = runner === "pytest" || runner === "py.test";
    if (PYTHONS.has(runner)) {
      const start = pythonStart(rest, runner === "py");
      if (start === undefined) return undefined;
      if (start.module !== undefined) {
        // `-m` imports a module with the working directory first on the import path.
        const top = pythonTop(start.module);
        if (top === undefined) return undefined;
        modules.push(`${top}.py`, `${top}/**`);
        pytest = top === "pytest";
      } else {
        // A script runs with its own directory first on the import path.
        const script = canonicalCheckWord(start.script ?? "");
        if (script === undefined || script === "") return undefined;
        modules.push(...pythonImportSurface(script.split("/").slice(0, -1).join("/")));
      }
      args = start.after;
    }
    // pytest's `-p` imports a plugin module the same way.
    if (pytest) {
      for (const [i, w] of args.entries()) {
        const value = w === "-p" ? args[i + 1] : /^-p[^-]/.test(w) ? w.slice(2) : undefined;
        if (value === undefined || value.startsWith("no:")) continue;
        const top = pythonTop(value);
        if (top === undefined) return undefined;
        modules.push(`${top}.py`, `${top}/**`);
      }
    }
    return [...table, ...modules];
  }
  return table;
}

/**
 * The paths that decide how a delegated merge is judged, and the held-out checks whose
 * definition Home cannot tell. A change that edits how a check judges it is never merged on
 * a rule's say-so: it waits for a person. So whenever a check or a held-out check is set,
 * these are protected: the runner configuration of {@link HELD_OUT_RUNNER_PATHS} when any
 * held-out check is set; for each check, the configuration files of the program that runs it
 * ({@link RUNNER_DEFINITION_PATHS}); every path a check's words select, with everything below
 * it and every path that holds the word ({@link selectorGlobsOf}); a make target's own name;
 * and the whole repository when a held-out check's word selects all of it.
 *
 * `paths` holds no repeats, in first-seen order. `unknown` holds the indexes into `heldOut`
 * of checks whose definition files Home cannot tell; a spec names those files itself.
 */
export function judgePathsOf(input: {
  readonly checks: readonly (readonly string[])[];
  readonly heldOut: readonly (readonly string[])[];
}): { readonly paths: readonly string[]; readonly unknown: readonly number[] } {
  const paths = new Set<string>(input.heldOut.length > 0 ? HELD_OUT_RUNNER_PATHS : []);
  const unknown: number[] = [];
  const add = (argv: readonly string[], heldOut: number | undefined): void => {
    const definition = definitionOf(argv);
    if (definition === undefined) {
      if (heldOut !== undefined) unknown.push(heldOut);
    } else {
      for (const p of definition) paths.add(p);
    }
    const selected = selectorPathsOf(argv);
    for (const word of selected.contains) for (const p of selectorGlobsOf(word)) paths.add(p);
    for (const target of selected.targets) paths.add(escapeGlob(foldProtectedPath(target)));
    if (selected.whole && heldOut !== undefined) paths.add("**");
  };
  for (const argv of input.checks) add(argv, undefined);
  for (const [i, argv] of input.heldOut.entries()) add(argv, i);
  return { paths: Object.freeze([...paths]), unknown: Object.freeze(unknown) };
}
