/**
 * Kept builds: a copy of each build a harness made, filed under its digest, so the one a
 * person activated can be run again whatever a later compile left in the bundle directory.
 *
 * ```
 * .crewhaus/run/artifacts/<64 hex>/manifest.json   what the build is, and every file its digest covers
 *                         …/files/<path>           the bundle's own files, by their path in the harness
 *                         …/crewhaus.yaml          the spec that made it, when it is known to be that one
 *                       /install-owed.json         the build put back last, until its packages are there
 * ```
 *
 * - A build is kept whole or not at all: it is written beside its place, checked against its
 *   digest and moved there once. What an install puts in a bundle is never kept, and neither
 *   is a secret of the harness: a bundle whose Bun configuration holds a registry credential,
 *   or with an environment file a program can load, is not kept, and says so.
 * - {@link materializeBuild} puts a kept build back into the bundle directory. What is there
 *   is kept first, so nothing is lost, and nothing outside the bundle directory is written: a
 *   file there that the build ran with and that differs now refuses, by its name.
 * - Every step runs under one lock, through real directories only, and a stop anywhere is
 *   completed by the next run.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import {
  deployQuorumState,
  readDeployQuorums,
  readDeployments,
  readRehearsals,
} from "@crewhaus/control-records";
import { withFileLock } from "@crewhaus/infra-utils";
import {
  type BuildFile,
  bundleDigest,
  bundleManifestText,
  sameRevision,
  specRevision,
} from "@crewhaus/ir/policy";
import {
  chainUnchanged,
  ensureDirContained,
  recordChain,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import { readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { artifactOf, buildLinkMessage } from "./active-build";
import {
  type BuildArtifact,
  bundleDirOf,
  bundleEntries,
  collectBuildFiles,
  isBundleName,
  linkEntriesOf,
  loadedSecrets,
  parseJsonc,
} from "./build-inputs";
import { bunConfigSecrets } from "./bun-config";
import { namedFromInside } from "./containment";

/** Where a harness's kept builds are, relative to it. */
export const ARTIFACTS_DIR = join(".crewhaus", "run", "artifacts");

/** The most a build may hold and still be kept. */
export const KEPT_MAX_FILES = 5_000;
export const KEPT_MAX_BYTES = 256 * 1024 * 1024;

/** How many builds no record needs are kept beside the ones a record does. */
export const KEPT_OTHERS = 5;
/**
 * How many builds that wait to be activated are kept, newest first. One that was rehearsed,
 * that a rollback made, or that waits for an environment's approval stays beside them.
 */
export const KEPT_PREPARED = 20;

/** The shape of what a bundle directory held when another build was put there. */
const FOUND_IN_PLACE = "unknown";

const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
const SPEC_MAX_BYTES = 16 * 1024 * 1024;

/** A build in the making, and one on its way out: never a kept one's name. */
const PART_PREFIX = ".part-";

export type KeptFile = { readonly path: string; readonly sha256: string; readonly bytes: number };

/** What a kept build is: its artifact's fields, and every row its digest is taken over. */
export type KeptManifest = BuildArtifact & {
  readonly v: 1;
  readonly digest: string;
  readonly specHash?: string;
  readonly compiledWith?: string;
  readonly shape: string;
  readonly bootInputs: readonly string[];
  readonly keptAt: string;
  /** The bundle's own files, which the copy holds. */
  readonly kept: readonly KeptFile[];
  /** Every other row the digest covers, the absent ones and `extends:` rows included. */
  readonly outside: readonly BuildFile[];
  /**
   * The lockfile its packages were installed by, kept beside `files/`. It is no part of the
   * build, so the digest does not cover it; it has a hash of its own.
   */
  readonly lockfile?: Pick<KeptFile, "sha256" | "bytes">;
};

/** A build to keep: what its deployment record says of it. */
export type BuildToKeep = BuildArtifact & {
  readonly shape: string;
  readonly specHash?: string;
  readonly compiledWith?: string;
};

export type KeepOptions = {
  /** Where the bundle's files are, when they are not in the bundle directory. */
  readonly from?: string;
  /** The spec that made it. Kept only when it is the revision the build names. */
  readonly specText?: string;
  readonly now?: () => number;
};

export type RetainAnswer =
  | { readonly kept: true; readonly digest: string }
  | { readonly kept: false; readonly reason: string };

export type KeptRead =
  | { readonly state: "kept"; readonly manifest: KeptManifest; readonly dir: string }
  | { readonly state: "absent" }
  | { readonly state: "damaged"; readonly message: string };

export type MaterializeAnswer =
  /** The bundle directory holds exactly that build. */
  | { readonly state: "as-is" }
  | {
      readonly state: "restored";
      readonly bundleDir: string;
    }
  /** No copy of that build is kept here. */
  | { readonly state: "not-kept" }
  | { readonly state: "refused"; readonly message: string };

const DIGEST_RE = /^sha256:([0-9a-f]{64})$/;
const HEX_RE = /^[0-9a-f]{64}$/;

const DAMAGED = "The kept copy of this build can't be used";

const changedSince = (path: string): string =>
  `${path} changed since this build. Put it back, or build again.`;

/** A refusal of this module's own, in words a person reads. */
class KeptBuildError extends Error {
  override readonly name = "KeptBuildError";
}

/** A digest's folder, relative to the harness, or `undefined` when it is no digest. */
function placeOf(digest: string): string | undefined {
  const hex = DIGEST_RE.exec(digest)?.[1];
  return hex === undefined ? undefined : join(ARTIFACTS_DIR, hex);
}

/** The physical path of a folder of the harness, or `undefined` when a link is on the way or it is not there. */
function realDir(harnessDir: string, rel: string): string | undefined {
  try {
    const root = realpathSync(harnessDir);
    const dir = join(root, rel);
    return recordChain(root, dir) === undefined ? undefined : dir;
  } catch {
    return undefined;
  }
}

/** Whether something is at a place in the harness, a link included. */
function isThere(harnessDir: string, rel: string): boolean {
  return lstatSync(join(harnessDir, rel), { throwIfNoEntry: false }) !== undefined;
}

/** Where a kept build's files stand in for the bundle directory. */
function bundleIn(dir: string, entry: string): string {
  const bundleRel = bundleDirOf(entry);
  return bundleRel === "." ? join(dir, "files") : join(dir, "files", bundleRel);
}

/** Whether a posix path stays below where it starts: what a manifest may name. */
function isPlainPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path !== "" &&
    !path.startsWith("/") &&
    !/[\\\0]|^[A-Za-z]:/.test(path) &&
    posix.normalize(path) === path &&
    path !== ".." &&
    !path.startsWith("../")
  );
}

const pathsOrNone = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.every(isPlainPath));

/** The manifest a text holds, checked whole, or `undefined`. */
function manifestIn(text: string): KeptManifest | undefined {
  let body: Partial<KeptManifest> | null;
  try {
    body = JSON.parse(text) as Partial<KeptManifest> | null;
  } catch {
    return undefined;
  }
  if (body?.v !== 1 || typeof body.digest !== "string" || typeof body.shape !== "string") {
    return undefined;
  }
  if (!isPlainPath(body.entry) || !pathsOrNone(body.files) || typeof body.keptAt !== "string") {
    return undefined;
  }
  if (!Array.isArray(body.bootInputs) || !pathsOrNone(body.bootInputs)) return undefined;
  if (!Array.isArray(body.kept) || !Array.isArray(body.outside)) return undefined;
  const isOwn = ownRow(body as BuildArtifact);
  const kept = body.kept.every(
    (file) =>
      isPlainPath(file?.path) &&
      HEX_RE.test(String(file.sha256)) &&
      isOwn(file) &&
      Number.isInteger(file.bytes) &&
      file.bytes >= 0,
  );
  const outside = body.outside.every(
    (row) =>
      typeof row?.path === "string" && (row.sha256 === null || HEX_RE.test(String(row.sha256))),
  );
  const { lockfile } = body;
  const locked =
    lockfile === undefined ||
    (HEX_RE.test(String(lockfile?.sha256)) && Number.isInteger(lockfile?.bytes));
  return kept && outside && locked ? (body as KeptManifest) : undefined;
}

/** A build's bundle alone: where it is, and for one at the harness root which files it is. */
const bundleOf = ({ entry, files }: BuildArtifact): BuildArtifact => ({
  entry,
  ...(files !== undefined ? { files } : {}),
});

const rowOf = ({ path, sha256 }: BuildFile): BuildFile => ({ path, sha256 });

/** Every row a manifest's digest is taken over. */
const rowsOf = (manifest: KeptManifest): BuildFile[] => [
  ...manifest.kept.map(rowOf),
  ...manifest.outside.map(rowOf),
];

/** The name of the lockfile `bun install` writes, and of the kept one beside `files/`. */
const LOCKFILE = "bun.lock";
const LOCK_MAX_BYTES = 32 * 1024 * 1024;

type Lock = { readonly bytes: Uint8Array; readonly text: string; readonly sha256: string };

function lockAt(dir: string): Lock | undefined {
  const file = readRegularFile(join(dir, LOCKFILE), LOCK_MAX_BYTES, { followLinks: false });
  return file.kind === "read"
    ? { bytes: file.bytes, text: file.text, sha256: sha256Of(file.bytes) }
    : undefined;
}

/**
 * The lockfile in the bundle directory, when it is this build's: it names exactly what the
 * build's own `package.json` asks for. One an earlier build left there is another's, and a
 * bundle at the harness root has the harness's own.
 */
function lockOf(harnessDir: string, manifest: Pick<KeptManifest, "entry">, own: string) {
  const bundleRel = bundleDirOf(manifest.entry);
  if (bundleRel === ".") return undefined;
  const lock = lockAt(join(harnessDir, bundleRel));
  const asks = packageJson(join(own, "package.json"))?.["dependencies"];
  if (lock === undefined || typeof asks !== "object" || asks === null) return undefined;
  const root = (parseJsonc(lock.text) as { workspaces?: Record<string, unknown> } | undefined)
    ?.workspaces?.[""] as { readonly dependencies?: unknown } | undefined;
  const plain = (value: unknown) =>
    JSON.stringify(Object.entries((value ?? {}) as Record<string, unknown>).sort());
  return plain(root?.dependencies) === plain(asks) ? lock : undefined;
}

/** The manifest in a kept build's folder, or `undefined` when it cannot be read. */
function manifestAt(dir: string): KeptManifest | undefined {
  const file = readRegularFile(join(dir, "manifest.json"), MANIFEST_MAX_BYTES, {
    followLinks: false,
  });
  return file.kind === "read" ? manifestIn(file.text) : undefined;
}

/** Whether a build's own entry is among its files: one without it is no build to run. */
const holdsEntry = (build: BuildArtifact, files: readonly { readonly path: string }[]): boolean =>
  files.some(({ path }) => path === posix.normalize(build.entry));

/** Read the build kept at `dir` and check all of it against `digest`. */
function readKeptAt(dir: string, digest: string): KeptRead {
  const damaged = (why: string): KeptRead => ({ state: "damaged", message: `${DAMAGED}: ${why}.` });
  const manifest = manifestAt(dir);
  if (manifest === undefined) return damaged("its manifest can't be read");
  if (manifest.digest !== digest || bundleDigest(rowsOf(manifest)) !== digest) {
    return damaged("its manifest is another build's");
  }
  if (manifest.shape !== FOUND_IN_PLACE && !holdsEntry(manifest, manifest.kept)) {
    return damaged(`${manifest.entry}, which it starts from, is not in it`);
  }
  const held = collectBuildFiles(dir, manifest, { bundleAt: bundleIn(dir, manifest.entry) });
  if (!Array.isArray(held)) return damaged("its files can't be read");
  const now = new Map(held.filter(ownRow(manifest)).map((row) => [row.path, row.sha256]));
  for (const { path, sha256 } of manifest.kept) {
    if (now.get(path) !== sha256) return damaged(`${path} changed`);
    now.delete(path);
  }
  const { lockfile } = manifest;
  if (lockfile !== undefined && lockAt(dir)?.sha256 !== lockfile.sha256) {
    return damaged("its lockfile changed");
  }
  const [other] = now.keys();
  return other === undefined
    ? { state: "kept", manifest, dir }
    : damaged(`${other} is not one of its files`);
}

/**
 * The build kept under a digest, with every file read again and checked. Reads only.
 *
 * First consumers: {@link materializeBuild}, a rollback and a rehearsal.
 */
export function verifyKept(harnessDir: string, digest: string): KeptRead {
  const place = placeOf(digest);
  if (place === undefined || !isThere(harnessDir, place)) return { state: "absent" };
  const dir = realDir(harnessDir, place);
  if (dir === undefined) {
    return { state: "damaged", message: `${DAMAGED}: a folder on the way to it is a link.` };
  }
  return readKeptAt(dir, digest);
}

/** Whether a copy of that build is kept, by its folder alone. Reads only. */
export function isKept(harnessDir: string, digest: string): boolean {
  const place = placeOf(digest);
  return place !== undefined && isThere(harnessDir, place);
}

/**
 * The spec a kept build was made from: the very revision its deployment record names, or
 * `undefined` when the copy holds none or another. Reads only.
 *
 * First consumers: a rehearsal, and the checks of an activation.
 */
export function keptSpecText(
  harnessDir: string,
  build: { readonly digest: string; readonly specHash?: string },
): string | undefined {
  const place = placeOf(build.digest);
  const dir = place === undefined ? undefined : realDir(harnessDir, place);
  if (dir === undefined) return undefined;
  const spec = readRegularFile(join(dir, "crewhaus.yaml"), SPEC_MAX_BYTES, { followLinks: false });
  return spec.kind === "read" && sameRevision(specRevision(spec.text), build.specHash)
    ? spec.text
    : undefined;
}

// ---------------------------------------------------------------------------
// The lock
// ---------------------------------------------------------------------------

/** A command that died holding the lock is waited out, however soon the next one comes. */
const LOCK = { staleMs: 30_000, waitMs: 45_000 } as const;
const LOCK_TOUCH_MS = 5_000;

/** Under the lock: where the kept builds are, and what a long step calls so the lock stays its own. */
type Held = { readonly artifacts: string; readonly alive: () => void };

/** Run `work` as the only one that changes kept builds here, or say why it could not. */
async function whileHeld<T>(
  harnessDir: string,
  work: (held: Held) => T,
): Promise<{ readonly done: T } | { readonly why: string }> {
  try {
    const dir = ensureDirContained(harnessDir, ARTIFACTS_DIR, { mode: 0o700, symlinks: "refuse" });
    if (!dir.ok) return { why: dir.reason };
    const lock = join(dir.real, "lock");
    let touched = Date.now();
    const alive = (): void => {
      if (Date.now() - touched < LOCK_TOUCH_MS) return;
      touched = Date.now();
      utimesSync(lock, new Date(), new Date());
    };
    const done = await withFileLock(
      lock,
      async () => {
        for (const name of readdirSync(dir.real)) {
          // Left by a run that stopped: nothing else writes here while the lock is held.
          if (name.startsWith(PART_PREFIX)) discard(join(dir.real, name));
        }
        return work({ artifacts: dir.real, alive });
      },
      { ...LOCK, label: "kept builds", onWarn: () => {} },
    );
    return { done };
  } catch (err) {
    return { why: namedFromInside(harnessDir, err instanceof Error ? err.message : String(err)) };
  }
}

const discard = (path: string): void => rmSync(path, { recursive: true, force: true });

const partOf = (artifacts: string): string =>
  join(artifacts, `${PART_PREFIX}${randomBytes(6).toString("hex")}`);

// ---------------------------------------------------------------------------
// Keeping
// ---------------------------------------------------------------------------

/** Why a bundle is not one to keep, by its names and `lstat` alone; `undefined` when it is. */
function notToKeep(harnessDir: string, build: BuildArtifact, from?: string): string | undefined {
  let files = 0;
  let bytes = 0;
  const at = from !== undefined ? { bundleAt: from } : {};
  const mayHoldSecrets = loadedSecrets(harnessDir, build);
  for (const entry of bundleEntries(harnessDir, build, at)) {
    if (mayHoldSecrets(entry.path)) {
      return `${entry.path} is named as an environment file, and a program can load it, so it may hold secrets. Take it out of the bundle or name it otherwise.`;
    }
    if (entry.kind === "link") return buildLinkMessage(entry.path);
    if (entry.kind === "other") return `${entry.path} is not a file.`;
    files += 1;
    bytes += entry.bytes;
    if (files > KEPT_MAX_FILES) return `It holds more than ${KEPT_MAX_FILES} files.`;
    if (bytes > KEPT_MAX_BYTES) {
      return `It holds more than ${KEPT_MAX_BYTES / (1024 * 1024)} MB.`;
    }
  }
  return undefined;
}

/** Whether a row is a file of the bundle's own. */
function ownRow(build: BuildArtifact): (row: BuildFile) => boolean {
  const bundleRel = bundleDirOf(build.entry);
  const own = new Set(build.files ?? [build.entry]);
  return ({ path, sha256 }) =>
    sha256 !== null && (bundleRel === "." ? own.has(path) : path.startsWith(`${bundleRel}/`));
}

/** Write one file of a part-made copy, its folders real and its owner's alone. */
function writePart(part: string, rel: string, data: string | Uint8Array): void {
  const dir = ensureDirContained(part, dirname(rel), { mode: 0o700, symlinks: "refuse" });
  const wrote = dir.ok
    ? writeFileSafe(part, rel, data, { overwrite: false, mode: 0o600 })
    : undefined;
  if (wrote?.ok !== true) {
    throw new KeptBuildError((dir.ok ? wrote : dir)?.reason ?? "it can't be written");
  }
}

function keepHeld(
  harnessDir: string,
  build: BuildToKeep,
  options: KeepOptions,
  { artifacts, alive }: Held,
): RetainAnswer {
  const { from } = options;
  const why = notToKeep(harnessDir, build, from);
  if (why !== undefined) return { kept: false, reason: why };
  const rows = collectBuildFiles(harnessDir, build, from !== undefined ? { bundleAt: from } : {});
  if (!Array.isArray(rows)) return { kept: false, reason: rows.unreadable };
  const [link] = linkEntriesOf(rows);
  if (link !== undefined) return { kept: false, reason: buildLinkMessage(link) };
  const digest = bundleDigest(rows);
  const home = join(artifacts, digest.slice("sha256:".length));
  const isOwn = ownRow(build);
  if (build.shape !== FOUND_IN_PLACE && !holdsEntry(build, rows.filter(isOwn))) {
    return { kept: false, reason: `${build.entry}, which it starts from, is not there.` };
  }
  const place = lstatSync(home, { throwIfNoEntry: false });
  const there = place?.isDirectory() === true ? readKeptAt(home, digest) : undefined;
  if (there?.state === "kept") {
    // One kept before anyone could say which spec it came from, or for another spec that
    // makes the same files, holds the one that is known now.
    const spec = specToKeep(build, options);
    const known = { ...there.manifest, ...bundleOf(build), ...namesOf(build), shape: build.shape };
    if (spec !== undefined && keptSpecText(harnessDir, { ...build, digest }) === undefined) {
      putSpec(home, known, spec);
    } else if (there.manifest.shape === FOUND_IN_PLACE && build.shape !== FOUND_IN_PLACE) {
      writeFileSafe(home, "manifest.json", `${JSON.stringify(known, null, 2)}\n`, {
        overwrite: true,
        mode: 0o600,
      });
    }
    putLock(harnessDir, home, digest);
    prune(harnessDir, artifacts, digest);
    return { kept: true, digest };
  }
  const part = partOf(artifacts);
  try {
    const made = ensureDirContained(artifacts, posix.basename(part.split("\\").join("/")), {
      mode: 0o700,
      symlinks: "refuse",
    });
    if (!made.ok) return { kept: false, reason: made.reason };
    const source = (path: string): string => {
      const bundleRel = bundleDirOf(build.entry);
      if (from === undefined) return join(harnessDir, path);
      return join(from, bundleRel === "." ? path : posix.relative(bundleRel, path));
    };
    const kept: KeptFile[] = [];
    for (const { path, sha256 } of rows.filter(isOwn)) {
      alive();
      const file = readRegularFile(source(path), KEPT_MAX_BYTES, { followLinks: false });
      if (file.kind !== "read") return { kept: false, reason: `${path} can't be read.` };
      if (posix.basename(path) === "bunfig.toml" && bunConfigSecrets(file.text).length > 0) {
        const how = "Put it in .npmrc or in an environment variable";
        return { kept: false, reason: `${path} holds a registry credential. ${how}.` };
      }
      writePart(part, join("files", path), file.bytes);
      kept.push({ path, sha256: sha256 as string, bytes: file.bytes.length });
    }
    const manifest: KeptManifest = {
      v: 1,
      digest,
      ...namesOf(build),
      shape: build.shape,
      entry: build.entry,
      ...(build.files !== undefined ? { files: build.files } : {}),
      bootInputs: build.bootInputs ?? [],
      keptAt: new Date((options.now ?? Date.now)()).toISOString(),
      kept,
      outside: rows.filter((row) => !isOwn(row)).map(rowOf),
    };
    const lock = lockOf(harnessDir, build, bundleIn(part, build.entry));
    if (lock !== undefined) writePart(part, LOCKFILE, lock.bytes);
    const whole = lock === undefined ? manifest : { ...manifest, lockfile: hashOf(lock) };
    writePart(part, "manifest.json", `${JSON.stringify(whole, null, 2)}\n`);
    const spec = specToKeep(build, options);
    if (spec !== undefined) writePart(part, "crewhaus.yaml", spec);
    // Read back whole: a file that changed while it was copied makes no kept build.
    const checked = readKeptAt(part, digest);
    if (checked.state !== "kept") {
      return { kept: false, reason: "The build changed while it was being kept." };
    }
    // Whatever is there is no copy of it: it goes, and the next run removes what a stop leaves.
    const gone = partOf(artifacts);
    if (place !== undefined) renameSync(home, gone);
    renameSync(part, home);
    discard(gone);
  } catch (err) {
    if (err instanceof KeptBuildError) return { kept: false, reason: err.message };
    throw err;
  } finally {
    discard(part);
  }
  prune(harnessDir, artifacts, digest);
  return { kept: true, digest };
}

const namesOf = (
  build: BuildToKeep,
): { readonly specHash?: string; readonly compiledWith?: string } => ({
  ...(build.specHash !== undefined ? { specHash: build.specHash } : {}),
  ...(build.compiledWith !== undefined ? { compiledWith: build.compiledWith } : {}),
});

/** The spec text to keep: only the very revision the build names. */
const specToKeep = (build: BuildToKeep, { specText }: KeepOptions): string | undefined =>
  specText !== undefined && sameRevision(specRevision(specText), build.specHash)
    ? specText
    : undefined;

const hashOf = ({ sha256, bytes }: Lock) => ({ sha256, bytes: bytes.length });

/** Keep the lockfile of a build whose packages were installed since it was kept. */
function putLock(harnessDir: string, home: string, digest: string): void {
  const kept = readKeptAt(home, digest);
  if (kept.state !== "kept" || kept.manifest.lockfile !== undefined) return;
  const lock = lockOf(harnessDir, kept.manifest, bundleIn(home, kept.manifest.entry));
  if (lock === undefined) return;
  const options = { overwrite: true, mode: 0o600 } as const;
  if (!writeFileSafe(home, LOCKFILE, lock.bytes, options).ok) return;
  const manifest = { ...kept.manifest, lockfile: hashOf(lock) };
  writeFileSafe(home, "manifest.json", `${JSON.stringify(manifest, null, 2)}\n`, options);
}

/**
 * Keep, with the build of that digest, the lockfile an install wrote in the bundle directory
 * since. Nothing happens for a build that is not kept, has one, or has other packages.
 *
 * First consumers: an activation, and a start that installed the packages of a build it put
 * back.
 */
export async function keepLockfile(harnessDir: string, digest: string): Promise<void> {
  const place = placeOf(digest);
  if (place === undefined || !isThere(harnessDir, place)) return;
  await whileHeld(harnessDir, () => {
    const home = realDir(harnessDir, place);
    if (home !== undefined) putLock(harnessDir, home, digest);
  });
}

/** Put the spec, then the manifest that names it, beside a copy that had none. */
function putSpec(home: string, manifest: KeptManifest, spec: string): void {
  const options = { overwrite: true, mode: 0o600 } as const;
  if (!writeFileSafe(home, "crewhaus.yaml", spec, options).ok) return;
  writeFileSafe(home, "manifest.json", `${JSON.stringify(manifest, null, 2)}\n`, options);
}

/**
 * Keep a copy of a build under its digest. One that is kept already is checked and answered.
 * A build that holds a link, or more than {@link KEPT_MAX_FILES} files or
 * {@link KEPT_MAX_BYTES}, is not kept, with the reason, and nothing is written.
 *
 * First consumers: compile's `prepared` record, and the build a start records.
 */
export async function retainBuild(
  harnessDir: string,
  build: BuildToKeep,
  options: KeepOptions = {},
): Promise<RetainAnswer> {
  const answer = await whileHeld(harnessDir, (held) => keepHeld(harnessDir, build, options, held));
  return "done" in answer ? answer.done : { kept: false, reason: answer.why };
}

// ---------------------------------------------------------------------------
// Letting go
// ---------------------------------------------------------------------------

/**
 * The deployment that ran before the active one: the newest superseded one of another build.
 * `undefined` when there is none.
 *
 * First consumers: what is kept, and a rollback to the previous build.
 */
export function previousDeployment<T extends Readonly<Record<string, unknown>>>(
  records: readonly T[],
  active: Readonly<Record<string, unknown>> | undefined,
): T | undefined {
  const running = active === undefined ? undefined : artifactOf(active)?.digest;
  const at = (record: T) => String(record["activatedAt"] ?? "");
  return records
    .filter((r) => r["state"] === "superseded" && artifactOf(r) !== undefined)
    .filter((r) => artifactOf(r)?.digest !== running)
    .reduce<T | undefined>(
      (newest, r) => (newest === undefined || at(r) >= at(newest) ? r : newest),
      undefined,
    );
}

/**
 * The prepared deployments whose builds stay: the newest {@link KEPT_PREPARED}, and each that
 * something was already done for. An unread decision lets none of them go.
 */
function waitingBuilds<T extends Readonly<Record<string, unknown>>>(
  harnessDir: string,
  records: readonly T[],
  rehearsals: readonly { readonly state: string; readonly artifactDigest: string }[],
): readonly T[] {
  const prepared = records.filter((r) => r["state"] === "prepared");
  const quorums = readDeployQuorums(harnessDir);
  if (quorums.state === "unreadable") return prepared;
  const asked = quorums.state === "present" ? quorums.rows : [];
  const waits = asked
    .filter((row) => ["pending", "granted"].includes(deployQuorumState(row, Date.now())))
    .map((row) => row.subject.specHash);
  const rehearsed = new Set(
    rehearsals.filter((r) => r.state === "completed").map((r) => r.artifactDigest),
  );
  return prepared.filter((r, i) => {
    const artifact = artifactOf(r);
    return (
      i >= prepared.length - KEPT_PREPARED ||
      r["restores"] !== undefined ||
      (artifact !== undefined &&
        (rehearsed.has(artifact.digest) ||
          waits.some((specHash) => sameRevision(specHash, artifact.specHash))))
    );
  });
}

/** The digests a record needs kept, or `undefined` when the records cannot say. */
function neededDigests(harnessDir: string): ReadonlySet<string> | undefined {
  const read = readDeployments(harnessDir);
  const rehearsals = readRehearsals(harnessDir);
  if (read.state === "unreadable" || rehearsals.state === "unreadable") return undefined;
  const running =
    rehearsals.state === "present" ? rehearsals.rows.filter((r) => r.state === "running") : [];
  const rehearsing = running.map((r) => r.artifactDigest);
  if (read.state === "absent") return new Set(rehearsing);
  const needed = [
    ...read.records.filter((r) => r["state"] === "active"),
    ...waitingBuilds(
      harnessDir,
      read.records,
      rehearsals.state === "present" ? rehearsals.rows : [],
    ),
    previousDeployment(read.records, read.active),
  ];
  const digests = needed.flatMap((r) => {
    const digest = r === undefined ? undefined : artifactOf(r)?.digest;
    return digest === undefined ? [] : [digest];
  });
  return new Set([...rehearsing, ...digests]);
}

/** Let go of the oldest builds no record needs, never the one just kept. */
function prune(harnessDir: string, artifacts: string, justKept: string): void {
  const needed = neededDigests(harnessDir);
  if (needed === undefined) return;
  const others = readdirSync(artifacts)
    .filter((name) => HEX_RE.test(name))
    .filter((name) => !needed.has(`sha256:${name}`) && `sha256:${name}` !== justKept)
    .map((name) => ({ dir: join(artifacts, name), at: keptAt(join(artifacts, name)) }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  for (const { dir } of others.slice(KEPT_OTHERS)) discard(dir);
}

const keptAt = (dir: string): string => manifestAt(dir)?.keptAt ?? "";

// ---------------------------------------------------------------------------
// Putting back
// ---------------------------------------------------------------------------

type RestorePlan =
  | Extract<MaterializeAnswer, { readonly state: "as-is" | "not-kept" | "refused" }>
  | { readonly state: "ready"; readonly manifest: KeptManifest; readonly dir: string };

/** The first of a build's own rows that is not so now: a file by its name before a rule. */
function firstChanged(was: readonly BuildFile[], now: readonly BuildFile[]): string {
  const rows = new Map(now.map((row) => [row.path, row]));
  const old = new Map(was.map((row) => [row.path, row]));
  const differs = [...new Set([...old.keys(), ...rows.keys()])].filter((path) => {
    const [a, b] = [old.get(path), rows.get(path)];
    return a?.sha256 !== b?.sha256 || b?.link !== undefined;
  });
  const [first] = differs.sort((a, b) => {
    const rule = (path: string) => (path.startsWith("extends:") ? 1 : 0);
    return rule(a) - rule(b) || (a < b ? -1 : 1);
  });
  return first ?? "A file this build runs with";
}

/**
 * What putting a kept build back would find, changing nothing: `as-is` when it is there,
 * `ready` when it can be put back, else why not.
 */
function planRestore(harnessDir: string, digest: string): RestorePlan {
  const kept = verifyKept(harnessDir, digest);
  if (kept.state === "absent") return { state: "not-kept" };
  if (kept.state === "damaged") return { state: "refused", message: kept.message };
  const { manifest, dir } = kept;
  const back = collectBuildFiles(harnessDir, manifest, {
    bundleAt: bundleIn(dir, manifest.entry),
  });
  if (!Array.isArray(back)) return { state: "refused", message: back.unreadable };
  if (bundleDigest(back) !== digest) {
    return { state: "refused", message: changedSince(firstChanged(rowsOf(manifest), back)) };
  }
  const now = collectBuildFiles(harnessDir, manifest);
  if (Array.isArray(now) && linkEntriesOf(now).length === 0 && bundleDigest(now) === digest) {
    return { state: "as-is" };
  }
  const why = notToKeep(harnessDir, bundleOf(manifest));
  return why === undefined
    ? { state: "ready", manifest, dir }
    : { state: "refused", message: cannotKeepPresent(manifest.entry, why) };
}

function cannotKeepPresent(entry: string, why: string): string {
  const bundleRel = bundleDirOf(entry);
  const there = bundleRel === "." ? "The build at the harness root" : `What is in ${bundleRel}/`;
  return `${there} can't be kept, so nothing was replaced. ${why}`;
}

/**
 * Whether a build can be put back now, decided without writing: `ready` stands for
 * {@link materializeBuild} restoring it.
 *
 * First consumer: a restart's decision before it stops the running daemon.
 */
export function restorable(
  harnessDir: string,
  digest: string,
):
  | { readonly state: "as-is" | "not-kept" | "ready" }
  | { readonly state: "refused"; readonly message: string } {
  const plan = planRestore(harnessDir, digest);
  return plan.state === "refused" ? plan : { state: plan.state };
}

/** Keep what is in the bundle directory now, unless a kept build holds the same files. */
function keepPresent(harnessDir: string, manifest: KeptManifest, held: Held): string | undefined {
  const present: BuildToKeep = { ...bundleOf(manifest), bootInputs: [], shape: FOUND_IN_PLACE };
  const rows = collectBuildFiles(harnessDir, present);
  if (!Array.isArray(rows)) return rows.unreadable;
  const filesOf = (files: readonly BuildFile[]) =>
    bundleManifestText(files.filter(ownRow(present)));
  const own = filesOf(rows);
  if (own === "") return undefined;
  const same = readdirSync(held.artifacts).some((name) => {
    if (!HEX_RE.test(name)) return false;
    const dir = join(held.artifacts, name);
    const other = manifestAt(dir);
    return (
      other !== undefined &&
      filesOf(other.kept) === own &&
      readKeptAt(dir, `sha256:${name}`).state === "kept"
    );
  });
  if (same) return undefined;
  const answer = keepHeld(harnessDir, present, {}, held);
  return answer.kept ? undefined : answer.reason;
}

/** A test seam: runs before each change {@link materializeBuild} makes. */
let beforeChange: ((step: number) => void) | undefined;
export function _setBeforeChangeForTest(fn: ((step: number) => void) | undefined): void {
  beforeChange = fn;
}

function putBack(harnessDir: string, manifest: KeptManifest, dir: string, held: Held): void {
  const bundleRel = bundleDirOf(manifest.entry);
  const refusal = (why: string) => new KeptBuildError(namedFromInside(harnessDir, why));
  const bundle = ensureDirContained(harnessDir, bundleRel, { symlinks: "refuse" });
  if (!bundle.ok) throw refusal(bundle.reason);
  const root = bundle.real;
  const inBundle = (path: string): string =>
    bundleRel === "." ? path : posix.relative(bundleRel, path);
  let step = 0;
  const change = (): void => {
    beforeChange?.(step);
    step += 1;
    held.alive();
  };
  const wanted = new Map(manifest.kept.map((file) => [file.path, file]));
  // What the build does not hold goes first, so a name that differs only in its case, or a
  // folder where a file goes, is out of the way before the build's own file is written.
  for (const { path } of [...bundleEntries(harnessDir, bundleOf(manifest))]) {
    if (wanted.has(path)) continue;
    const at = join(root, inBundle(path));
    const chain = recordChain(root, dirname(at));
    if (chain === undefined) throw refusal(`a folder on the way to ${path} is a link`);
    change();
    if (!chainUnchanged(chain)) throw refusal(`the folder of ${path} was replaced`);
    unlinkSync(at);
  }
  if (bundleRel !== ".") dropEmptyFolders(root, true);
  for (const { path, sha256, bytes } of manifest.kept) {
    const here = readRegularFile(join(root, inBundle(path)), KEPT_MAX_BYTES, {
      followLinks: false,
    });
    if (here.kind === "read" && here.bytes.length === bytes && sameBytes(here.bytes, sha256)) {
      continue;
    }
    const copy = readRegularFile(join(dir, "files", path), KEPT_MAX_BYTES, { followLinks: false });
    if (copy.kind !== "read") throw refusal(`the kept copy of ${path} can't be read`);
    change();
    const folder = ensureDirContained(root, dirname(inBundle(path)), { symlinks: "refuse" });
    if (!folder.ok) throw refusal(folder.reason);
    const wrote = writeFileSafe(root, inBundle(path), copy.bytes, { overwrite: true });
    if (!wrote.ok) throw refusal(wrote.reason);
  }
  if (manifest.lockfile !== undefined && lockAt(root)?.sha256 !== manifest.lockfile.sha256) {
    change();
    const wrote = putLockIn(root, dir);
    if (wrote !== undefined) throw refusal(wrote);
  }
}

/** Whether the lockfile in the bundle directory is not the one the build was kept with. */
function holdsOtherLock(harnessDir: string, { entry, lockfile }: KeptManifest): boolean {
  if (lockfile === undefined) return false;
  const bundle = realDir(harnessDir, bundleDirOf(entry));
  return bundle === undefined || lockAt(bundle)?.sha256 !== lockfile.sha256;
}

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const sameBytes = (bytes: Uint8Array, sha256: string): boolean => sha256Of(bytes) === sha256;

/** Remove the folders of a bundle that hold nothing, never one an install made. */
function dropEmptyFolders(dir: string, atTop: boolean): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isBundleName(entry.name, atTop)) continue;
    const at = join(dir, entry.name);
    dropEmptyFolders(at, false);
    try {
      rmdirSync(at);
    } catch {
      // It holds something still.
    }
  }
}

/**
 * Put a kept build back: the bundle directory then holds exactly its files, beside what an
 * install left there. Nothing is written when it is there already, when no copy is kept, or
 * when it cannot be put back, and then the answer says why. What is in the bundle directory
 * is kept under its own digest first. One that a stop interrupted is completed by the next.
 *
 * First consumers: automatic starts, `manager.autoCompile`, activation and rollback.
 */
export async function materializeBuild(
  harnessDir: string,
  digest: string,
): Promise<MaterializeAnswer> {
  const refused = (message: string): MaterializeAnswer => ({ state: "refused", message });
  // Looked at before the lock: a start whose build is there waits for nobody.
  const first = planRestore(harnessDir, digest);
  if (first.state !== "ready") return first;
  const answer = await whileHeld(harnessDir, (held): MaterializeAnswer => {
    const plan = planRestore(harnessDir, digest);
    if (plan.state !== "ready") return plan;
    const { manifest, dir } = plan;
    const lost = keepPresent(harnessDir, manifest, held);
    if (lost !== undefined) return refused(cannotKeepPresent(manifest.entry, lost));
    try {
      // Before the first file moves: whatever stops from here on, its packages are still owed.
      // Beside another lockfile are the packages of another install, whatever the named ones are.
      const begun =
        installOwed(harnessDir, digest)?.begun === true || holdsOtherLock(harnessDir, manifest);
      const unsaid = noteInstall(harnessDir, held.artifacts, { digest, begun });
      if (unsaid !== undefined) return refused(unsaid);
      putBack(harnessDir, manifest, dir, held);
    } catch (err) {
      if (err instanceof KeptBuildError) return refused(err.message);
      throw err;
    }
    const now = collectBuildFiles(harnessDir, manifest);
    return Array.isArray(now) && bundleDigest(now) === digest
      ? {
          state: "restored",
          bundleDir: join(harnessDir, bundleDirOf(manifest.entry)),
        }
      : refused("The build's files changed while they were being put back. Try again.");
  });
  return "done" in answer ? answer.done : refused(answer.why);
}

// ---------------------------------------------------------------------------
// Its packages
// ---------------------------------------------------------------------------

/**
 * The build that was put back last and whose packages nobody has seen in place since. `begun`
 * stands from before an install starts until one succeeds, and from when a build is put back
 * where another lockfile was: what is in the bundle directory may then be part of an install,
 * or another build's.
 */
const OWED_FILE = "install-owed.json";

type InstallNote = { readonly digest: string; readonly begun: boolean };

function installNote(harnessDir: string): InstallNote | "unreadable" | undefined {
  if (!isThere(harnessDir, join(ARTIFACTS_DIR, OWED_FILE))) return undefined;
  const dir = realDir(harnessDir, ARTIFACTS_DIR);
  const file =
    dir === undefined
      ? undefined
      : readRegularFile(join(dir, OWED_FILE), PACKAGE_MAX_BYTES, { followLinks: false });
  try {
    const note = JSON.parse(file?.kind === "read" ? file.text : "") as Partial<InstallNote> | null;
    if (typeof note?.digest === "string" && typeof note.begun === "boolean") {
      return { digest: note.digest, begun: note.begun };
    }
  } catch {
    // Said below.
  }
  return "unreadable";
}

/** Write the note, under the lock; why not, when it cannot be. */
function noteInstall(harnessDir: string, artifacts: string, note: InstallNote): string | undefined {
  const text = `${JSON.stringify({ v: 1, ...note })}\n`;
  const said = writeFileSafe(artifacts, OWED_FILE, text, { overwrite: true, mode: 0o600 });
  return said.ok ? undefined : namedFromInside(harnessDir, said.reason);
}

/**
 * Whether the packages of a build in the bundle directory are still to be installed: it was
 * put back and nobody has seen them there, or what is there is another install's or part of
 * one (`begun`), for any build, and none has succeeded since. `undefined` when nothing is owed. A note that cannot be read counts as
 * an install that was begun. Reads only.
 *
 * First consumers: a start that finds the active build in place, and what an activation says
 * to run.
 */
export function installOwed(
  harnessDir: string,
  digest: string,
): { readonly begun: boolean } | undefined {
  const note = installNote(harnessDir);
  if (note === undefined) return undefined;
  if (note === "unreadable") return { begun: true };
  return note.begun || note.digest === digest ? { begun: note.begun } : undefined;
}

/**
 * Say that an install in the bundle directory begins, before it does, and put the lockfile a
 * kept build has there. `digest` is the build it is for: `""` for one that was just compiled.
 * Answers whether that lockfile decides what is installed, or why the install cannot begin.
 *
 * First consumer: every install a start runs.
 */
export async function beginInstall(
  harnessDir: string,
  digest: string,
): Promise<{ readonly frozen: boolean } | { readonly why: string }> {
  const answer = await whileHeld(harnessDir, ({ artifacts }) => {
    const why = noteInstall(harnessDir, artifacts, { digest, begun: true });
    if (why !== undefined) return { why };
    const kept = verifyKept(harnessDir, digest);
    if (kept.state !== "kept" || kept.manifest.lockfile === undefined) return { frozen: false };
    const bundle = ensureDirContained(harnessDir, bundleDirOf(kept.manifest.entry), {
      symlinks: "refuse",
    });
    if (!bundle.ok) return { why: namedFromInside(harnessDir, bundle.reason) };
    const wrote = putLockIn(bundle.real, kept.dir);
    return wrote === undefined ? { frozen: true } : { why: namedFromInside(harnessDir, wrote) };
  });
  return "done" in answer ? answer.done : answer;
}

/** Put a kept build's lockfile in a bundle directory that holds another; why not, if it fails. */
function putLockIn(bundleDir: string, keptDir: string): string | undefined {
  const lock = lockAt(keptDir);
  if (lock === undefined || lockAt(bundleDir)?.sha256 === lock.sha256) return undefined;
  const wrote = writeFileSafe(bundleDir, LOCKFILE, lock.bytes, { overwrite: true });
  return wrote.ok ? undefined : wrote.reason;
}

/**
 * The packages of the build an install was noted for are in place: nothing is owed any more.
 *
 * First consumer: a start, once they are.
 */
export async function installSettled(harnessDir: string, digest: string): Promise<void> {
  const isOurs = (note: ReturnType<typeof installNote>): boolean =>
    note === "unreadable" || note?.digest === digest;
  if (!isOurs(installNote(harnessDir))) return;
  await whileHeld(harnessDir, ({ artifacts }) => {
    // Another build may have been put back meanwhile.
    if (isOurs(installNote(harnessDir))) discard(join(artifacts, OWED_FILE));
  });
}

const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const PACKAGE_MAX_BYTES = 1024 * 1024;

function packageJson(path: string): Readonly<Record<string, unknown>> | undefined {
  const file = readRegularFile(path, PACKAGE_MAX_BYTES);
  if (file.kind !== "read") return undefined;
  try {
    const body = JSON.parse(file.text) as unknown;
    return typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The version of a package a file in `dir` would load, walking up `node_modules` as Bun does. */
function installedVersion(dir: string, name: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    const found = packageJson(join(at, "node_modules", name, "package.json"));
    if (found !== undefined) return String(found["version"]);
    if (dirname(at) === at) return undefined;
  }
}

/** The packages a bundle's `package.json` names, each with its version. */
function packagesOf(bundleDir: string): Readonly<Record<string, unknown>> {
  const pins = packageJson(join(bundleDir, "package.json"))?.["dependencies"];
  return typeof pins === "object" && pins !== null ? (pins as Record<string, unknown>) : {};
}

/**
 * Whether a build's packages are to be installed before it runs: they are not the ones its
 * bundle names, or an install was begun there, or another lockfile's was in its place, and
 * none has succeeded since. What is there may then lack a package below the named ones, or
 * hold another build's.
 *
 * First consumers: a start that finds or puts back the active build, and what an activation
 * says to run.
 */
export function needsInstall(harnessDir: string, digest: string, bundleDir: string): boolean {
  if (Object.keys(packagesOf(bundleDir)).length === 0) return false;
  return installOwed(harnessDir, digest)?.begun === true || runtimePackagesDiffer(bundleDir);
}

/**
 * The command that installs the packages of a build that is in place, in the harness's folder, or
 * `undefined` when they are there: by the lockfile it was kept with, when it has one.
 *
 * First consumers: what `crewhaus deploy activate` says to run, and Home's activation.
 */
export function installCommand(
  harnessDir: string,
  artifact: { readonly digest: string; readonly entry: string },
): string | undefined {
  const bundle = bundleDirOf(artifact.entry);
  if (!needsInstall(harnessDir, artifact.digest, join(harnessDir, bundle))) return undefined;
  const kept = verifyKept(harnessDir, artifact.digest);
  const isLocked = kept.state === "kept" && kept.manifest.lockfile !== undefined;
  return `bun install${isLocked ? " --frozen-lockfile" : ""} --cwd ${bundle}`;
}

/**
 * Whether what a bundle would load is not what its `package.json` names: a package that is
 * missing, or at another version than an exact pin. A bundle may use what is installed above
 * it. `false` for one that names no package.
 *
 * First consumer: {@link needsInstall}.
 */
export function runtimePackagesDiffer(bundleDir: string): boolean {
  return Object.entries(packagesOf(bundleDir)).some(([name, pin]) => {
    const version = installedVersion(bundleDir, name);
    if (version === undefined) return true;
    return typeof pin === "string" && EXACT_VERSION_RE.test(pin) && pin !== version;
  });
}
