/**
 * What judges a delegated merge: the case fold protected paths are matched under, the
 * runner configuration and definition files a check's program reads, and every path a
 * check names with everything below it.
 */
import { describe, expect, test } from "bun:test";
import {
  BUILTIN_PROTECTED_PATHS,
  HELD_OUT_RUNNER_PATHS,
  RUNNER_DEFINITION_PATHS,
  canonicalCheckWord,
  foldProtectedPath,
  judgePathsOf,
  protectedPathMatches,
  runnerOf,
  selectorGlobsOf,
  selectorPathsOf,
} from "./delegation";

/** Whether a change to `path` waits for a person under these held-out checks. */
const judged = (heldOut: readonly (readonly string[])[], path: string): boolean =>
  judgePathsOf({ checks: [], heldOut }).paths.some((glob) => protectedPathMatches(glob, path));

// The Kelvin sign, written as an escape so the case cannot turn into an ASCII K.
const KELVIN = "\u212A";

describe("foldProtectedPath", () => {
  test("every spelling a case-insensitive file system opens as one name folds to one string", () => {
    expect(foldProtectedPath("ſ")).toBe("s");
    expect(foldProtectedPath("ı")).toBe("i");
    expect(foldProtectedPath(KELVIN)).toBe("k");
    expect(foldProtectedPath("ΣΑΣ")).toBe("σασ");
    expect(foldProtectedPath("ß")).toBe("ss");
    expect(foldProtectedPath("ｃ")).toBe("c");
    expect(foldProtectedPath(".CrewHaus/Settings.JSON")).toBe(".crewhaus/settings.json");
  });

  test("folding twice is folding once", () => {
    for (const s of ["ſ", "ı", KELVIN, "ΣΑΣ", "ß", "ｃ", "İstanbul", ".Crewhauſ/ẞ.yml"]) {
      expect(foldProtectedPath(foldProtectedPath(s))).toBe(foldProtectedPath(s));
    }
  });
});

describe("protectedPathMatches", () => {
  test("a protected path in another spelling of the same file matches", () => {
    const pairs: readonly [string, string][] = [
      [".crewhaus/**", ".crewhauſ/settings.json"],
      ["crewhaus.yaml", "crewhauſ.yaml"],
      [".github/**", ".github/workflows/cı.yml"],
      [".crewhaus/**", ".crewhaus/ſettings.json"],
      [".buildkite/**", `.build${KELVIN}ite/p.yml`],
      [".crewhaus/**", ".CrewHaus/settings.json"],
      ["**/pytest.ini", "tests/holdout/pytest.ini"],
      ["**/package.json", "package.json"],
    ];
    for (const [glob, path] of pairs)
      expect([glob, path, protectedPathMatches(glob, path)]).toEqual([glob, path, true]);
  });

  test("a directory a glob covers is protected itself, whatever stands at its name", () => {
    expect(protectedPathMatches("**/node_modules/**", "node_modules")).toBe(true);
    expect(protectedPathMatches("**/node_modules/**", "pkg/node_modules")).toBe(true);
    expect(protectedPathMatches(".cargo/**", ".cargo")).toBe(true);
    expect(protectedPathMatches("vendor/**", "vendor")).toBe(true);
    expect(protectedPathMatches(".yarn/**", ".Yarn")).toBe(true);
    expect(protectedPathMatches("tests/holdout/**", "tests/holdout")).toBe(true);
    // A glob naming one file below every directory covers no directory.
    expect(protectedPathMatches("**/conftest.py", "tests")).toBe(false);
    expect(protectedPathMatches("**/*.mk", "build")).toBe(false);
  });

  test("a path no glob names does not match", () => {
    expect(protectedPathMatches(".crewhaus/**", "src/a.ts")).toBe(false);
    expect(protectedPathMatches("tests/holdout/**", "tests/holdouts/a.ts")).toBe(false);
  });
});

describe("judgePathsOf", () => {
  test("a directory a held-out check names is protected in whole, with every runner file", () => {
    const { paths, unknown } = judgePathsOf({
      checks: [],
      heldOut: [["bun", "test", "tests/holdout"]],
    });
    expect(paths).toContain("tests/holdout");
    expect(paths).toContain("tests/holdout/**");
    for (const p of HELD_OUT_RUNNER_PATHS) expect(paths).toContain(p);
    expect(new Set(paths).size).toBe(paths.length);
    expect(unknown).toEqual([]);
    expect(protectedPathMatches("tests/holdout/**", "tests/holdout/dates.test.ts")).toBe(true);
  });

  test("binding checks alone bring their program's files, and not the held-out runner list", () => {
    const make = judgePathsOf({ checks: [["make", "test"]], heldOut: [] }).paths;
    expect(make).toContain("Makefile");
    expect(make).toContain("**/*.mk");
    expect(make).not.toContain("**/pyproject.toml");
    expect(make).not.toContain("package.json");
    expect(judgePathsOf({ checks: [["just", "test"]], heldOut: [] }).paths).toContain("**/*.just");
    const cargo = judgePathsOf({ checks: [["cargo", "test"]], heldOut: [] }).paths;
    expect(cargo).toContain("build.rs");
    expect(cargo).toContain(".cargo/**");
    expect(judgePathsOf({ checks: [["go", "test", "./..."]], heldOut: [] }).paths).toContain(
      "go.mod",
    );
  });

  test("a Python module a check imports from the working directory is protected", () => {
    const paths = judgePathsOf({ checks: [["python", "-m", "pytest"]], heldOut: [] }).paths;
    expect(paths).toContain("pytest.py");
    expect(paths).toContain("pytest/**");
    expect(paths).toContain("**/pytest.ini");
    expect(paths).toContain("**/conftest.py");
    const plugin = judgePathsOf({ checks: [["pytest", "-p", "myplugin"]], heldOut: [] }).paths;
    expect(plugin).toContain("myplugin.py");
    // A marker expression and a disabled plugin name no module.
    const marked = judgePathsOf({
      checks: [],
      heldOut: [["pytest", "-m", "not slow", "-p", "no:cacheprovider"]],
    });
    expect(marked.unknown).toEqual([]);
  });

  test("a program is read from its file name, wherever it lives", () => {
    expect(runnerOf(["/usr/local/bin/bun", "run", "x"])).toBe("bun");
    expect(runnerOf(["C:\\bun\\bun.exe", "test"])).toBe("bun");
    expect(runnerOf(["mytool"])).toBeUndefined();
    const bun = judgePathsOf({ checks: [["/usr/local/bin/bun", "run", "x"]], heldOut: [] }).paths;
    expect(bun).toContain("package.json");
    expect(bun).toContain("bunfig.toml");
  });

  test("a test framework a check runs brings its configuration", () => {
    const paths = judgePathsOf({ checks: [["npx", "vitest", "run"]], heldOut: [] }).paths;
    expect(paths).toContain("vitest.config.*");
    expect(paths).toContain("package.json");
    expect(judgePathsOf({ checks: [["npx", "jest"]], heldOut: [] }).paths).toContain(".babelrc*");
  });

  test("a value given as --name=value is a path a check names", () => {
    const paths = judgePathsOf({
      checks: [["bun", "test", "--preload=./setup/x.ts"]],
      heldOut: [],
    }).paths;
    expect(paths).toContain("setup/x.ts");
  });

  test("a held-out check whose definition files Home cannot tell is reported; a binding check never is", () => {
    const heldOut = [
      ["mytool", "check"],
      ["sh", "-c", "make test"],
      ["deno", "test"],
      ["uv", "run", "pytest"],
      ["./scripts/ci.sh"],
      ["sh", "scripts/ci.sh"],
      ["true"],
      ["python", "-c", "import x"],
      ["node", "-e", "require('x')"],
      ["make", "test"],
    ];
    expect(judgePathsOf({ checks: [], heldOut }).unknown).toEqual([0, 1, 2, 3, 7, 8]);
    expect(judgePathsOf({ checks: heldOut, heldOut: [] }).unknown).toEqual([]);
    const script = judgePathsOf({ checks: [], heldOut: [["sh", "scripts/ci.sh"]] }).paths;
    expect(script).toContain("scripts/ci.sh");
    expect(script).toContain("scripts/ci.sh/**");
  });

  test("nothing set: nothing protected beyond what the spec lists", () => {
    expect(judgePathsOf({ checks: [], heldOut: [] })).toEqual({ paths: [], unknown: [] });
    expect(judgePathsOf({ checks: [["true"]], heldOut: [] }).paths).toEqual([]);
  });
});

describe("canonicalCheckWord", () => {
  test("every spelling a runner reads as one path is one word", () => {
    const rows: readonly [string, string | undefined][] = [
      ["tests/holdout", "tests/holdout"],
      ["./tests/holdout", "tests/holdout"],
      ["tests/holdout/", "tests/holdout"],
      ["tests//holdout", "tests/holdout"],
      ["tests/holdout/.", "tests/holdout"],
      ["tests\\holdout", "tests/holdout"],
      ["src/../tests/holdout", "tests/holdout"],
      ["tests/holdout/test_x.py::test_parse", "tests/holdout/test_x.py"],
      ["tests/holdout/dates.test.ts:12", "tests/holdout/dates.test.ts"],
      ["./holdout/...", "holdout"],
      ["./...", ""],
      ["...", ""],
      [".", ""],
      ["../x", undefined],
      ["/abs/x", undefined],
      ["C:\\x", undefined],
      ["~/x", undefined],
      ["a\nb", undefined],
    ];
    for (const [word, want] of rows) expect([word, canonicalCheckWord(word)]).toEqual([word, want]);
  });
});

describe("what a check's words select", () => {
  test("a word a runner may read as a filter protects every path that holds it", () => {
    const bun = [["bun", "test", "tests/holdout"]];
    expect(judged(bun, "xtests/holdout/z.test.ts")).toBe(true);
    expect(judged(bun, "a/tests/holdout-aaa.test.ts")).toBe(true);
    expect(judged([["bun", "test", "holdout"]], "tests/holdout/dates.test.ts")).toBe(true);
    expect(judged([["npx", "jest", "holdout"]], "tests/holdout/a.test.js")).toBe(true);
    expect(judged([["npx", "vitest", "run", "holdout"]], "tests/holdout/a.test.ts")).toBe(true);
    expect(judged(bun, "src/dates.ts")).toBe(false);
    expect(selectorGlobsOf("tests/holdout")).toEqual([
      "tests/holdout",
      "tests/holdout/**",
      "**/*tests/holdout*",
      "**/*tests/holdout*/**",
    ]);
    // Glob characters in a word are matched as written.
    expect(protectedPathMatches(selectorGlobsOf("a*b")[2] ?? "", "x/a*b.ts")).toBe(true);
    expect(protectedPathMatches(selectorGlobsOf("a*b")[2] ?? "", "x/aXb.ts")).toBe(false);
  });

  test("a word in a runner's own syntax selects the path it names", () => {
    const rows: readonly [readonly string[], string][] = [
      [["go", "test", "./holdout/..."], "holdout/x_test.go"],
      [["pytest", "tests/holdout/test_x.py::test_parse"], "tests/holdout/test_x.py"],
      [["make", "test", "TESTS=tests/holdout"], "tests/holdout/dates.test.ts"],
      [["python3", "-m", "unittest", "tests.holdout.test_dates"], "tests/holdout/test_dates.py"],
      [["cargo", "test", "--test", "holdout"], "tests/holdout.rs"],
      [["bun", "test", "tests/holdout/"], "tests/holdout/a.test.ts"],
      [["bun", "test", "tests//holdout"], "tests/holdout/a.test.ts"],
      [["bun", "test", "--preload=./setup/x.ts"], "setup/x.ts"],
    ];
    for (const [argv, path] of rows)
      expect([argv, path, judged([argv], path)]).toEqual([argv, path, true]);
  });

  test("subcommands, script names and recipe names are no path", () => {
    expect(selectorPathsOf(["bun", "test"]).contains).toEqual([]);
    expect(selectorPathsOf(["bun", "run", "test:integration"]).contains).toEqual([]);
    expect(selectorPathsOf(["npm", "run", "holdout"]).contains).toEqual([]);
    expect(selectorPathsOf(["npx", "vitest", "run"]).contains).toEqual([]);
    expect(selectorPathsOf(["cargo", "test"]).contains).toEqual([]);
    expect(selectorPathsOf(["go", "test", "./holdout/..."]).contains).toEqual(["holdout"]);
    expect(selectorPathsOf(["just", "test"]).contains).toEqual([]);
  });

  test("a make target's own name is protected: a file by that name decides whether it runs", () => {
    expect(selectorPathsOf(["make", "test"]).targets).toEqual(["test"]);
    expect(judged([["make", "test"]], "test")).toBe(true);
    expect(judged([["make", "test"]], "tests/holdout/a.ts")).toBe(false);
  });

  test("a held-out check that selects the whole repository protects all of it", () => {
    expect(judgePathsOf({ checks: [], heldOut: [["go", "test", "./..."]] }).paths).toContain("**");
    expect(judged([["pytest", "."]], "src/a.py")).toBe(true);
    // A binding check that runs every test protects no path by that.
    expect(judgePathsOf({ checks: [["go", "test", "./..."]], heldOut: [] }).paths).not.toContain(
      "**",
    );
  });

  test("a jest pattern protects what it can match", () => {
    expect(judged([["npx", "jest", "tests/holdout/x.test.ts"]], "tests/holdout/x.test.ts")).toBe(
      true,
    );
    expect(
      judgePathsOf({ checks: [], heldOut: [["npx", "jest", "hold(out|in)"]] }).paths,
    ).toContain("**");
  });
});

describe("Python", () => {
  test("every spelling of the interpreter is Python", () => {
    for (const program of [
      "python3.11",
      "python3.12",
      "pythonw",
      "python3.11.exe",
      "/usr/bin/python3",
    ]) {
      expect(runnerOf([program])).toBe("python");
      const paths = judgePathsOf({ checks: [], heldOut: [[program, "-m", "pytest"]] });
      expect(paths.unknown).toEqual([]);
      expect(paths.paths).toContain("pytest.py");
      expect(paths.paths).toContain("pytest/**");
    }
  });

  test("an option cluster is read letter by letter", () => {
    const bm = judgePathsOf({ checks: [], heldOut: [["python3", "-Bm", "pytest"]] });
    expect(bm.unknown).toEqual([]);
    expect(bm.paths).toContain("pytest.py");
    expect(judgePathsOf({ checks: [], heldOut: [["python3", "-mpytest"]] }).paths).toContain(
      "pytest/**",
    );
    expect(
      judgePathsOf({ checks: [], heldOut: [["python3", "-W", "error", "-m", "pytest"]] }).paths,
    ).toContain("pytest.py");
    const unknown = judgePathsOf({
      checks: [],
      heldOut: [
        ["python3", "-Ic", "x"],
        ["python3", "-Sc", "x"],
        ["python3", "--check-hash-based-pycs", "always", "-m", "pytest"],
        ["python3", "-"],
        ["python3"],
      ],
    }).unknown;
    expect(unknown).toEqual([0, 1, 2, 3, 4]);
  });

  test("a module Python imports from the working directory before its own is judged", () => {
    const unittest = [["python3", "-m", "unittest", "discover", "-s", "tests/holdout"]];
    for (const path of [
      "argparse.py",
      "difflib.py",
      "_pytest/__init__.py",
      "x.so",
      "__pycache__/a.pyc",
    ])
      expect([path, judged(unittest, path)]).toEqual([path, true]);
    expect(judged([["python3", "-m", "pytest"]], "pluggy.py")).toBe(true);
    expect(judged([["pytest", "tests/holdout"]], "pluggy.py")).toBe(true);
    // Below the root, a module is the project's own code.
    expect(judged(unittest, "src/app/difflib.py")).toBe(false);
    // A script's own directory comes first on the import path.
    expect(judged([["python3", "scripts/holdout.py"]], "scripts/difflib.py")).toBe(true);
  });

  test("tox and nox protect the requirement files they install from", () => {
    expect(judged([["tox"]], "requirements-dev.txt")).toBe(true);
    expect(judged([["nox"]], "ci/constraints.txt")).toBe(true);
  });
});

describe("the program", () => {
  test("a bare program name is looked up on the search path, never in the repository", () => {
    expect(judgePathsOf({ checks: [], heldOut: [["holdout.sh"]] }).unknown).toEqual([0]);
    expect(judgePathsOf({ checks: [], heldOut: [["./holdout.sh"]] }).unknown).toEqual([]);
    expect(
      judgePathsOf({
        checks: [],
        heldOut: [
          ["sh", "-ec", "true"],
          ["bash", "-s"],
        ],
      }).unknown,
    ).toEqual([0, 1]);
  });
});

describe("the tables", () => {
  test("are frozen", () => {
    expect(Object.isFrozen(HELD_OUT_RUNNER_PATHS)).toBe(true);
    expect(Object.isFrozen(RUNNER_DEFINITION_PATHS)).toBe(true);
    for (const paths of Object.values(RUNNER_DEFINITION_PATHS))
      expect(Object.isFrozen(paths)).toBe(true);
    expect(Object.isFrozen(BUILTIN_PROTECTED_PATHS)).toBe(true);
  });

  test("every glob compiles", () => {
    const all = [...HELD_OUT_RUNNER_PATHS, ...Object.values(RUNNER_DEFINITION_PATHS).flat()];
    for (const glob of all) expect(() => new Bun.Glob(foldProtectedPath(glob))).not.toThrow();
    expect(protectedPathMatches("{vitest,vite,jest,babel}.config.*", "Vitest.Config.ts")).toBe(
      true,
    );
  });
});
