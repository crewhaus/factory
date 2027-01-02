/**
 * 0.8.0 (design/0.8.0-provability-release.md §1 principle 1, §5.2, §5.3) —
 * where the runtime keeps its own record of a run, and the files that
 * control it. The run hands these roots to permission-engine's
 * runtime-state floor (`EvaluateOptions.protectedRoots`), which no rule can
 * lift: it denies a call that writes inside one. `Bash` and `RunCommand`
 * remain outside what it can see.
 *
 * - The record the gates read as evidence: the session event logs (every
 *   `tool_use` input and `tool_result` output, verbatim — the evidence the
 *   provability gate grounds a claim on and `continuity.proof` resolves),
 *   the tool results the runtime spilled to a file (the whole output a long
 *   fetch grounds on, whose head alone the log holds) and the proof bundles
 *   (the audit artifact). Evidence is checked, never believed, only while
 *   the agent cannot write it: a `Write` that appends a hand-made fetch to
 *   the log would ground any text under any URL.
 * - The files that control the run, which decide what the agent may do
 *   next: the harness's run directory (`.crewhaus/run`: the runfiles, logs
 *   and control files a daemon keeps there), its settings file
 *   (`.crewhaus/settings.json`: permission rules, runtime hooks and the
 *   manager's spawn hooks), the copies its rehearsals run in
 *   (`.crewhaus/rehearsal-work`) and Hangar's directory (the Hangar root, where
 *   `crewhaus hangar` keeps its token and settings) and registry file.
 * - The records a harness's gates and janitors keep: the deploy approvals and
 *   environments, the graders, the judge calibration, the evals, datasets,
 *   retention pins, audit trail, graph checkpoints, advice, the knowledge-sync
 *   marker, the staged proposals, the routing freeze marker, the scope-audit
 *   baseline, the security corpus, watchme's records (its judgments and the
 *   specs it synthesizes), the recorded ratings and the few-shot pools.
 * - Each steward workspace's git directory, `.crewhaus/workspaces/<binding>/repo`:
 *   the managed clone `@crewhaus/tool-work/workspace` publishes from. Its
 *   worktrees are where the agent works, so they are not roots; the `.git` file
 *   in each is a `.git` name the floor already denies a write to.
 * - The operator's configuration in the working directory: the environment
 *   files Bun loads there, any file `manager.envFiles` declares, and the
 *   `bunfig.toml` and `.npmrc` there.
 * - A managed run's whole tenants root, and the approvals file beside session
 *   logs that a session directory puts at the working directory.
 * - In a harness's own directory, what its next start runs. Each test here is
 *   the weakest that matches what it protects ({@link Standing}): a directory
 *   that holds a spec, under a default name or the one the running bundle
 *   carries, keeps `dist`, `build` and `node_modules` as generated trees; a
 *   compiled non-interactive bundle running from there also keeps the spec and
 *   the root `package.json`, `tsconfig.json` and `jsconfig.json`; a bundle
 *   started from inside its own directory keeps its code files, its manifest
 *   and lockfile, its dependencies and the spec's names; a compiled
 *   non-interactive bundle in a directory below keeps that directory and what
 *   lies between it and the working directory. A bundle is told by the header of
 *   its entry or by the manifest `crewhaus compile` stamps beside it, and an eval
 *   bridge keeps what the harness it measures keeps. A plain project, a project
 *   under another harness and an interactive target keep editing their own files.
 *
 * CrewHaus's own code still writes all of them; the floor applies to tool
 * calls only.
 *
 * Each root is given every way a path the canonicaliser produces can spell
 * it: absolute as resolved, absolute with symlinks followed (macOS's
 * `/var` → `/private/var`; a root that does not exist yet is followed as far
 * as it does), and workspace-relative when it lies inside the working
 * directory, as resolved and with links followed (what a tool that declares no
 * operative arguments carries, and what the floor compares a directory the
 * call acts beneath with).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_ROOT_DIR } from "@crewhaus/event-log";
import { hangarStateRoots, registryStateFiles } from "@crewhaus/harness-registry";
import { userSettingsFile } from "@crewhaus/hooks-engine";
import { APPROVALS_DIRNAME, DEFAULT_APPROVALS_FILENAME } from "@crewhaus/session-store";
import { SKILLS_RELATIVE } from "@crewhaus/skills-registry";
import type { Tenant } from "@crewhaus/tenancy";
import { DEFAULT_ROOT_DIR as TOOL_RESULTS_ROOT_DIR } from "@crewhaus/tool-result-store";
import { protectedRootHolding, rootsBesideStore } from "@crewhaus/tool-safety/fs";
import { hookTargetFiles } from "./hook-targets";
import { climbsAfterName, mayLieAnywhere, placeRecordingCanonicalizer } from "./path-canonical";
import { CANONICAL_MEMORY_FILES } from "./project-memory";

/**
 * The copies of a harness its rehearsals run in, relative to it: a rehearsal's own process
 * runs inside one, so the copy it works in is never under this name for it.
 */
const REHEARSAL_COPIES = join(".crewhaus", "rehearsal-work");

/**
 * The files that control a run, relative to its working directory: the run
 * directory, all of it, and the settings file, exactly that file (its
 * neighbours, such as `settings.json.bak` or `.crewhaus/notes.md`, are not
 * protected).
 */
const CONTROL_FILES: readonly string[] = [
  join(".crewhaus", "run"),
  REHEARSAL_COPIES,
  join(".crewhaus", "settings.json"),
];

/** The records a harness's gates and janitors keep. */
const GATE_RECORDS: readonly string[] = [
  join(".crewhaus", "approvals"),
  join(".crewhaus", "environments.json"),
  join(".crewhaus", "graders"),
  join(".crewhaus", "judge-calibration.json"),
  join(".crewhaus", "evals"),
  join(".crewhaus", "datasets"),
  join(".crewhaus", "retention.json"),
  join(".crewhaus", "audit"),
  join(".crewhaus", "graphs"),
  join(".crewhaus", "advice"),
  join(".crewhaus", "cloud"),
  // The knowledge-sync marker: exactly that file.
  join(".crewhaus", "knowledge.json"),
  // The proposals `crewhaus propose` and Home stage for a person to adopt.
  join(".crewhaus", "proposals"),
  // The routing freeze marker `crewhaus route freeze` pins: exactly that file.
  join(".crewhaus", "routing", "freeze.json"),
  // The scope-audit baseline `doctor --philosophy-alignment --accept-baseline`
  // writes: exactly that file.
  join(".crewhaus", "scope-audit", "baseline.json"),
  // The rule corpus `crewhaus security corpus` writes: exactly that file.
  join(".crewhaus", "security-corpus", "corpus.json"),
  // The SLO intake gate the monitor flips: exactly that file. The operator record is a
  // separate file under `.crewhaus/run`.
  join(".crewhaus", "slo", "intake.json"),
  // watchme's records: the judgments `crewhaus watchme report` appends and the specs
  // `crewhaus watchme synthesize` writes for a person to review and adopt.
  join(".crewhaus", "watchme"),
  // The ratings and feedback the web UI host, the gateway and the CLI record, which
  // distill, the janitor's auto-distill and `lessons update` read.
  join(".crewhaus", "feedback"),
  // The few-shot pools `crewhaus fewshot harvest` writes and `optimize --few-shot` reads.
  join(".crewhaus", "fewshot"),
];

/** Where the steward workspace engine keeps one directory per repository binding. */
export const WORKSPACES_DIR = join(".crewhaus", "workspaces");

/**
 * Each steward workspace's git directory: `<cwd>/.crewhaus/workspaces/<name>/repo` for
 * every entry under {@link WORKSPACES_DIR} when the run starts. Roots are computed once
 * per run, so the engine creates each binding's directory at boot, before any run reads
 * them; a clone made later in the run is already named here. The worktrees beside it
 * (`wt/`) are not roots.
 */
export function workspaceGitRoots(cwd: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(cwd, WORKSPACES_DIR), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return names.sort().map((name) => resolve(cwd, WORKSPACES_DIR, name, "repo"));
}

/** Where the durable-execution idempotency store keeps its records by default. */
const IDEMPOTENCY_DIR = join(".crewhaus", "idempotency");

/**
 * The idempotency store's roots: the default directory, and the directory
 * `CREWHAUS_IDEMPOTENCY_STORE=file:<dir>` names (`@crewhaus/durable-execution`
 * reads the same variable; `file` and `file:` mean the default), resolved
 * against `cwd`. A variable can add a root and never move one.
 */
function idempotencyRoots(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const roots = [resolve(cwd, IDEMPOTENCY_DIR)];
  const raw = env["CREWHAUS_IDEMPOTENCY_STORE"];
  if (raw?.startsWith("file:") === true && raw.length > "file:".length) {
    roots.push(resolve(cwd, raw.slice("file:".length)));
  }
  return roots;
}

/** Every file Bun loads into a process started here, whichever NODE_ENV. */
const ENV_FILES: readonly string[] = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
];

/** What Bun and npm read from the working directory of any process. */
const START_CONFIG: readonly string[] = ["bunfig.toml", ".npmrc"];

/** The names a spec goes by at a harness's root. */
const SPEC_NAMES: readonly string[] = ["crewhaus.yaml", "crewhaus.yml"];

/** The trees `crewhaus compile` and a package manager generate at a harness's root. */
const INSTALLED_TREES: readonly string[] = ["dist", "build", "node_modules"];

/**
 * What a compiled non-interactive harness reads when it starts or compiles again, beside
 * its spec ({@link Standing.specNames}).
 */
const COMPILED_INPUTS: readonly string[] = ["tsconfig.json", "jsconfig.json", "package.json"];

/**
 * The name `crewhaus compile` stamps in the manifest beside a bundle's entry.
 * Mirrors `BUNDLE_MANIFEST_NAME` in `@crewhaus/harness-supervisor`, which this
 * package does not depend on; a test holds the two equal.
 */
export const COMPILED_BUNDLE_NAME = "crewhaus-compiled-bundle";

/** The spec's own `target:` line. */
const TARGET_LINE = /^target:\s*["']?([A-Za-z-]+)/m;

/** The spellings of a code file's name, which all stand for one module. */
const CODE_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
];

/** A bundle's code, at the top of the directory it runs from. */
const BUNDLE_CODE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/** A lockfile at the top of the directory a bundle runs from. */
const BUNDLE_LOCK = /\.lock$/;

/**
 * What a bundle resolves its modules and installs its dependencies from, whether
 * or not each exists yet. Other JSON at the top of its directory is an agent's
 * own data: `crewhaus compile` emits no other JSON file there.
 */
const BUNDLE_CONFIG: readonly string[] = [
  "node_modules",
  "tsconfig.json",
  "jsconfig.json",
  "package.json",
];

/** The lockfile a bundle's install reads, whether or not it exists yet. */
const BUNDLE_LOCKFILES: readonly string[] = ["bun.lock", "bun.lockb"];

/**
 * The header a target's emitter writes at the top of a bundle's entry, with the target it
 * names; for an eval bridge, the shape it measures; and the line `crewhaus compile` puts
 * directly below it for a spec under another name than {@link SPEC_NAMES}, with that name
 * as JSON.
 */
const ENTRY_HEADER =
  /^\/\/ Source spec: .*\(target: ([A-Za-z-]+),(?: ir version: \d+, measures: ([A-Za-z-]+)\))?.*(?:\r?\n\/\/ Spec file: (.*))?/m;

/** How every such header starts. */
const ENTRY_HEADER_START = /^\/\/ Source spec: /m;

/** The comment and blank lines a file starts with, where the emitters write the header. */
const FIRST_COMMENTS = /^(?:(?:#!|\/\/).*(?:\r?\n|$)|[ \t]*\r?\n)*/;

/**
 * An entry no disk holds: the one of a single-file binary, a path inside the program, and
 * the names Bun gives a program it was handed as text (`bun -e`, `bun run -`).
 */
const VIRTUAL_ENTRY = /[\\/](?:(?:\$bunfs|~BUN)[\\/]|\[(?:eval|stdin)\]$)/;

/** The directory `crewhaus compile --with-eval-harness` writes its bridge to, in the bundle's own. */
const BRIDGE_DIRECTORY = "eval";

/**
 * The gate records a tool keeps its own store in, through a format of its own:
 * `DatasetPut` adds a version to `.crewhaus/datasets` and `EvalBaselinePin` a
 * pin to `.crewhaus/evals` ({@link relocatingFieldLeftOut}). Written out, so a
 * root added later is the floor's until someone puts it here on purpose.
 */
const TOOL_STORES: readonly string[] = [join(".crewhaus", "datasets"), join(".crewhaus", "evals")];

/** `path` with every symlink on its existing part followed, or `undefined` when nothing of it exists. */
function followed(path: string): string | undefined {
  const rest: string[] = [];
  let head = path;
  for (let depth = 0; depth < 256; depth += 1) {
    try {
      const real = realpathSync(head);
      // Rebuilt one name at a time: the list is never spread into join.
      return rest.reduceRight((built, name) => join(built, name), real);
    } catch {
      const parent = dirname(head);
      if (parent === head) return undefined;
      rest.push(basename(head));
      head = parent;
    }
  }
  return undefined;
}

/** Is `inner` `outer` itself, or inside it? */
function within(inner: string, outer: string): boolean {
  const rel = relative(outer, inner);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** `path` relative to `cwd` when it lies strictly inside it. */
function insideSpelling(cwd: string, path: string): string | undefined {
  const rel = relative(cwd, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    ? rel
    : undefined;
}

/** The run's record, unspelled: its session logs, spilled tool results and proof bundles. */
function recordRootPaths(
  sessionRootDir: string | undefined,
  tenant: Tenant | undefined,
  cwd: string,
): string[] {
  const sessions = resolve(cwd, sessionRootDir ?? DEFAULT_ROOT_DIR);
  const toolResults = resolve(cwd, tenant?.toolResultRoot ?? TOOL_RESULTS_ROOT_DIR);
  const proofs =
    tenant !== undefined
      ? resolve(cwd, tenant.sessionRoot, "..", "proofs")
      : resolve(cwd, ".crewhaus", "proofs");
  return [sessions, toolResults, proofs];
}

/**
 * The directory a managed run's tenants live under, when the session root has
 * the shape `buildTenant` gives it (`<tenantsRoot>/<id>/sessions`). An override
 * puts it somewhere else, and its parent is then no tenants root.
 */
function tenantsRootPaths(tenant: Tenant | undefined, cwd: string): string[] {
  if (tenant === undefined) return [];
  const sessions = resolve(cwd, tenant.sessionRoot);
  return basename(sessions) === "sessions" && basename(dirname(sessions)) === tenant.id
    ? [resolve(sessions, "..", "..")]
    : [];
}

/**
 * The files `manager.envFiles` declares in `<cwd>/.crewhaus/settings.json`,
 * resolved against `cwd`. Tolerant as the supervisor's own reader is, and equal
 * to it (a test holds the two together): a missing or malformed file, a key of
 * the wrong type and a bad entry each read as nothing.
 */
export function declaredEnvFiles(cwd: string): string[] {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(resolve(cwd, ".crewhaus", "settings.json"), "utf8"));
  } catch {
    return [];
  }
  if (typeof settings !== "object" || settings === null) return [];
  const manager = (settings as Record<string, unknown>)["manager"];
  if (typeof manager !== "object" || manager === null || Array.isArray(manager)) return [];
  const declared = (manager as Record<string, unknown>)["envFiles"];
  if (!Array.isArray(declared)) return [];
  return declared
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => resolve(cwd, entry));
}

/**
 * What the working directory is to this process, which decides how much of it
 * is the harness's own installation rather than a project the run was asked to
 * edit. The same files can be both, so each answer is the weakest test that
 * matches what it protects.
 */
type Standing = {
  /**
   * A spec sits at the working directory: under a name of {@link SPEC_NAMES},
   * under the one the running entry carries, wherever that entry lies, or as the
   * file the run was started from ({@link runSpecFileScope}). An entry that cannot
   * be read ({@link Entry.unread}) may name one, so it counts as well. Its `dist`,
   * `build` and `node_modules` are generated or installed, and a tool that works on
   * the directory recompiles or installs rather than editing them by hand. A project
   * with no spec keeps them as ordinary directories.
   */
  readonly holdsSpec: boolean;
  /**
   * The process is a compiled non-interactive bundle: its entry lies inside the
   * working directory and not under `node_modules`, and the target the entry's
   * header names, or the `target:` of a spec with a default name at the working
   * directory, is present and is neither `cli` nor `browser`. The directory is
   * then this harness's installation alone, so the spec and the root
   * `package.json`, `tsconfig.json` and `jsconfig.json` are its compiled inputs.
   * An interactive target keeps editing them, as its project's files.
   */
  readonly compiledDaemon: boolean;
  /**
   * Does the running entry hold project memory and skills ({@link memoryFloorRoots})?
   * Its header names a target of {@link MEMORY_FLOOR_TARGETS}, or it cannot be read.
   * Where the entry lies does not matter.
   */
  readonly entryHoldsMemory: boolean;
  /**
   * The names the harness's spec goes by: {@link SPEC_NAMES}, and the one the
   * entry carries when its own header names a non-interactive target. An
   * interactive bundle's spec is its project's file, whatever lies beside it. They
   * are roots where {@link Standing.compiledDaemon} holds, as it does for each entry
   * that adds a name here.
   */
  readonly specNames: readonly string[];
  /**
   * The bundle this process started from, by names relative to the working
   * directory. The entry is a bundle's when its header names a non-interactive
   * target, whatever `package.json` lies beside it, or when the manifest
   * `crewhaus compile` stamps does; the header of an interactive target alone
   * says nothing, since such a bundle may sit in a person's own project
   * directory. A directory below the working directory is named whole; when the
   * entry is a non-interactive target's, so are {@link SPEC_NAMES} at the working
   * directory and the dependencies, manifest and resolver config of each
   * directory from the bundle's parent up to it, and an interactive target's
   * bundle leaves its project to the rules. In a bundle started from inside
   * itself, its dependencies, its manifest, its lockfile, its resolver config and
   * {@link SPEC_NAMES} are named, whether or not each exists, with the code files
   * and lockfiles at the top of the directory present when the run starts and
   * every other spelling of each code file's name (`agent.js` and `agent.js.ts`
   * for `agent.ts`). A file an agent adds there for its own notes or data, such
   * as `state.json`, stays the rules' to decide. An interactive target in the
   * directory of a spec with a default name names nothing here. An eval bridge
   * names its own directory and, in the same way, the one of the harness it
   * measures, which holds it.
   */
  readonly ownBundle: readonly string[];
};

/**
 * The answers so far, by working directory, entry and the path of the spec the
 * run was started from. Answered once per process: a child loop computes its
 * roots again, and a call that moves the spec does not change the answer for the
 * rest of the process. The path is part of the key, and whether a file is there
 * is part of the answer.
 */
const STANDINGS = new Map<string, Standing>();

/** `entry` relative to the working directory, when it really lies inside it and not under `node_modules`. */
function entryInside(cwd: string, entry: string): string | undefined {
  let real: string;
  try {
    // A compiled binary's virtual entry has no real path, and lies in no directory here.
    real = realpathSync(entry);
  } catch {
    return undefined;
  }
  const rel = insideSpelling(followed(cwd) ?? cwd, real);
  return rel === undefined || rel.split(sep).includes("node_modules") ? undefined : rel;
}

/** The `target:` of the spec at `cwd`, in the order the supervisor finds a spec. */
function specTarget(cwd: string): string | undefined {
  for (const name of SPEC_NAMES) {
    let source: string;
    try {
      source = readFileSync(join(cwd, name), "utf8");
    } catch {
      continue;
    }
    return TARGET_LINE.exec(source)?.[1];
  }
  return undefined;
}

/** Does the manifest in `dir` carry the name `crewhaus compile` stamps? */
function holdsBundleManifest(dir: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return (
      typeof manifest === "object" &&
      manifest !== null &&
      (manifest as Record<string, unknown>)["name"] === COMPILED_BUNDLE_NAME
    );
  } catch {
    return false;
  }
}

/** Does this target answer without a person at its prompt? No target is no answer. */
function nonInteractive(target: string | undefined): boolean {
  return target !== undefined && target !== "cli" && target !== "browser";
}

/**
 * The spec's file name as an entry carries it, read back: a plain file name, or
 * `undefined` for anything else, a path and a text that does not parse included. What
 * separates a directory from a name is the system's own rule, so a backslash does on
 * Windows and is part of the name elsewhere.
 */
function carriedSpecName(json: string | undefined): string | undefined {
  if (json === undefined) return undefined;
  let name: unknown;
  try {
    name = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof name !== "string" || name === "" || name === "." || name === "..") return undefined;
  return name.includes("\0") || basename(name) !== name ? undefined : name;
}

/** What a running entry says about itself. */
type Entry = {
  /** The target its header names; for an eval bridge, the shape it measures. */
  readonly target?: string;
  /** The name of its spec's file, when that is not one of {@link SPEC_NAMES}. */
  readonly specName?: string;
  /**
   * Is it a non-interactive target's? Its header names the target; an entry with no
   * such header goes by the file name the daemon targets give it.
   */
  readonly daemon: boolean;
  /** Is it an eval bridge that names the shape it measures? */
  readonly bridge?: true;
  /**
   * What it is cannot be told: it is not on the disk, is no regular file or cannot be
   * read, or it starts with a header that names no target. A program without a header is
   * none of these, and neither is {@link VIRTUAL_ENTRY}.
   */
  readonly unread?: true;
};

/**
 * {@link Entry}, read from the file once, wherever it lies. In an entry inside the working
 * directory (at `entryRel`) the header is looked for in the whole file, and in any other
 * only among the comments it starts with: a program elsewhere may hold such a line in its
 * code.
 */
function readEntry(entry: string | undefined, entryRel: string | undefined): Entry {
  if (entry === undefined || entry === "" || VIRTUAL_ENTRY.test(entry)) return { daemon: false };
  let source: string;
  try {
    if (!statSync(entry).isFile()) return { daemon: false, unread: true };
    source = readFileSync(entry, "utf8");
  } catch {
    return { daemon: false, unread: true };
  }
  const start = FIRST_COMMENTS.exec(source)?.[0] ?? "";
  const header = ENTRY_HEADER.exec(entryRel !== undefined ? source : start);
  const named = header?.[1];
  if (named === undefined) {
    return {
      daemon: basename(entryRel ?? entry) === "daemon.ts",
      ...(ENTRY_HEADER_START.test(start) ? { unread: true as const } : {}),
    };
  }
  const measured = named === "eval" ? header?.[2] : undefined;
  const target = measured ?? named;
  const specName = carriedSpecName(header?.[3]);
  return {
    target,
    ...(specName !== undefined ? { specName } : {}),
    daemon: nonInteractive(target),
    ...(measured !== undefined ? { bridge: true as const } : {}),
  };
}

/** {@link Standing.ownBundle} for a bundle in `dir`, a directory below the working directory. */
function bundleBelowNames(dir: string, daemon: boolean): readonly string[] {
  if (!daemon) return [dir];
  const names = new Set([dir, ...SPEC_NAMES]);
  let at = dir;
  do {
    at = dirname(at);
    for (const name of BUNDLE_CONFIG) names.add(join(at, name));
  } while (at !== ".");
  return [...names];
}

/** {@link Standing.ownBundle}, for the entry at `entryRel` in `cwd`. */
function ownBundleNames(
  cwd: string,
  entryRel: string,
  entry: Entry,
  compiledDaemon: boolean,
): readonly string[] {
  const dir = dirname(entryRel);
  // A bridge lies in a directory of the bundle it measures, which that harness holds.
  const dirs = [
    dir,
    ...(entry.bridge === true && basename(dir) === BRIDGE_DIRECTORY ? [dirname(dir)] : []),
  ];
  return dirs.flatMap((one) => bundleNamesAt(cwd, one, entry, compiledDaemon));
}

/** {@link ownBundleNames} for a bundle in `dir`, relative to `cwd`. */
function bundleNamesAt(
  cwd: string,
  dir: string,
  entry: Entry,
  compiledDaemon: boolean,
): readonly string[] {
  if (!nonInteractive(entry.target) && !holdsBundleManifest(join(cwd, dir))) return [];
  if (dir !== ".") return bundleBelowNames(dir, compiledDaemon || entry.daemon);
  const names = new Set([...BUNDLE_CONFIG, ...BUNDLE_LOCKFILES, ...SPEC_NAMES]);
  try {
    for (const file of readdirSync(cwd, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      if (BUNDLE_LOCK.test(file.name)) names.add(file.name);
      if (!BUNDLE_CODE.test(file.name)) continue;
      names.add(file.name);
      const stem = file.name.slice(0, file.name.lastIndexOf("."));
      for (const extension of CODE_EXTENSIONS) {
        names.add(`${stem}${extension}`);
        names.add(`${stem}.js${extension}`);
      }
      names.add(`${stem}.js.json`);
    }
  } catch {
    // An unreadable directory lists no files; the names above still hold.
  }
  return [...names];
}

/**
 * Is `specFile`, a path as a person gave it, a file of the working directory? Links of its
 * directory are followed and the file's own is not: a link in the working directory is a
 * spec there, wherever it leads.
 */
function liesAt(cwd: string, specFile: string | undefined): boolean {
  if (specFile === undefined || !existsSync(specFile)) return false;
  const dir = dirname(specFile);
  return (followed(dir) ?? dir) === (followed(resolve(cwd)) ?? resolve(cwd));
}

/** {@link Standing}, read from the disk the first time and remembered after. */
function standingOf(cwd: string, entry: string | undefined, runSpecFile?: string): Standing {
  const specFile = runSpecFile ? resolve(cwd, runSpecFile) : undefined;
  const key = `${cwd}\0${entry ?? ""}\0${specFile ?? ""}`;
  const known = STANDINGS.get(key);
  if (known !== undefined) return known;
  const holds = (name: string): boolean => existsSync(join(cwd, name));
  const defaultSpec = SPEC_NAMES.some(holds);
  // The entry is the program that was started: what it says holds wherever it lies. Only an
  // entry inside the working directory makes that directory a compiled harness's own.
  const entryRel = entry === undefined ? undefined : entryInside(cwd, entry);
  const running = readEntry(entry, entryRel);
  const { target: entryTarget, specName } = running;
  const unread = running.unread === true;
  const compiledDaemon =
    entryRel !== undefined &&
    (nonInteractive(entryTarget) || (defaultSpec && nonInteractive(specTarget(cwd))));
  const specNames =
    specName !== undefined && nonInteractive(entryTarget) ? [...SPEC_NAMES, specName] : SPEC_NAMES;
  const standing: Standing = {
    holdsSpec:
      defaultSpec || unread || (specName !== undefined && holds(specName)) || liesAt(cwd, specFile),
    compiledDaemon,
    entryHoldsMemory: unread || holdsMemory(entryTarget),
    specNames,
    // Only a spec with a default name says that this directory is its project: the bundle of
    // a spec under another name keeps the directory it was written to.
    ownBundle:
      entryRel !== undefined && (!defaultSpec || compiledDaemon)
        ? ownBundleNames(cwd, entryRel, running, compiledDaemon)
        : [],
  };
  STANDINGS.set(key, standing);
  return standing;
}

/** Every way the canonicaliser can spell `root`, added to `into`. */
function addSpellings(into: Set<string>, root: string, cwd: string): void {
  into.add(root);
  const real = followed(root);
  if (real !== undefined) into.add(real);
  const rel = insideSpelling(cwd, root);
  if (rel !== undefined) into.add(rel);
  // A root reached through a link has a workspace-relative name of its own.
  const realRel = real !== undefined ? insideSpelling(followed(cwd) ?? cwd, real) : undefined;
  if (realRel !== undefined) into.add(realRel);
}

/**
 * The runtime-state roots of a run, in these groups.
 *
 * - The run's record: its session-log root (`sessionRootDir` as
 *   `runChatLoop` resolved it — the tenant's, `CREWHAUS_SESSION_DIR`, or
 *   event-log's default), its tool-result spill root (the tenant's
 *   `toolResultRoot`, else `<cwd>/.crewhaus/tool-results`, where the runtime
 *   saves an output too long for the log — `@crewhaus/tool-result-store`) and
 *   its proofs root (the tenant's `proofs/`, else `<cwd>/.crewhaus/proofs`,
 *   where every spec's bundles and artifacts live). With them, a managed
 *   run's whole tenants root, when the tenant has `buildTenant`'s shape, so
 *   the files under it are the operator's and each tenant's own store's.
 * - The files that control the run, against `cwd` whatever the tenant:
 *   `.crewhaus/run` and `.crewhaus/settings.json`, which are the files the
 *   run loads its settings layer and hooks from, and the supervisor keeps
 *   its run files in, both in the harness directory the run works in; the
 *   records a harness's gates and janitors keep; the environment files Bun
 *   loads from there; and its `bunfig.toml` and `.npmrc`. These hold at every
 *   working directory, with or without a spec. Exact files stay exact: a
 *   neighbour such as `.env.example` or `.crewhaus/graders.yaml` is not one,
 *   and neither is the routing store's scoreboard beside the freeze marker,
 *   a dated scope audit beside its baseline, or a candidate file beside the
 *   security corpus.
 * - The approvals file beside session logs a session directory puts at the
 *   working directory or above it. The record's group leaves such a root to
 *   the rules; this one file stays protected. A default run adds nothing.
 * - The files `manager.envFiles` declares ({@link declaredEnvFiles}), read
 *   from the settings file once per call. One that holds the working
 *   directory (a declared `.` or `..`) is left to the rules.
 * - Hangar's directory and registry file: every Hangar root `env` names
 *   (`CREWHAUS_HANGAR_ROOT`, `<registryRoot>/hangar`) and `~/.crewhaus/hangar`
 *   always (`hangarStateRoots` in `@crewhaus/harness-registry`, beside the
 *   `resolveHangarRoot` the CLI and the fleet tools use), and the
 *   `harnesses.json` of `<registryRoot>` and of `~/.crewhaus`
 *   (`registryStateFiles`), so a variable can add a protected root and never
 *   move one. The default follows the home directory (`homedir()`), as the
 *   Hangar server's own fallback does.
 * - The user-level hooks file, `~/.crewhaus/settings.json`
 *   (`userSettingsFile` in `@crewhaus/hooks-engine`, the file its `loadHooks`
 *   reads first), exactly that file: a neighbour such as
 *   `~/.crewhaus/settings.json.bak` is not one.
 * - The idempotency store's records: `.crewhaus/idempotency`, and the
 *   directory `CREWHAUS_IDEMPOTENCY_STORE=file:<dir>` names. One that holds
 *   the working directory (`file:.`) is left to the rules. `env` is read for
 *   these three variables alone.
 * - What the harness's next start runs, by what the working directory is to
 *   this process ({@link Standing}): `dist`, `build` and `node_modules`; the
 *   compiled inputs, the spec among them under whatever name the entry carries;
 *   and the bundle the process started from. `entry` is the process's entry
 *   file, `Bun.main` unless a test names another; its header is read once,
 *   wherever the entry lies, and the answer is kept for the life of the
 *   process. With one that cannot be read, `dist`, `build` and `node_modules`
 *   are roots. A run that is not compiled says which file it was started from,
 *   `more.specFile` (a run's `specFile` option, else {@link runSpecFileScope}'s
 *   value): when that file lies at the working directory, `dist`, `build` and
 *   `node_modules` there are roots, and the spec itself is the project's to edit.
 * - The files the run's hooks name directly ({@link hookTargetFiles}): the
 *   argv of `manager.hooks.postCompile` and `.preSpawn` and each `hooks[].command`
 *   in `<cwd>/.crewhaus/settings.json`, and `more.hookCommands`, the commands of
 *   the hooks the run loaded, read as that module's docblock says (a command
 *   word written as a path, and the script a shell or an interpreter it starts
 *   is given; not a word built when the hook runs, a package script or a
 *   module, or what that script runs in turn). Exact files: a neighbour such as
 *   `prep.sh.bak` is not one, and a path that is a directory names nothing.
 * - The run directory of a spec in another directory: `<spec dir>/.crewhaus/run`,
 *   all of it (the spec's record, and a declared period's ledger and intake
 *   state), when `more.specDir` (a run's `specDir` option, else
 *   {@link runSpecDirScope}'s value) is set and its real path is not the working
 *   directory's. In the spec's own directory it is already `.crewhaus/run`.
 * - Project memory and skills, on a run in {@link credentialFloorScope} (a
 *   `channel` or `managed` run, and the loops it starts) whose entry's header or
 *   whose spec at the working directory names a target of
 *   {@link MEMORY_FLOOR_TARGETS}, or where one of the two cannot be read: the
 *   memory files the runtime loads at the working directory
 *   (`AGENTS.md`, `CLAUDE.md`, `CODE-COMPANION.md`, `AGENT.md` and `LESSONS.md`,
 *   exactly those files there) and the skill directories discovery reads,
 *   `<cwd>/.crewhaus/skills` and `~/.crewhaus/skills`, whole
 *   ({@link memoryFloorRoots}). The floor denies that run's agent tool calls that
 *   write them, and an operator edits them. The same names under another
 *   directory (a clone, a worktree, `docs/AGENTS.md`) are not roots, and plugin
 *   skill directories are not either.
 * - Each steward workspace's git directory, `<cwd>/.crewhaus/workspaces/<name>/repo`,
 *   for every entry there when the run starts ({@link workspaceGitRoots}). The
 *   engine's own git calls write it; they are not tool calls.
 *
 * The floor reads calls that write. A read of the run's record, a spilled
 * output's parts included, goes on as before.
 */
export function runtimeStateRoots(
  sessionRootDir: string | undefined,
  tenant: Tenant | undefined,
  cwd: string = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  entry: string | undefined = (globalThis as { Bun?: { main?: string } }).Bun?.main,
  more: {
    readonly hookCommands?: readonly string[];
    readonly specDir?: string;
    readonly specFile?: string;
  } = {},
): string[] {
  const sessions = resolve(cwd, sessionRootDir ?? DEFAULT_ROOT_DIR);
  const specDir = more.specDir ?? runSpecDirScope.getStore();
  const standing = standingOf(cwd, entry, more.specFile ?? runSpecFileScope.getStore());
  const atCwd = (names: readonly string[]): string[] => names.map((name) => resolve(cwd, name));
  /**
   * Each group of roots, and what becomes of a root that holds the working
   * directory itself. A new kind of root is one more entry here.
   */
  const groups: ReadonlyArray<{
    readonly roots: readonly string[];
    readonly holdingCwd: "skip" | "protect";
  }> = [
    // The run's record. A root that holds the working directory itself (a
    // session dir pointed at the workspace) would refuse every write the
    // agent makes: it is left to the permission rules rather than walled
    // off whole.
    // A tenants root that holds it is left to them the same way.
    {
      roots: [...recordRootPaths(sessionRootDir, tenant, cwd), ...tenantsRootPaths(tenant, cwd)],
      holdingCwd: "skip",
    },
    // The files that control the run: the working directory's, whatever the
    // tenant. They lie inside it, so they never hold it.
    {
      roots: [...CONTROL_FILES, ...GATE_RECORDS, ...ENV_FILES, ...START_CONFIG].map((file) =>
        resolve(cwd, file),
      ),
      holdingCwd: "protect",
    },
    // The approvals file of a session root the record's group left out above,
    // and the claims, lock, decision log and key beside it: a planted claim
    // would outrank the file.
    {
      roots: within(cwd, sessions)
        ? [join(sessions, DEFAULT_APPROVALS_FILENAME), join(sessions, APPROVALS_DIRNAME)]
        : [],
      holdingCwd: "protect",
    },
    // A declared `.` or `..` must not wall off the working directory.
    { roots: declaredEnvFiles(cwd), holdingCwd: "skip" },
    // Hangar's directory, every root the environment names and the default, and
    // its registry file. One that holds the working directory stays protected:
    // the floor refuses a run inside Hangar's directory that writes there.
    { roots: [...hangarStateRoots(env), ...registryStateFiles(env)], holdingCwd: "protect" },
    // The user-level hooks file: what runs around every run of this user's.
    { roots: [userSettingsFile()], holdingCwd: "protect" },
    // The idempotency store's records. A `file:<dir>` that holds the working
    // directory is left to the rules rather than walling it off.
    { roots: idempotencyRoots(cwd, env), holdingCwd: "skip" },
    // What the harness's next start runs. Each lies inside the working
    // directory, so none holds it.
    { roots: standing.holdsSpec ? atCwd(INSTALLED_TREES) : [], holdingCwd: "protect" },
    {
      roots: standing.compiledDaemon ? atCwd([...standing.specNames, ...COMPILED_INPUTS]) : [],
      holdingCwd: "protect",
    },
    { roots: atCwd(standing.ownBundle), holdingCwd: "protect" },
    // The files the run's hooks name directly. A hook that names the working
    // directory names nothing (a directory), and one that holds it is left to the rules.
    { roots: hookTargetFiles(cwd, more.hookCommands ?? []), holdingCwd: "skip" },
    // The run directory (spec record, period ledger) of a spec kept in another directory.
    { roots: specRecordRoots(specDir, cwd), holdingCwd: "skip" },
    // Project memory and skills on a channel or managed run, which an operator edits.
    { roots: memoryFloorRoots(cwd, standing.entryHoldsMemory), holdingCwd: "skip" },
    // Each steward workspace's git directory. It lies inside the working directory.
    { roots: workspaceGitRoots(cwd), holdingCwd: "protect" },
  ];
  const roots = new Set<string>();
  for (const group of groups) {
    for (const root of group.roots) {
      if (group.holdingCwd === "skip" && within(cwd, root)) continue;
      addSpellings(roots, root, cwd);
    }
  }
  return [...roots];
}

/** The state directories the file tools of a conversation that used profile notes keep out of. */
export type StateDirectories = {
  /** Each one's absolute path, for the tools that check their own targets on the bridge. */
  readonly dirs: readonly string[];
  /** Every way a path can spell one, for the engine (`EvaluateOptions.notesKeptOut`). */
  readonly spellings: readonly string[];
};

/**
 * The state directories (`.crewhaus`) of a run: in its working directory, in the harness
 * directory that holds its records, and in its spec's directory ({@link runSpecDirScope}, which
 * every loop that is given one enters). One that holds the working directory, by its name or by
 * where a link leads, is left out: every write would lie in it.
 */
export function stateDirectoriesOf(
  harnessDir: string,
  cwd: string = process.cwd(),
): StateDirectories {
  const spec = runSpecDirScope.getStore();
  const realCwd = followed(cwd) ?? cwd;
  const dirs = new Set<string>();
  const spellings = new Set<string>();
  for (const dir of [cwd, harnessDir, ...(spec !== undefined && spec !== "" ? [spec] : [])]) {
    const state = resolve(cwd, dir, ".crewhaus");
    const real = followed(state) ?? state;
    if (within(cwd, state) || within(realCwd, real)) continue;
    dirs.add(state);
    addSpellings(spellings, state, cwd);
  }
  return { dirs: [...dirs], spellings: [...spellings] };
}

/**
 * A store's own files as floor entries, each spelled as {@link runtimeStateRoots}
 * spells a root. They are protected FILES (`EvaluateOptions.protectedFiles`):
 * a call that names one, a path inside one, or acts beneath a directory
 * holding one is refused, except that a tool that checks its own targets on
 * the bridge (`checksOwnTargets`) is refused only for a path that names one,
 * so StateImport keeps working on the whole of `.crewhaus/state`. The
 * continuity store's files are the first.
 */
export function storeFileRoots(paths: readonly string[], cwd: string = process.cwd()): string[] {
  const out = new Set<string>();
  for (const path of paths) addSpellings(out, resolve(cwd, path), cwd);
  return [...out];
}

/**
 * The roots of the run's record alone, spelled as {@link runtimeStateRoots}
 * spells them: where a tool's own store may lie with the floor reading its own
 * format rather than the path ({@link relocatingFieldLeftOut}).
 */
export function runtimeRecordRoots(
  sessionRootDir: string | undefined,
  tenant: Tenant | undefined,
  cwd: string = process.cwd(),
): string[] {
  const roots = new Set<string>();
  for (const root of recordRootPaths(sessionRootDir, tenant, cwd)) {
    if (!within(cwd, root)) addSpellings(roots, root, cwd);
  }
  return [...roots];
}

/**
 * Does the floor leave out this field declared `relocates`? A store the tool
 * reads whole (`beneath`) and a service it is moved off (`url`) are not where
 * it writes, so they stay out. A path is the store the call writes, and it
 * stays out only where that store is the field's own: a session log's field
 * (the one whose default is the session directory, EmitTraceEvent's namespaced
 * `custom.*` lines) in the run's record, or a field whose default is a gate
 * record ({@link TOOL_STORES}: DatasetPut's versions, EvalBaselinePin's pins) in
 * that record, and in no other root. The value is the one the call names, else
 * the field's default, and anything else the floor reads as it reads any path.
 * A link is followed, so a store is placed by where it leads too, and one with a
 * `..` after a name by each place that names: every one has to be the field's own.
 * A path that may lie anywhere is in no store.
 */
export function relocatingFieldLeftOut(
  arg: {
    readonly field: string;
    readonly kind: string;
    readonly default?: string;
    readonly beneath?: unknown;
  },
  parsedInput: unknown,
  recordRoots: readonly string[],
  roots: readonly string[],
  cwd: string = process.cwd(),
): boolean {
  if (arg.kind !== "path" || arg.beneath !== undefined) return true;
  // A field read out of a nested value is not one this can place.
  if (arg.field.includes(".")) return false;
  const given =
    typeof parsedInput === "object" && parsedInput !== null
      ? (parsedInput as Record<string, unknown>)[arg.field]
      : undefined;
  const store = given === undefined || given === null ? arg.default : given;
  if (typeof store !== "string" || store === "") return false;
  const fieldDefault = arg.default;
  if (fieldDefault === undefined) return false;
  const isOwn = (at: string): boolean => keepsOwnStore(at, fieldDefault, recordRoots, roots, cwd);
  if (mayLieAnywhere(store, cwd)) return false;
  if (!climbsAfterName(store)) return isOwn(store);
  const read = placeRecordingCanonicalizer(cwd);
  read.canonicalizePath(store);
  // A place that cannot be told is no path in any store.
  return read.places().every((place) => place.at.every(isOwn));
}

/** Is `store` the own store of a field with this default, and in no other root? */
function keepsOwnStore(
  store: string,
  fieldDefault: string,
  recordRoots: readonly string[],
  roots: readonly string[],
  cwd: string,
): boolean {
  if (TOOL_STORES.some((kept) => resolve(cwd, kept) === resolve(cwd, fieldDefault))) {
    if (protectedRootHolding(store, [fieldDefault], cwd) === undefined) return false;
    return (
      protectedRootHolding(store, rootsBesideStore(fieldDefault, roots, cwd), cwd) === undefined
    );
  }
  // The session directory is the field's own wherever the run has moved it.
  const keepsLogs =
    resolve(cwd, fieldDefault) === resolve(cwd, DEFAULT_ROOT_DIR) ||
    protectedRootHolding(fieldDefault, recordRoots, cwd) !== undefined;
  if (!keepsLogs || protectedRootHolding(store, recordRoots, cwd) === undefined) return false;
  const others = roots.filter((root) => !recordRoots.includes(root));
  return protectedRootHolding(store, others, cwd) === undefined;
}

/**
 * The files a run that answers people other than its operator keeps from its
 * agent's tools, relative to its working directory: its credentials, and the
 * records that name the people it serves (the run ledger and the inputs
 * waiting for a decision or a run), and the copies its rehearsals run in, which
 * are given what they need of the first. Exact names: the rest of `.crewhaus/run`,
 * such as a daemon's status file, stays readable.
 */
const CREDENTIAL_ROOTS: readonly string[] = [
  ".env", // a directory of that name; the file is caught by name too
  join(".crewhaus", "secrets"),
  join(".crewhaus", "identity.json"),
  join(".crewhaus", "run", "control-token"),
  join(".crewhaus", "run", "mcp-token"),
  join(".crewhaus", "run", "gateway-jwt-secret"),
  join(".crewhaus", "run", "logs"),
  join(".crewhaus", "run", "control", "keys"),
  join(".crewhaus", "run", "control", "inputs"),
  join(".crewhaus", "run", "control", "runs"),
  REHEARSAL_COPIES,
];

/**
 * The roots behind permission-engine's `EvaluateOptions.credentialRoots`, spelled
 * as {@link runtimeStateRoots} spells its own: resolved, with links followed, and
 * workspace-relative. A file `manager.envFiles` declares joins them
 * ({@link declaredEnvFiles}), and a declared `.` or `..`, which holds the working
 * directory, is left to the rules. A file named as `isCredentialFileName` matches
 * is found by its name, in any directory, so it needs no root here.
 */
export function credentialFileRoots(cwd: string = process.cwd()): string[] {
  const roots = new Set<string>();
  for (const root of CREDENTIAL_ROOTS) addSpellings(roots, resolve(cwd, root), cwd);
  for (const root of declaredEnvFiles(cwd)) {
    if (!within(cwd, root)) addSpellings(roots, root, cwd);
  }
  return [...roots];
}

/** Set for the whole of a run that answers people other than its operator, nested loops included. */
export const credentialFloorScope = new AsyncLocalStorage<true>();

/**
 * The targets whose runs hold their project memory and skills on the floor: on a
 * run in {@link credentialFloorScope} (a `channel` or `managed` run, and the loops
 * it starts) whose entry's header or whose spec at the working directory names one
 * of these targets, or where one of the two cannot be read, the floor denies
 * the agent's tool calls that write them (`Bash` and `RunCommand` aside), and an
 * operator edits them.
 */
export const MEMORY_FLOOR_TARGETS = ["channel", "managed"] as const;

/** Is `target` one of {@link MEMORY_FLOOR_TARGETS}? */
function holdsMemory(target: string | undefined): boolean {
  return target !== undefined && (MEMORY_FLOOR_TARGETS as readonly string[]).includes(target);
}

/**
 * The memory files and skill directories of a run in {@link credentialFloorScope}
 * when the running entry holds them ({@link Standing.entryHoldsMemory}), or the target
 * of the spec at `cwd` is in {@link MEMORY_FLOOR_TARGETS} or cannot be read; `[]`
 * otherwise. The memory files are the ones the runtime loads
 * at the working directory (`CANONICAL_MEMORY_FILES`), exactly those; the skill
 * directories are the two discovery reads, `<cwd>/.crewhaus/skills` and
 * `~/.crewhaus/skills`, whole. The same names under another directory (a clone, a
 * worktree, `docs/AGENTS.md`) are not roots.
 */
function memoryFloorRoots(cwd: string, entryHoldsMemory: boolean): string[] {
  if (credentialFloorScope.getStore() !== true) return [];
  if (!entryHoldsMemory) {
    const target = specTarget(cwd);
    if (target !== undefined && !holdsMemory(target)) return [];
  }
  return [
    ...CANONICAL_MEMORY_FILES.map((name) => resolve(cwd, name)),
    resolve(cwd, SKILLS_RELATIVE),
    join(homedir(), SKILLS_RELATIVE),
  ];
}

/**
 * The scope kept on `globalThis` under this name. A run may start loops of another copy of
 * this package (`crewhaus optimize` imports a candidate's compiled bundle, which finds its
 * own packages), and they are part of the run, so every copy shares the scope.
 */
function sharedScope(name: string): AsyncLocalStorage<string> {
  const key = Symbol.for(`@crewhaus/runtime-core/${name}`);
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<string> | undefined>;
  const scope = holder[key] ?? new AsyncLocalStorage<string>();
  holder[key] = scope;
  return scope;
}

/**
 * The directory of the spec a run was started from, for the whole of that run, nested
 * loops included: `crewhaus run`, `crewhaus runs resume` and each eval that names its spec
 * enter it, so the spec directory's whole `.crewhaus/run` (the spec's record, and the period
 * ledger and intake state a declared `budget.period` keeps there) is on the floor when the
 * spec lives outside the working directory.
 */
export const runSpecDirScope = sharedScope("run-spec-dir");

/**
 * The path of the spec a run was started from, as the person gave it, for the whole of that
 * run, nested loops included: whoever enters {@link runSpecDirScope} enters it beside that.
 * A spec at the working directory has its `dist`, `build` and `node_modules` on the floor
 * whatever the file is called.
 */
export const runSpecFileScope = sharedScope("run-spec-file");

/**
 * `<real spec dir>/.crewhaus/run`, all of it, unless the spec's directory is the
 * working directory: the spec's record, and the period ledger and intake state a
 * declared `budget.period` keeps there (`crewhaus run` roots its ledger at the
 * spec's directory wherever it is started).
 */
function specRecordRoots(specDir: string | undefined, cwd: string): string[] {
  if (specDir === undefined || specDir === "") return [];
  const real = followed(resolve(cwd, specDir)) ?? resolve(cwd, specDir);
  const realCwd = followed(resolve(cwd)) ?? resolve(cwd);
  return real === realCwd ? [] : [join(real, ".crewhaus", "run"), join(real, REHEARSAL_COPIES)];
}
