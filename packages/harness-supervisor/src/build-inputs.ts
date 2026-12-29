/**
 * What a build is: the files a harness runs from, recorded at compile and checked before a
 * start. One collector serves both, so the record and every check compare like with like.
 *
 * A build's inputs are:
 *
 *   1. **The bundle.** Every regular file under the bundle directory, recursively, apart
 *      from `node_modules`, the lockfile `bun install` writes beside the manifest, and the
 *      files that hold a harness's secrets ({@link isSecretName}, and what its
 *      `manager.envFiles` names). No setting takes the entry, a file compile wrote (the
 *      record's `files`) or a file a program loads out of a build: one that names either of
 *      the first two makes the build unreadable, and says so. For a bundle
 *      at the harness root (`-o .`), only the files compile wrote and the root
 *      `package.json`.
 *   2. **The resolver configuration.** For each directory from the bundle directory up to
 *      the harness root: `tsconfig.json`, `jsconfig.json`, `package.json` and
 *      `bunfig.toml`, each present or absent, and every file a `tsconfig.json` or
 *      `jsconfig.json` names in `extends` inside the harness, followed in turn (depth 8,
 *      cycles stop). An `extends` naming a package or a place outside the harness is
 *      recorded by its text.
 *   3. **The boot inputs the spec names.** The local files a stdio MCP server's `command`
 *      or `args` name, recorded at compile as `bootInputs`.
 *
 * Nothing is followed through a link: every segment of every name is `lstat`ed, and the
 * first link on the way is recorded once, by its own text, under its own path; nothing below
 * it is read. A build runs from regular files only, so a check refuses a build whose files
 * hold any link ({@link linkEntriesOf}).
 */
import { createHash } from "node:crypto";
import { type Dirent, lstatSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { type BuildFile, bundleDigest } from "@crewhaus/ir/policy";
import { isCredentialName } from "@crewhaus/tool-safety/fs";
import { readRegularFile, regularFileError } from "@crewhaus/tool-safety/regular-file";
import { namedFromInside } from "./containment";
import { readManagerSettings } from "./manager-settings";

/** The fields of a deployment record's artifact the collector reads. */
export type BuildArtifact = {
  /** The entry, posix, relative to the harness (`dist/daemon.ts`, `agent.ts`). */
  readonly entry: string;
  /** The files compile wrote, posix, relative; for a bundle at the harness root, all it is. */
  readonly files?: readonly string[];
  /** The local files the spec's boot names, posix, relative. */
  readonly bootInputs?: readonly string[];
};

/** Names in the bundle that are not the build: what an install leaves beside it. */
const NOT_THE_BUILD: ReadonlySet<string> = new Set(["node_modules", ".DS_Store"]);
/** What Bun loads as a module, code or the data beside it: never left out of a build. */
const LOADED_RE =
  /\.(?:[cm]?[jt]sx?|json[c5]?|toml|ya?ml|txt|md|html?|css|sh|wasm|node|sqlite3?|db)$/i;

/**
 * Whether a file of this name holds a harness's secrets wherever it is: an environment file,
 * or `.npmrc`. None is part of a build, so none is recorded, kept, put back or removed with
 * one. A name a program loads is none, and neither is a folder.
 *
 * First consumers: what a build is, and what a rehearsal is not given.
 */
export const isSecretName = (name: string): boolean =>
  isCredentialName(name) && !LOADED_RE.test(name);
/** Lockfiles `bun install --cwd <bundle>` writes at the bundle's top. */
const INSTALL_LOCKFILES: ReadonlySet<string> = new Set(["bun.lock", "bun.lockb"]);

/** Resolver configuration read in each directory from the bundle up to the harness root. */
export const RESOLVER_FILES = ["tsconfig.json", "jsconfig.json", "package.json", "bunfig.toml"];

const EXTENDS_DEPTH = 8;

/** The largest file of a build that is recorded or checked. */
const BUILD_FILE_MAX_BYTES = 256 * 1024 * 1024;

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toPosix(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

/** Contained by `relative()`: `rel === ""` or not leaving and not absolute. */
function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

type Collected = Map<string, BuildFile>;

/** What names a build's files: relative to `root`, each read at the place `at` gives. */
type Reader = {
  readonly root: string;
  readonly at: (rel: string) => string;
  /** Whether a regular file of the bundle is no part of the build. */
  readonly leftOut: (rel: string) => boolean;
};

/** A path as this computer tells names apart: in any letter case where it usually does not. */
const folded = (path: string): string => (process.platform === "linux" ? path : path.toLowerCase());

/** A setting names a file of the build as an environment file. */
class BuildFileNamed extends Error {
  override readonly name = "BuildFileNamed";
}

/**
 * Which files of a bundle are an environment file or `.npmrc` by their name or by the
 * harness's settings, and none that compile wrote. Throws when the settings name a file that
 * is the build's own, or a folder that holds one.
 */
function secretNames(harnessDir: string, artifact: BuildArtifact): (rel: string) => boolean {
  const own = [artifact.entry, ...(artifact.files ?? [])].map((path) => posix.normalize(path));
  const named = new Map(
    readManagerSettings(harnessDir).envFiles.map((name) => [
      folded(toPosix(relative(harnessDir, resolve(harnessDir, name)))),
      name,
    ]),
  );
  // The harness itself, or what holds it, names no file.
  named.delete("");
  for (const path of own) {
    const parts = folded(path).split("/");
    const by = parts.map((_, i) => named.get(parts.slice(0, i + 1).join("/"))).find(Boolean);
    if (by !== undefined) {
      throw new BuildFileNamed(
        `manager.envFiles in .crewhaus/settings.json names ${by}, which holds this build's ${path}. Take it out of that list`,
      );
    }
  }
  const built = new Set(own);
  return (rel) => {
    const path = toPosix(rel);
    return !built.has(path) && (isCredentialName(posix.basename(path)) || named.has(folded(path)));
  };
}

/** Those of them that are no part of the build. */
function secretFiles(harnessDir: string, artifact: BuildArtifact): (rel: string) => boolean {
  const isSecret = secretNames(harnessDir, artifact);
  return (rel) => isSecret(rel) && !LOADED_RE.test(rel);
}

/**
 * Those of them a program loads: such a file is part of the build, so it counts whenever the
 * build is checked, and a build that holds one is not kept.
 *
 * First consumer: a kept build.
 */
export function loadedSecrets(
  harnessDir: string,
  artifact: BuildArtifact,
): (rel: string) => boolean {
  const isSecret = secretNames(harnessDir, artifact);
  return (rel) => isSecret(rel) && LOADED_RE.test(rel);
}

/** Where a build is read from. */
export type CollectOptions = {
  /**
   * The directory that holds the bundle's own files, when it is not the bundle directory: a
   * kept copy, or a build that is staged. Every path is recorded as if the files were in the
   * bundle directory, and everything else is read in the harness as always.
   */
  readonly bundleAt?: string;
};

/**
 * Reads each name in the harness, and the bundle's own files at `bundleAt`. For a bundle at
 * the harness root those are the files compile wrote and the directories on the way to them.
 */
function readerOf(harnessDir: string, artifact: BuildArtifact, bundleAt?: string): Reader {
  const leftOut = secretFiles(harnessDir, artifact);
  if (bundleAt === undefined) {
    return { root: harnessDir, at: (rel) => join(harnessDir, rel), leftOut };
  }
  const bundleRel = bundleDirOf(artifact.entry);
  if (bundleRel !== ".") {
    const at = (rel: string): string => {
      const below = relative(bundleRel, rel);
      return below === "" || !(below === ".." || below.startsWith(`..${sep}`))
        ? join(bundleAt, below)
        : join(harnessDir, rel);
    };
    return { root: harnessDir, at, leftOut };
  }
  const files = [...(artifact.files ?? [artifact.entry])];
  const own = new Set(
    files.flatMap((file) => file.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))),
  );
  return {
    root: harnessDir,
    at: (rel) => join(own.has(posix.normalize(toPosix(rel))) ? bundleAt : harnessDir, rel),
    leftOut,
  };
}

type Probe =
  | { readonly kind: "absent" }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "file"; readonly bytes: Buffer }
  | { readonly kind: "dir" }
  | { readonly kind: "other" };

/** One name, never followed. Throws only for an error other than "not there". */
function probe(abs: string): Probe {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw err;
  }
  if (stats.isSymbolicLink()) return { kind: "link", target: readlinkSync(abs) };
  if (stats.isDirectory()) return { kind: "dir" };
  if (!stats.isFile()) return { kind: "other" };
  const file = readRegularFile(abs, BUILD_FILE_MAX_BYTES, { followLinks: false });
  if (file.kind === "read") return { kind: "file", bytes: file.bytes };
  if (file.kind === "absent") return { kind: "absent" };
  // Swapped for something that is no file since it was looked at.
  if (file.why === "directory") return { kind: "dir" };
  if (file.why === "not-regular") return { kind: "other" };
  throw regularFileError(abs, file);
}

/** What one directory segment on the way to a name is, never followed and never read. */
function segmentKind(abs: string): Probe {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw err;
  }
  if (stats.isSymbolicLink()) return { kind: "link", target: readlinkSync(abs) };
  return stats.isDirectory() ? { kind: "dir" } : { kind: "other" };
}

/**
 * Record one name relative to the harness. Each directory on the way is `lstat`ed first: the
 * first that is a link is recorded once, as a link under its own path, and nothing below it
 * is read; one that is absent or not a directory leaves the name recorded absent. A
 * directory or special file at the name itself is recorded absent.
 */
function record(out: Collected, reader: Reader, rel: string): Probe {
  const path = toPosix(rel);
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  let at = "";
  for (const segment of segments.slice(0, -1)) {
    at = at === "" ? segment : `${at}/${segment}`;
    const parent = segmentKind(reader.at(at));
    if (parent.kind === "link") {
      out.set(at, { path: at, sha256: null, link: parent.target });
      return parent;
    }
    if (parent.kind !== "dir") {
      out.set(path, { path, sha256: null });
      return { kind: "absent" };
    }
  }
  const found = probe(reader.at(rel));
  switch (found.kind) {
    case "link":
      out.set(path, { path, sha256: null, link: found.target });
      break;
    case "file":
      out.set(path, { path, sha256: sha256Hex(found.bytes) });
      break;
    default:
      out.set(path, { path, sha256: null });
  }
  return found;
}

/** Every regular file under a bundle directory, never through a link. */
function walkBundle(out: Collected, reader: Reader, bundleRel: string): void {
  const top = record(out, reader, bundleRel);
  if (top.kind !== "dir") return;
  // The directory itself is not an input; its files are.
  out.delete(toPosix(bundleRel));
  const visit = (rel: string, atTop: boolean): void => {
    const entries: Dirent[] = readdirSync(reader.at(rel), { withFileTypes: true });
    for (const entry of entries) {
      const child = join(rel, entry.name);
      if (!isBundleName(entry.name, atTop)) continue;
      if (entry.isDirectory()) visit(child, false);
      else if (!(entry.isFile() && reader.leftOut(child))) record(out, reader, child);
    }
  };
  visit(bundleRel, true);
}

/** A tolerant JSONC read: comments and trailing commas allowed. `undefined` when it is not JSON. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return undefined;
  }
}

function extendsOf(text: string): readonly string[] {
  const parsed = parseJsonc(text);
  if (typeof parsed !== "object" || parsed === null) return [];
  const value = (parsed as Record<string, unknown>)["extends"];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

/**
 * Where an `extends` lands inside the harness, or `undefined` when it does not. Containment
 * is lexical: a name inside the harness is kept even when a directory on the way is a link,
 * so the collector records that link and a check refuses it.
 */
function extendsTarget(reader: Reader, fromRel: string, spec: string): string | undefined {
  const harnessDir = reader.root;
  if (!(spec.startsWith(".") || isAbsolute(spec))) return undefined;
  const base = resolve(harnessDir, dirname(fromRel));
  const candidates = [resolve(base, spec)];
  if (!spec.endsWith(".json")) candidates.push(resolve(base, `${spec}.json`));
  for (const abs of candidates) {
    if (!inside(harnessDir, abs)) return undefined;
    const rel = relative(harnessDir, abs);
    if (linkedSegment(reader, rel) || probe(reader.at(rel)).kind !== "absent") return rel;
  }
  return relative(harnessDir, candidates[0] as string);
}

/** Whether a directory on the way to `rel` (relative to the harness) is a link. */
function linkedSegment(reader: Reader, rel: string): boolean {
  const segments = toPosix(rel)
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  let at = "";
  for (const segment of segments.slice(0, -1)) {
    at = at === "" ? segment : `${at}/${segment}`;
    const kind = segmentKind(reader.at(at)).kind;
    if (kind === "link") return true;
    if (kind !== "dir") return false;
  }
  return false;
}

/** Follow a config file's `extends` chain from `rel`, recording each file it names. */
function followExtends(
  out: Collected,
  reader: Reader,
  rel: string,
  text: string,
  depth: number,
  seen: Set<string>,
): void {
  if (depth >= EXTENDS_DEPTH) return;
  for (const spec of extendsOf(text)) {
    const target = extendsTarget(reader, rel, spec);
    if (target === undefined) {
      const path = `extends:${spec}`;
      out.set(path, { path, sha256: sha256Hex(spec) });
      continue;
    }
    const key = toPosix(target);
    if (seen.has(key)) continue;
    seen.add(key);
    const found = record(out, reader, target);
    if (found.kind === "file") {
      followExtends(out, reader, target, found.bytes.toString("utf8"), depth + 1, seen);
    }
  }
}

/** The resolver configuration from the bundle directory up to the harness root. */
function collectResolverChain(out: Collected, reader: Reader, bundleRel: string): void {
  const dirs: string[] = [];
  let at = bundleRel === "" ? "." : bundleRel;
  for (;;) {
    dirs.push(at);
    if (at === "." || at === "") break;
    const up = dirname(at);
    at = up === "" ? "." : up;
  }
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const name of RESOLVER_FILES) {
      const rel = dir === "." ? name : join(dir, name);
      const found = record(out, reader, rel);
      if (found.kind === "file" && (name === "tsconfig.json" || name === "jsconfig.json")) {
        seen.add(toPosix(rel));
        followExtends(out, reader, rel, found.bytes.toString("utf8"), 0, seen);
      }
    }
  }
}

/** The bundle directory of an entry, posix, relative to the harness (`.` at the root). */
export function bundleDirOf(entry: string): string {
  const dir = posix.dirname(entry);
  return dir === "" ? "." : dir;
}

/**
 * The inputs of a build, sorted by path. Refuses (`unreadable`, naming a file by its place in
 * the harness) only when the harness cannot be read at all; a missing file is recorded absent.
 *
 * First consumers: compile's `prepared` record and `verifyActiveBuild`; `bundleAt` is read by
 * a kept build ({@link CollectOptions}).
 */
export function collectBuildFiles(
  harnessDir: string,
  artifact: BuildArtifact,
  options: CollectOptions = {},
): BuildFile[] | { readonly unreadable: string } {
  const out: Collected = new Map();
  try {
    const reader = readerOf(harnessDir, artifact, options.bundleAt);
    const bundleRel = bundleDirOf(artifact.entry);
    if (bundleRel === ".") {
      for (const file of artifact.files ?? [artifact.entry]) record(out, reader, file);
      record(out, reader, "package.json");
    } else {
      walkBundle(out, reader, bundleRel);
    }
    collectResolverChain(out, reader, bundleRel);
    for (const file of artifact.bootInputs ?? []) record(out, reader, file);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { unreadable: namedFromInside(harnessDir, why) };
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The paths of a build's files that are links, sorted. Compile writes none, so a build that
 * holds one is refused before it runs.
 *
 * First consumers: `verifyActiveBuild`, the deployment a start records and compile's record.
 */
export function linkEntriesOf(files: readonly BuildFile[]): string[] {
  return files
    .filter((file) => file.link !== undefined)
    .map((file) => file.path)
    .sort();
}

/** Whether a name directly in a bundle directory is the build's (`atTop`), or below it. */
export const isBundleName = (name: string, atTop: boolean): boolean =>
  !NOT_THE_BUILD.has(name) && !(atTop && INSTALL_LOCKFILES.has(name));

/** One name a bundle holds, looked at and never opened. */
export type BundleEntry = {
  /** Posix, relative to the harness, as {@link collectBuildFiles} records it. */
  readonly path: string;
  readonly kind: "file" | "link" | "other";
  readonly bytes: number;
};

/**
 * What a build's bundle holds, by `lstat` alone, so a size limit is met before anything is
 * read. A bundle directory that is a link is that one entry, and a missing one holds nothing.
 * Throws only what a directory that cannot be listed throws.
 *
 * First consumer: a kept build ({@link CollectOptions}).
 */
export function* bundleEntries(
  harnessDir: string,
  artifact: BuildArtifact,
  options: CollectOptions = {},
): Generator<BundleEntry> {
  const reader = readerOf(harnessDir, artifact, options.bundleAt);
  const look = (rel: string): BundleEntry | "dir" | undefined => {
    const stats = lstatSync(reader.at(rel), { throwIfNoEntry: false });
    if (stats === undefined) return undefined;
    if (stats.isDirectory()) return "dir";
    const kind = stats.isSymbolicLink() ? "link" : stats.isFile() ? "file" : "other";
    return { path: toPosix(rel), kind, bytes: kind === "file" ? stats.size : 0 };
  };
  const bundleRel = bundleDirOf(artifact.entry);
  if (bundleRel === ".") {
    for (const file of artifact.files ?? [artifact.entry]) {
      const found = look(file);
      if (found === "dir") yield { path: toPosix(file), kind: "other", bytes: 0 };
      else if (found !== undefined) yield found;
    }
    return;
  }
  const pending = [bundleRel];
  for (let rel = pending.pop(); rel !== undefined; rel = pending.pop()) {
    const found = look(rel);
    if (found !== "dir") {
      if (found !== undefined && !(found.kind === "file" && reader.leftOut(rel))) yield found;
      continue;
    }
    for (const name of readdirSync(reader.at(rel))) {
      const child = join(rel, name);
      if (isBundleName(name, rel === bundleRel)) pending.push(child);
    }
  }
}

/** `bundleDigest` over {@link collectBuildFiles}, or why it could not be taken. */
export function buildDigest(
  harnessDir: string,
  artifact: BuildArtifact,
): { readonly digest: string } | { readonly unreadable: string } {
  const files = collectBuildFiles(harnessDir, artifact);
  return Array.isArray(files) ? { digest: bundleDigest(files) } : files;
}

/** The stdio MCP servers a lowered IR names, in any shape that carries them. */
function stdioServers(ir: unknown): Array<{ command: string; args: readonly string[] }> {
  const servers =
    typeof ir === "object" && ir !== null
      ? (ir as { readonly mcp_servers?: unknown }).mcp_servers
      : undefined;
  if (typeof servers !== "object" || servers === null) return [];
  const out: Array<{ command: string; args: readonly string[] }> = [];
  for (const config of Object.values(servers as Record<string, unknown>)) {
    if (typeof config !== "object" || config === null) continue;
    const server = config as { transport?: unknown; command?: unknown; args?: unknown };
    if (server.transport !== "stdio" || typeof server.command !== "string") continue;
    const args = Array.isArray(server.args)
      ? server.args.filter((a): a is string => typeof a === "string")
      : [];
    out.push({ command: server.command, args });
  }
  return out;
}

/**
 * The boot inputs a lowered IR names: each stdio MCP server's `command` and `args` that
 * resolve, against the harness root, to a name inside the harness by its path and outside
 * `node_modules` that is a file or a link, or lies under a linked directory (recorded as that
 * link, which a check refuses). Posix, relative, sorted. Remote servers name nothing.
 *
 * First consumer: compile's `prepared` record.
 */
export function bootInputsOf(harnessDir: string, ir: unknown): string[] {
  const found = new Set<string>();
  const reader: Reader = {
    root: harnessDir,
    at: (rel) => join(harnessDir, rel),
    leftOut: () => false,
  };
  for (const server of stdioServers(ir)) {
    for (const word of [server.command, ...server.args]) {
      if (word === "" || word.startsWith("-")) continue;
      const abs = resolve(harnessDir, word);
      // Lexical containment: a name under a linked directory is kept, and recorded as that
      // link, so a check refuses it rather than passing over it.
      if (!inside(harnessDir, abs)) continue;
      const rel = relative(harnessDir, abs);
      if (rel === "" || rel.split(sep).includes("node_modules")) continue;
      const kind = (() => {
        try {
          return linkedSegment(reader, rel) ? "link" : probe(abs).kind;
        } catch {
          return "absent";
        }
      })();
      if (kind === "file" || kind === "link") found.add(toPosix(rel));
    }
  }
  return [...found].sort();
}
