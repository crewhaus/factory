/**
 * The scratch copy a rehearsal runs in: `.crewhaus/rehearsal-work/<rh>/`, its owner's alone,
 * removed when the rehearsal ends.
 *
 * It holds the build's own spec, the harness's files, its settings, what it remembers, the
 * managed clones of the repositories its spec names with what reading them needs, and, for a
 * harness that works on accepted items, one item made from the job. It never holds a git
 * repository of the harness's own, an environment file, a conversation, a person's records,
 * an installed package or a link, wherever in the harness they are kept.
 */
import {
  constants,
  type Dirent,
  type Stats,
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { holdsPeopleRecords } from "@crewhaus/control-records";
import {
  type BuildArtifact,
  bundleDirOf,
  envFilenamesFor,
  mergedSpawnEnv,
  readEnvFileText,
  readManagerSettings,
} from "@crewhaus/harness-supervisor";
import type { IrRepository } from "@crewhaus/ir";
import { createSpecFile } from "@crewhaus/spec-patch/commit";
import { leasePathOf } from "@crewhaus/tool-codehost/credentials";
import { STATE_ENV_VARS } from "@crewhaus/tool-proof";
import { ensureDirContained, isCredentialName } from "@crewhaus/tool-safety/fs";
import { readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { WORKSPACES_DIR } from "@crewhaus/tool-work/workspace";
import { type EnvText, foldersNamed } from "./rehearse-env";

/** Where every scratch copy is, relative to the harness. */
export const REHEARSAL_WORK_DIR = join(".crewhaus", "rehearsal-work");

/** The most a copy takes of a harness's own files; what is left out for it is counted. */
export const SCRATCH_MAX_FILES = 20_000;
export const SCRATCH_MAX_BYTES = 512 * 1024 * 1024;

/** What an agent remembers: facts, wiki and working state, by their folders. */
const MEMORY_DIRS = ["memories", "wiki", "state"] as const;

/** Never the harness's own, wherever they are. */
const LEFT_OUT: ReadonlySet<string> = new Set([".git", "node_modules", ".crewhaus", "bunfig.toml"]);

/** The most entries a look for environment files goes through, the nearest folders first. */
const LOOKED_AT_MAX = 10 * SCRATCH_MAX_FILES;

/** The most files that are read because a folder they lie in is named as an environment file. */
export const ENV_FOLDER_MAX_FILES = 500;

/**
 * Every file in a harness's folders that is an environment file by its name, or lies in a
 * folder that is. Of a Python environment (`pyvenv.cfg`) only the files beside that one: the
 * folders below it are packages. Throws when such folders hold more than can be read for
 * secrets.
 */
function credentialFilesIn(harnessDir: string): string[] {
  const found: string[] = [];
  let inFolders = 0;
  const pending: { readonly dir: string; readonly inside: boolean }[] = [
    { dir: harnessDir, inside: false },
  ];
  let looked = 0;
  for (const { dir, inside } of pending) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const isPython = inside && entries.some(({ name }) => name === "pyvenv.cfg");
    for (const entry of entries) {
      looked += 1;
      if (looked > LOOKED_AT_MAX) return found;
      const path = join(dir, entry.name);
      const isOne = inside || isCredentialName(entry.name);
      if (!entry.isDirectory()) {
        // A link to one is read as the harness reads it; one to a folder is not followed.
        if (!isOne) continue;
        found.push(path);
        if (inside) inFolders += 1;
        if (inFolders > ENV_FOLDER_MAX_FILES) {
          throw new Error(
            `${relative(harnessDir, dir)} lies in a folder named as an environment file, and such folders hold more than ${ENV_FOLDER_MAX_FILES} files, too many to look for secrets in. Name the folder otherwise, or move what is no setting out of it`,
          );
        }
      } else if (
        !isPython &&
        entry.name !== "node_modules" &&
        entry.name !== ".git" &&
        relative(harnessDir, path) !== REHEARSAL_WORK_DIR
      ) {
        pending.push({ dir: path, inside: isOne });
      }
    }
  }
  return found;
}

/** The environment files a harness is started with, there or not, and those its settings name. */
function loadedEnvFiles(harnessDir: string): string[] {
  const modes = ["development", "production", "test"] as const;
  const own = modes.flatMap(envFilenamesFor).map((name) => join(harnessDir, name));
  const named = readManagerSettings(harnessDir).envFiles.map((name) => resolve(harnessDir, name));
  return [...own, ...named];
}

/**
 * Every environment file of a harness, by its real path: those it is started with, there or
 * not, those its settings name, and every other in its folders.
 */
export const envFilesOf = (harnessDir: string): string[] => [
  ...new Set([...loadedEnvFiles(harnessDir), ...credentialFilesIn(harnessDir)]),
];

/** A file that shows people what to set. No program loads one, unless a setting names it. */
const TEMPLATE = /\.(?:example|sample|template)$/i;

/** The text of each of them that can be read. */
export function envTextsOf(harnessDir: string): readonly EnvText[] {
  const loaded = new Set(loadedEnvFiles(harnessDir));
  return envFilesOf(harnessDir).flatMap((path) => {
    const file = readEnvFileText(path);
    const spare = TEMPLATE.test(path) && !loaded.has(path);
    return file.kind === "read" ? [{ path, text: file.text, spare }] : [];
  });
}

/** The variable that says where retries are remembered, as `file:<folder>`. */
const RETRIES = "CREWHAUS_IDEMPOTENCY_STORE";
/** The variable that says where a message already answered is remembered, as `sqlite:<file>`. */
const SEEN = "CREWHAUS_DEDUP_STORE";
/** Home's own folders: a harness may hold them, and none of it is a rehearsal's. */
const HOMES = ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_REGISTRY_ROOT"] as const;

/** Every variable that says where a harness keeps something of its own. */
const KEEPS: readonly string[] = [...STATE_ENV_VARS, RETRIES, SEEN, ...HOMES];

/** The place a value of one of these variables names, or `undefined` for none. */
function placeNamed(name: string, value: string | undefined): string | undefined {
  const given = value?.trim() ?? "";
  if (name !== RETRIES && name !== SEEN) return given === "" ? undefined : given;
  return /^(?:file|sqlite):(.+)$/.exec(given)?.[1];
}

/** A value one of these variables may have. `spare`: one only a template for others gives. */
type Kept = { readonly name: string; readonly value: string; readonly spare: boolean };

/**
 * Every value a harness may give one of these variables: the environment's own, and what each
 * environment file says in a plain setting ({@link foldersNamed}). Throws for a file that may
 * set one in another way, or with a variable nobody here can tell.
 */
function valuesKept(
  harnessDir: string,
  shape: string,
  env: Readonly<Record<string, string | undefined>>,
): readonly Kept[] {
  const merged = mergedSpawnEnv(env, harnessDir, shape).env;
  const own = KEEPS.flatMap((name): Kept[] => {
    const value = merged[name];
    return value === undefined ? [] : [{ name, value, spare: false }];
  });
  const found = foldersNamed(envTextsOf(harnessDir), KEEPS, { ...env, PWD: harnessDir });
  const inFiles = found.flatMap((one): Kept[] => {
    const { name, path, spare } = one;
    if ("value" in one) return [{ name, value: one.value, spare }];
    if (spare) return [];
    const file = relative(harnessDir, path);
    throw new Error(
      "open" in one
        ? `${name} in ${file} says where this harness keeps its records with ${one.open}, which can't be told here, so a copy could not leave them out. Write the folder out`
        : `${file} may set ${name} in line ${one.line} in a way that can't be told for certain, so a copy could not leave this harness's records out. Write it as ${name}=<folder> on a line of its own, in quotes if the folder has a space in it`,
    );
  });
  return [...own, ...inFiles];
}

/** Whether `inner` is `outer`, or lies in it. */
function within(inner: string, outer: string): boolean {
  const rel = relative(outer, inner);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Where a harness keeps its records beside `.crewhaus/`: its conversations, its tenants',
 * its datasets and the like, as its environment and each of its environment files say.
 * Throws when they are kept in the harness's own folder or above it, or where cannot be told:
 * no copy of the harness could leave them out.
 */
export function recordFoldersOf(
  harnessDir: string,
  shape: string,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const found = new Set<string>();
  for (const { name, value, spare } of valuesKept(harnessDir, shape, env)) {
    const named = placeNamed(name, value);
    if (named === undefined) continue;
    const at = resolve(harnessDir, named);
    if (!within(harnessDir, at)) found.add(at);
    else if (!spare && !(HOMES as readonly string[]).includes(name)) {
      throw new Error(
        `${name} keeps this harness's records in the harness's own folder, so a copy could not leave them out. Give them a folder of their own`,
      );
    }
  }
  return [...found].sort();
}

/**
 * The same variables for the job: each one that is set names a place in the copy, so nothing
 * that reads one is sent to the harness's own records.
 */
export function recordVariablesIn(
  scratch: string,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const at = (name: string) => join(scratch, ".crewhaus", name);
  const places: Readonly<Record<string, string>> = {
    CREWHAUS_SESSION_DIR: at("sessions"),
    CREWHAUS_DATASETS_DIR: at("datasets"),
    CREWHAUS_WATCHME_ROOT: at("watchme"),
    CREWHAUS_SHARED_DIR: at("shared"),
    CREWHAUS_TENANTS_ROOT: at("tenants"),
  };
  const own = STATE_ENV_VARS.filter((name) => env[name] !== undefined).map((name) => [
    name,
    places[name] ?? at(join("records", name.toLowerCase())),
  ]);
  const stores = [
    [RETRIES, `file:${at("idempotency")}`],
    [SEEN, `sqlite:${at(join("run", "seen.db"))}`],
  ].filter(([name]) => placeNamed(name as string, env[name as string]) !== undefined);
  return Object.fromEntries([...own, ...stores]);
}

type Budget = { files: number; bytes: number; leftOut: number };

const look = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

/** Copy one regular file as its owner's alone; a program stays one. */
function copyFile(from: string, to: string, stats: Stats, budget: Budget): void {
  if (budget.files + 1 > SCRATCH_MAX_FILES || budget.bytes + stats.size > SCRATCH_MAX_BYTES) {
    budget.leftOut += 1;
    return;
  }
  const file = readRegularFile(from, SCRATCH_MAX_BYTES, { followLinks: false });
  if (file.kind !== "read") {
    budget.leftOut += 1;
    return;
  }
  writeFileSync(to, file.bytes, { flag: "wx", mode: 0o600 | (stats.mode & 0o100) });
  budget.files += 1;
  budget.bytes += file.bytes.length;
}

/** Copy a folder's files into one of the copy's, no link followed. `skip` is asked of each name. */
function copyFolder(
  from: string,
  to: string,
  budget: Budget,
  skip: (path: string, name: string) => boolean = () => false,
): number {
  let copied = 0;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(from).sort()) {
    const path = join(from, name);
    if (skip(path, name)) continue;
    const stats = look(path);
    if (stats?.isDirectory() === true) copied += copyFolder(path, join(to, name), budget, skip);
    else if (stats?.isFile() === true) {
      const before = budget.files;
      copyFile(path, join(to, name), stats, budget);
      copied += budget.files - before;
    }
  }
  return copied;
}

/** Whether every step from the harness to a folder in it is a real folder. */
function realFolder(harnessDir: string, rel: string): boolean {
  let at = harnessDir;
  for (const part of rel.split(/[\\/]/).filter((p) => p !== "" && p !== ".")) {
    at = join(at, part);
    if (look(at)?.isDirectory() !== true) return false;
  }
  return true;
}

/**
 * Copy a managed clone whole, without the worktrees it keeps track of: they are the live
 * harness's. One that holds a link, or is past what a copy may take, is not copied, and the
 * rehearsal makes its own.
 */
function copyClone(from: string, to: string): boolean {
  const files: { readonly rel: string; readonly mode: number }[] = [];
  let bytes = 0;
  const walk = (rel: string): boolean =>
    readdirSync(join(from, rel)).every((name) => {
      const path = join(rel, name);
      if (path === "worktrees") return true;
      const stats = look(join(from, path));
      if (stats?.isDirectory() === true) return walk(path);
      if (stats?.isFile() !== true) return false;
      files.push({ rel: path, mode: stats.mode });
      bytes += stats.size;
      return files.length <= SCRATCH_MAX_FILES && bytes <= SCRATCH_MAX_BYTES;
    });
  if (!walk("")) return false;
  try {
    for (const { rel, mode } of files) {
      const at = join(to, rel);
      mkdirSync(dirname(at), { recursive: true, mode: 0o700 });
      copyFileSync(join(from, rel), at, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      chmodSync(at, 0o600 | (mode & 0o100));
    }
    // Folders git expects, which hold no file yet.
    for (const name of ["objects", "refs"]) mkdirSync(join(to, name), { recursive: true });
    return true;
  } catch {
    rmSync(to, { recursive: true, force: true });
    return false;
  }
}

/**
 * Whether a path is one of these places, however it is written: by its name, and by the file
 * or folder it is on this disk, so a link to it or other letter case names it too.
 */
function recordTest(records: readonly string[]): (path: string) => boolean {
  const names = new Set(records);
  const idOf = (stats: Stats | undefined) =>
    stats === undefined ? undefined : `${stats.dev}:${stats.ino}`;
  const ids = new Set(records.map((path) => idOf(statSync(path, { throwIfNoEntry: false }))));
  ids.delete(undefined);
  return (path) => names.has(path) || (ids.size > 0 && ids.has(idOf(look(path))));
}

export type ScratchInput = {
  /** The harness, by its real path. */
  readonly harnessDir: string;
  readonly rh: string;
  readonly artifact: BuildArtifact;
  readonly specText: string;
  readonly repositories: readonly Pick<IrRepository, "name">[];
  /** Whether the build remembers anything: without that, nothing is copied for it. */
  readonly remembers: boolean;
  /** Where the harness keeps its records beside `.crewhaus/` ({@link recordFoldersOf}). */
  readonly records: readonly string[];
};

export type Scratch = {
  readonly dir: string;
  /** Files of the harness that did not fit. */
  readonly leftOut: number;
  /** Whether it has what the harness remembers. */
  readonly memory: boolean;
};

/**
 * Make the copy. It is not there before, and a stop part way leaves it for
 * {@link removeScratch}.
 *
 * A harness that holds people's records is rehearsed without its memory.
 */
export function makeScratch(input: ScratchInput): Scratch {
  const { harnessDir, rh, artifact, specText } = input;
  const made = ensureDirContained(harnessDir, REHEARSAL_WORK_DIR, {
    mode: 0o700,
    symlinks: "refuse",
  });
  if (!made.ok) throw new Error(made.reason);
  const dir = join(made.real, rh);
  mkdirSync(dir, { mode: 0o700 });
  const budget: Budget = { files: 0, bytes: 0, leftOut: 0 };

  const bundleRel = bundleDirOf(artifact.entry);
  const bundles = new Set(
    ["dist", ...(bundleRel !== "." ? [bundleRel] : [])].map((rel) => join(harnessDir, rel)),
  );
  const own = new Set(bundleRel === "." ? (artifact.files ?? [artifact.entry]) : []);
  const envFiles = new Set(envFilesOf(harnessDir));
  const isRecord = recordTest(input.records);
  copyFolder(harnessDir, dir, budget, (path, name) => {
    if (LEFT_OUT.has(name) || isCredentialName(name)) return true;
    if (bundles.has(path) || envFiles.has(path) || isRecord(path)) return true;
    const rel = relative(harnessDir, path).split("\\").join("/");
    return own.has(rel) || rel === "crewhaus.yaml" || rel === "crewhaus.yml";
  });
  const specPath = join(dir, "crewhaus.yaml");
  const spec = createSpecFile(specPath, specText);
  if (!spec.ok) throw new Error(spec.reason);
  chmodSync(specPath, 0o600);

  /** One file of the harness's records, at the same place in the copy. */
  const keep = (rel: string): void => {
    if (!realFolder(harnessDir, dirname(rel))) return;
    const file = readRegularFile(join(harnessDir, rel), SCRATCH_MAX_BYTES, { followLinks: false });
    if (file.kind !== "read") return;
    mkdirSync(join(dir, dirname(rel)), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, rel), file.bytes, { flag: "wx", mode: 0o600 });
  };
  keep(join(".crewhaus", "settings.json"));

  let remembered = 0;
  if (input.remembers && !holdsPeopleRecords(harnessDir)) {
    for (const name of MEMORY_DIRS) {
      const rel = join(".crewhaus", name);
      if (!realFolder(harnessDir, rel)) continue;
      // A conversation's own state is that conversation's, never the harness's memory.
      const isConversation = (path: string) => basename(path) === "sessions" || isRecord(path);
      remembered += copyFolder(join(harnessDir, rel), join(dir, rel), budget, isConversation);
    }
  }

  if (input.repositories.length > 0) {
    keep(join(".crewhaus", "run", "control", "connections.json"));
    for (const { name } of input.repositories) {
      keep(leasePathOf(name));
      const repo = join(WORKSPACES_DIR, name, "repo");
      if (realFolder(harnessDir, repo)) copyClone(join(harnessDir, repo), join(dir, repo));
    }
  }
  return { dir, leftOut: budget.leftOut, memory: remembered > 0 };
}

/** Remove a copy, whatever is in it. The harness is never reached through a link in it. */
export function removeScratch(harnessDir: string, rh: string): void {
  const at = join(harnessDir, REHEARSAL_WORK_DIR);
  if (!realFolder(harnessDir, REHEARSAL_WORK_DIR)) return;
  rmSync(join(at, rh), { recursive: true, force: true });
}
