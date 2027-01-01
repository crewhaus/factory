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
 * What this cannot see: a start by a package that itself only hands the call on to a third
 * one, and what a listed file passes to a runner it already uses. The behaviour itself is
 * tested in each package, with a real child in a folder whose `.env` sets both names.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, posix, sep } from "node:path";
import { isTestOnly } from "./test-only";

const ROOT = dirname(import.meta.dir);

/** Ways a source file starts a process, each with a line that must be found. */
const STARTS: ReadonlyArray<{ readonly pattern: RegExp; readonly planted: string }> = [
  { pattern: /\bBun\.spawn\b/, planted: 'const p = Bun.spawn(["ls"], { env });' },
  { pattern: /\bBun\.spawnSync\b/, planted: 'Bun.spawnSync(["ls"]);' },
  { pattern: /\bBun\.\$/, planted: "await Bun.$`ls`;" },
  { pattern: /\bBun\s*(?:\?\.\s*)?\[/, planted: 'Bun["spawn"](["ls"]);' },
  { pattern: /\}\s*=\s*Bun\b/, planted: "const { spawn: start } = Bun;" },
  { pattern: /\bchild_process\b/, planted: 'import { execFile } from "node:child_process";' },
  {
    pattern: /\bimport\s*\{[^}]*(?:\$|\bspawn(?:Sync)?\b)[^}]*\}\s*from\s*["']bun["']/,
    planted: 'import {\n  type Subprocess,\n  $,\n} from "bun";',
  },
  { pattern: /\bspawnBounded\b/, planted: "const r = await spawnBounded({ cmd: argv });" },
  {
    pattern: /\brunToEnd\b/,
    planted: "const r = runToEnd({ cmd: argv, timeoutMs, maxOutputBytes });",
  },
];

/** One hit for each place that starts a process. */
const CALLS =
  /\bBun\.spawn(?:Sync)?\b|\bBun\.\$|\bBun\s*(?:\?\.\s*)?\[|(?<!\bfunction\s+)\b(?:spawnBounded|runToEnd)\s*\(/g;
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

/** `source` without its comment lines. */
function codeOf(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(?:\*|\/\*|\/\/)/.test(line))
    .join("\n");
}

const startsProcess = (code: string): boolean => STARTS.some(({ pattern }) => pattern.test(code));

/** How many places in `code` start a process; the type `typeof Bun.spawn` is none. */
function startsIn(code: string): number {
  const values = code.replace(/\btypeof\s+Bun\.spawn(?:Sync)?\b/g, "");
  const bare = /\bchild_process\b|\}\s*=\s*Bun\b|\bfrom\s*["']bun["']/.test(values);
  return [...values.matchAll(CALLS), ...(bare ? values.matchAll(BARE_CALLS) : [])].length;
}

/** Every non-test source file of every package, without comments, by its path from the root. */
function readSources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const found of new Bun.Glob("packages/*/src/**/*.{ts,tsx}").scanSync({ cwd: ROOT })) {
    const file = found.split(sep).join("/");
    if (!isTestOnly(file)) out.set(file, codeOf(readFileSync(join(ROOT, file), "utf8")));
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
  const imports = new Map([...sources].map(([file, code]) => [file, importsOf(code)] as const));
  const fileAt = (importer: string, from: string): string => {
    const base = posix.join(posix.dirname(importer), from).replace(/\.js$/, "");
    const found = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base];
    return found.find((path) => sources.has(path)) ?? "";
  };
  const starting = [...sources].filter(([, code]) => startsProcess(code)).map(([file]) => file);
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
      .filter((file) => any.test(sources.get(file) as string))
      .map((file) => ({ file, plain: plain.test(sources.get(file) as string) }));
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
  for (const { pattern, planted } of STARTS) {
    expect({ planted, found: pattern.test(codeOf(planted)) }).toEqual({ planted, found: true });
    expect(startsProcess(codeOf(`// ${planted.replaceAll("\n", " ")}\n`))).toBe(false);
  }
  expect(startsProcess('import { Glob } from "bun";\nconst spawned = 1;\n')).toBe(false);
});

test("every tool file that starts a process is reviewed: it marks the child, or says why not", () => {
  const tools = [...SOURCES].filter(([file]) => isTool(file));
  const found = tools.filter(([, code]) => startsProcess(code)).map(([file]) => file);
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
});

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
      ([path, code]) => path.startsWith(root) && /\bagentChildEnv\s*(?:<[^>]*>)?\(/.test(code),
    );
    expect({ file, calls }).toEqual({ file, calls: true });
  }
});
