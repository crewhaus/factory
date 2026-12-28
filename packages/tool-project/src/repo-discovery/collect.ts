/**
 * The bounded, no-exec collector. It reads a repository's front-door documents, agent
 * instructions, manifests and docs, its commit subjects, the issues a person picked and
 * uploaded documents, each within a cap, and answers what it read and what it left out,
 * with a reason.
 *
 * - **Nothing runs.** A managed clone is read through tool-work's clone reader (`ls-tree`,
 *   `cat-file blob`, `log`: no checkout, so no filter, textconv driver, fsmonitor or hook the
 *   repository names runs). A local folder is read in place, every file realpath-contained
 *   to it, its commit subjects through `@crewhaus/tool-git/run`'s read hardening and only
 *   from a git directory of its own. Nothing is installed, built or tested.
 * - **Every chunk is classified at `source` before it is stored**, then the chunks of one
 *   source side by side, as the one contiguous text they cut: a malicious one makes the whole source the redaction notice, left
 *   out as `instructions`; a suspicious one is kept and marked. No run exists here, so there
 *   is no lineage to tag; the read tools tag what they hand a model.
 * - **A folder is read where it was added**, by the real path recorded then: every listing,
 *   file and commit is read inside that path, and a folder that is not there is not read.
 * - **Bounded as a whole.** One cap counts every directory entry a folder's walk visits, a
 *   directory its own record says is far wider than that is not listed, and one signal ends a
 *   collection between any two directories, files, commits and issues: what was read by then
 *   is kept, and what was not reached is one line of the manifest, never a source. So is
 *   what could not be opened: a folder nobody could list is never answered as an empty one.
 * - **Secrets stay out.** A file named like a credential or a key is never read; a chunk
 *   holding a credential's shape, or a value this harness holds, leaves its source out.
 */
import { type Stats, lstatSync, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  type BoundaryResult,
  type TrustOrigin,
  buildRedactionNotice,
  classifyBoundary,
} from "@crewhaus/boundary-classifier";
import type { ProjectOmissionReason, ProjectSourceKind } from "@crewhaus/control-contract";
import { PdfEncryptedError } from "@crewhaus/tool-docs/readers";
import { readDocument } from "@crewhaus/tool-document-ingest";
import { alternateLeadingOut, linkLeadingOut, runGit } from "@crewhaus/tool-git/run";
import { isCredentialFileName, openForReadSync } from "@crewhaus/tool-safety/fs";
import type { CloneReader, CommitSubject, GitPort } from "@crewhaus/tool-work/workspace";
import { secretIn } from "@crewhaus/tool-work/workspace";
import { turn, withinSignal } from "./deadline";
import { folderAt, isGone } from "./identity";
import { PROJECT_PARSERS } from "./parsers";
import {
  DOCUMENT_CAPS,
  type DocumentCaps,
  OMISSION_WORDS,
  REPOSITORY_CAPS,
  type RepositoryCaps,
  inclusionOf,
  isSecretFileName,
  isTestFile,
  looksBinary,
  lowered,
} from "./rules";

export type Classify = (
  text: string,
  opts: { readonly origin: TrustOrigin },
) => Promise<BoundaryResult>;

/** What a collection is allowed: lower caps, a person's exclusions, the values held. */
export type CollectPolicy = {
  readonly caps?: Partial<RepositoryCaps>;
  readonly documentCaps?: Partial<DocumentCaps>;
  /** The binding the sources belong to. */
  readonly binding?: string;
  /** Whether a person excluded this source. */
  readonly excluded?: (kind: ProjectSourceKind, ref: string) => boolean | Promise<boolean>;
  /** The classifier every chunk meets; `classifyBoundary` by default. */
  readonly classify?: Classify;
  /** Credential values this harness holds: a chunk holding one is left out. */
  readonly values?: readonly string[];
  /** Ends the collection: what was not read by then is left out as `timed-out`. */
  readonly signal?: AbortSignal;
  /** Lists one directory, whole, for a test; `readdir` by default. */
  readonly readDir?: ReadDir;
  /** Runs git over a folder's own history, for a test; tool-git's `runGit` by default. */
  readonly git?: GitPort;
};

/** One directory's names, all of them. */
export type ReadDir = (path: string) => Promise<readonly string[]>;

/** One stored excerpt: where it sits in its source, its text, and the check's verdict. */
export type StoredChunk = {
  readonly span: readonly [number, number];
  readonly text: string;
  readonly verdict: "clean" | "suspicious" | "redacted";
};

/** One line of the manifest: a source read, or one left out with its reason. */
export type ManifestEntry = {
  readonly kind: ProjectSourceKind;
  readonly binding?: string;
  readonly ref: string;
  readonly rule?: string;
  readonly reason?: ProjectOmissionReason;
  readonly words?: string;
  /** How many entries one line stands for, when a cap left several out at once. */
  readonly count?: number;
};

/** A source with a body to store: kept, or left out as instructions with the notice as its body. */
export type Excerpt = {
  readonly kind: ProjectSourceKind;
  readonly binding?: string;
  readonly ref: string;
  readonly title: string;
  readonly happenedAt?: string;
  readonly state: "included" | "omitted";
  readonly reason?: "instructions";
  readonly chunks: readonly StoredChunk[];
  readonly suspicious: number;
  /** What the content digest is taken over: the text as read. Never stored. */
  readonly digestText: string;
};

/** The codebase map: counts and names, from the tree alone. */
export type ProjectMapData = {
  readonly directories: readonly { readonly path: string; readonly files: number }[];
  readonly languages: readonly { readonly ext: string; readonly files: number }[];
  readonly manifests: readonly string[];
  readonly tests: { readonly files: number; readonly directories: readonly string[] };
  readonly docs: readonly string[];
  readonly files: number;
  readonly truncated: boolean;
};

export type Collected = {
  readonly included: readonly ManifestEntry[];
  readonly omitted: readonly ManifestEntry[];
  readonly excerpts: readonly Excerpt[];
};

export type RepositoryCollected = Collected & { readonly map: ProjectMapData };

/** A repository to read: a managed clone at a commit, or a folder read in place. */
export type CollectTree =
  | { readonly kind: "clone"; readonly reader: CloneReader; readonly sha: string }
  | { readonly kind: "folder"; readonly root: string };

const defaultClassify: Classify = (text, opts) => classifyBoundary(text, opts);

/** Text cut into chunks of at most `max` characters, at line ends where a line fits. */
export function chunksOf(text: string, max: number): { span: [number, number]; text: string }[] {
  const out: { span: [number, number]; text: string }[] = [];
  if (text === "" || max <= 0) return out;
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + max);
    if (end < text.length) {
      const nl = text.lastIndexOf("\n", end - 1);
      if (nl >= start) end = nl + 1;
    }
    out.push({ span: [start, end], text: text.slice(start, end) });
    start = end;
  }
  return out;
}

/**
 * Whether any line of `text` holds a credential's shape or a value held: such text is not stored.
 *
 * First consumers: the collectors here, and the summary a harness writes.
 */
export function holdsSecret(text: string, values: readonly string[]): boolean {
  for (const line of text.split("\n")) if (secretIn(line, values) !== undefined) return true;
  return false;
}

/** The verdicts on one source's text: each chunk alone, then all of them side by side. */
async function screen(
  title: string,
  text: string,
  chunkChars: number,
  classify: Classify,
): Promise<{
  readonly title: string;
  readonly chunks: StoredChunk[];
  readonly redacted: boolean;
  readonly suspicious: number;
}> {
  const pieces = chunksOf(text, chunkChars);
  const verdicts: BoundaryResult[] = [];
  for (const piece of pieces) verdicts.push(await classify(piece.text, { origin: "source" }));
  const titleVerdict = await classify(title, { origin: "source" });
  const notice = (v: BoundaryResult) => v.redacted ?? buildRedactionNotice(v.verdict.hits);
  let redacted = titleVerdict.action === "redact" || verdicts.some((v) => v.action === "redact");
  let joinedNotice: string | undefined;
  if (!redacted && pieces.length > 1) {
    // The chunks are contiguous spans of `text`: side by side they are `text` itself, so a
    // chunk cut inside a word is read whole again.
    const joined = await classify(text, { origin: "source" });
    if (joined.action === "redact") {
      redacted = true;
      joinedNotice = notice(joined);
    }
  }
  if (redacted) {
    // One malicious chunk leaves the whole source out: every chunk is stored as the notice.
    const any =
      joinedNotice ??
      notice(verdicts.find((v) => v.action === "redact") ?? (titleVerdict as BoundaryResult));
    return {
      title: titleVerdict.action === "redact" ? notice(titleVerdict) : title,
      chunks: (pieces.length > 0 ? pieces : [{ span: [0, 0] as [number, number], text: "" }]).map(
        (p) => ({ span: p.span, text: any, verdict: "redacted" as const }),
      ),
      redacted: true,
      suspicious: 0,
    };
  }
  let suspicious = 0;
  const chunks = pieces.map((p, i) => {
    const warned = verdicts[i]?.action === "warn";
    if (warned) suspicious += 1;
    return {
      span: p.span,
      text: p.text,
      verdict: warned ? ("suspicious" as const) : ("clean" as const),
    };
  });
  return { title, chunks, redacted: false, suspicious };
}

/**
 * A source's manifest line and excerpt, from its text: every collector in this package goes
 * through it, so every text is checked for a secret and classified before it is kept.
 */
export async function sourceOf(
  base: {
    readonly kind: ProjectSourceKind;
    readonly binding?: string;
    readonly ref: string;
    readonly title: string;
    readonly happenedAt?: string;
    readonly rule?: string;
  },
  text: string,
  caps: { readonly chunkChars: number },
  policy: CollectPolicy,
): Promise<{ entry: ManifestEntry; excerpt?: Excerpt }> {
  const where = {
    kind: base.kind,
    ...(base.binding !== undefined ? { binding: base.binding } : {}),
    ref: base.ref,
  };
  if (holdsSecret(text, policy.values ?? []) || holdsSecret(base.title, policy.values ?? [])) {
    return { entry: omission(where, "secret-shaped") };
  }
  const screened = await screen(
    base.title,
    text,
    caps.chunkChars,
    policy.classify ?? defaultClassify,
  );
  const excerpt: Excerpt = {
    ...where,
    title: screened.title,
    ...(base.happenedAt !== undefined ? { happenedAt: base.happenedAt } : {}),
    state: screened.redacted ? "omitted" : "included",
    ...(screened.redacted ? { reason: "instructions" as const } : {}),
    chunks: screened.chunks,
    suspicious: screened.suspicious,
    digestText: text,
  };
  return {
    entry: screened.redacted
      ? omission(where, "instructions")
      : { ...where, ...(base.rule !== undefined ? { rule: base.rule } : {}) },
    excerpt,
  };
}

/**
 * One source's text through the same screen every collected source meets: left out when it
 * holds a credential's shape, else each chunk classified at `source` and then all of them
 * side by side, and stored as the redaction notice when any check finds instructions. The
 * entry point for text discovery did not read itself (a fetched page, say).
 */
export function collectText(
  base: {
    readonly kind: ProjectSourceKind;
    readonly binding?: string;
    readonly ref: string;
    readonly title: string;
  },
  text: string,
  policy: CollectPolicy = {},
): Promise<{ readonly entry: ManifestEntry; readonly excerpt?: Excerpt }> {
  return sourceOf(
    base,
    text,
    { chunkChars: lowered(REPOSITORY_CAPS, policy.caps).chunkChars },
    policy,
  );
}

export function omission(
  where: Pick<ManifestEntry, "kind" | "binding" | "ref">,
  reason: ProjectOmissionReason,
  count?: number,
): ManifestEntry {
  return {
    ...where,
    reason,
    words: OMISSION_WORDS[reason],
    ...(count !== undefined ? { count } : {}),
  };
}

/** One tree entry, as both trees list it. */
type Entry = {
  readonly path: string;
  readonly kind: "file" | "link" | "submodule" | "other";
  readonly size?: number;
};

const SKIPPED_DIRS: ReadonlySet<string> = new Set([".git"]);

/** Entries looked at side by side: each look is one wait on the disk. */
const LOOKS = 32;
/** A directory of at most this many entries, or bytes, is listed whatever is left of a cap. */
const ALWAYS_LISTED = Object.freeze({ entries: 1_000, bytes: 64 * 1024 });
/** How far past what is left of a cap a directory may be and still be listed. */
const FAR = Object.freeze({ entries: 4, bytesPerEntry: 512 });

/**
 * Whether a directory holds far more than the `left` entries a cap still allows, from what
 * its own record says: its size, which grows with its entries, and on macOS its link count,
 * which counts them. A directory is listed whole or not at all, so one that is far too wide
 * is not listed.
 */
function farPast(st: Stats, left: number): boolean {
  if (
    process.platform === "darwin" &&
    st.nlink - 2 > Math.max(ALWAYS_LISTED.entries, left * FAR.entries)
  ) {
    return true;
  }
  return st.size > Math.max(ALWAYS_LISTED.bytes, left * FAR.bytesPerEntry);
}

type Walked = {
  readonly entries: Entry[];
  readonly truncated: boolean;
  readonly timedOut: boolean;
  /** Something above an entry led elsewhere: this is not the folder it was asked for. */
  readonly elsewhere: boolean;
  /** The folder itself could not be listed, so nothing of it is known. */
  readonly unreadable: boolean;
  /** How many folders inside it could not be opened, or what is in them not looked at. */
  readonly closed: number;
};

/**
 * A folder's entries, in name order, never following a link. `root` is a real path, and what
 * is read is read there: a directory whose path has come to lead elsewhere ends the walk.
 *
 * `cap` bounds every directory entry the walk visits: files, directories and the names it
 * skips alike. A directory whose own record says it holds far more than is left of the cap
 * is not listed ({@link farPast}); a file system that does not say is listed to its end, off
 * the event loop, and the walk's signal still ends the wait for it. `enter` says which
 * directories are walked into. A directory that is there and does not open is counted, never
 * passed over; one that is gone by the time it is asked for is simply not part of the folder.
 */
async function walkFolder(
  root: string,
  cap: number,
  opts: {
    readonly readDir?: ReadDir;
    readonly signal?: AbortSignal;
    readonly enter: (path: string) => boolean;
  },
): Promise<Walked> {
  const list: ReadDir = opts.readDir ?? ((path) => readdir(path));
  const entries: Entry[] = [];
  let visited = 0;
  let truncated = false;
  let full = false;
  let timedOut = false;
  let elsewhere = false;
  let unreadable = false;
  let closed = 0;
  const ended = (): boolean => {
    if (opts.signal?.aborted === true) timedOut = true;
    return timedOut || elsewhere;
  };
  const look = async (path: string): Promise<Entry | "directory" | "refused" | undefined> => {
    try {
      const st = await lstat(join(root, path));
      if (st.isSymbolicLink()) return { path, kind: "link" };
      if (st.isDirectory()) return "directory";
      return st.isFile() ? { path, kind: "file", size: st.size } : { path, kind: "other" };
    } catch (err) {
      return isGone(err) ? undefined : "refused";
    }
  };
  const moved = (at: string): boolean => {
    try {
      return realpathSync(at) !== at;
    } catch {
      // Gone, not elsewhere: what is missing is simply not read.
      return false;
    }
  };
  const walk = async (rel: string): Promise<void> => {
    // A turn for the deadline's timer: a file lookup may be answered without one.
    await turn();
    if (full || ended()) return;
    const at = join(root, rel);
    let names: string[];
    const left = cap - visited;
    try {
      const st = await lstat(at);
      if (!st.isDirectory()) {
        // It was a directory when its parent was read; the root always is one.
        if (rel === "") elsewhere = true;
        return;
      }
      if (farPast(st, left)) {
        truncated = true;
        return;
      }
      names = [...(await list(at))].sort();
    } catch (err) {
      if (moved(at)) elsewhere = true;
      else if (rel === "") unreadable = true;
      else if (!isGone(err)) closed += 1;
      return;
    }
    if (ended()) return;
    if (names.length > left) {
      truncated = true;
      full = true;
      names.length = left;
    }
    visited += names.length;
    let refused = 0;
    for (let i = 0; i < names.length; i += LOOKS) {
      // One wide directory takes many rounds of lookups.
      await turn();
      if (ended()) return;
      const paths = names.slice(i, i + LOOKS).map((name) => (rel === "" ? name : `${rel}/${name}`));
      const looked = await Promise.all(paths.map(look));
      if (moved(at)) {
        elsewhere = true;
        return;
      }
      for (const [n, entry] of looked.entries()) {
        if (entry === undefined) continue;
        if (entry === "refused") {
          refused += 1;
          continue;
        }
        const path = paths[n] as string;
        if (entry !== "directory") entries.push(entry);
        else if (opts.enter(path)) await walk(path);
      }
    }
    // A directory can give its names and refuse every look at what they name.
    if (refused === 0) return;
    if (rel === "" && refused === names.length) unreadable = true;
    else closed += 1;
  };
  await walk("");
  return { entries, truncated, timedOut, elsewhere, unreadable, closed };
}

/** An extension the map counts as a language: a dot and up to 16 plain characters. */
const LANGUAGE_EXT = /^\.[a-z0-9_+-]{1,16}$/;
/** Where every other extension is counted. */
export const OTHER_EXT = "(other)";

function mapOf(entries: readonly Entry[], truncated: boolean): ProjectMapData {
  const dirs = new Map<string, number>();
  const exts = new Map<string, number>();
  const manifests: string[] = [];
  const docs: string[] = [];
  const testDirs = new Set<string>();
  let tests = 0;
  let files = 0;
  for (const e of entries) {
    if (e.kind !== "file") continue;
    files += 1;
    const parts = e.path.split("/");
    const top = parts.length > 1 ? (parts[0] as string) : ".";
    dirs.set(top, (dirs.get(top) ?? 0) + 1);
    const name = parts.at(-1) ?? "";
    const dot = name.lastIndexOf(".");
    if (dot > 0) {
      const ext = name.slice(dot).toLowerCase();
      // Only a short extension names a language; anything longer or stranger is counted
      // under one fixed label, so no file name reaches the map as a language.
      const key = LANGUAGE_EXT.test(ext) ? ext : OTHER_EXT;
      exts.set(key, (exts.get(key) ?? 0) + 1);
    }
    const rule = inclusionOf(e.path)?.rule;
    if (rule === "package manifest") manifests.push(e.path);
    if (rule === "documentation" || rule === "front-door document") docs.push(e.path);
    if (isTestFile(e.path)) {
      tests += 1;
      testDirs.add(parts.slice(0, -1).join("/") || ".");
    }
  }
  const byCount = (a: [string, number], b: [string, number]) =>
    b[1] - a[1] || (a[0] < b[0] ? -1 : 1);
  return {
    directories: [...dirs]
      .sort(byCount)
      .slice(0, 50)
      .map(([path, n]) => ({ path, files: n })),
    languages: [...exts]
      .sort(byCount)
      .slice(0, 30)
      .map(([ext, n]) => ({ ext, files: n })),
    manifests: manifests.sort().slice(0, 100),
    tests: { files: tests, directories: [...testDirs].sort().slice(0, 50) },
    docs: docs.sort().slice(0, 200),
    files,
    truncated,
  };
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** What git reads of a git directory by name, and so what is looked through for links. */
const GIT_LISTED: ReadonlySet<string> = new Set([
  "refs",
  "objects",
  "info",
  "logs",
  "worktrees",
  "modules",
]);
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REF_RE = /^ref: (refs\/[^\0\s]{1,1024})$/;
/** The most of a `packed-refs` file that is read. */
const PACKED_REFS_BYTES = 8 * 1024 * 1024;
/** How many refs may name one another before HEAD is given up on. */
const REF_DEPTH = 5;

/** Why a folder's commit subjects are not read. */
type NoHistory = { readonly why: "outside-root" | "cap-reached" | "timed-out" | "unreadable" };

/**
 * A folder's own git directory; `undefined` when it has none, or why its commit subjects are
 * not read. Only a `.git` that is a real directory of the folder counts, with no
 * `commondir`, no link leading out of the folder and no object store borrowed from outside
 * it: a `.git` file or link is left out. What the search for links goes through is counted
 * first, under the same cap as a folder's walk.
 */
async function folderGitDir(
  root: string,
  cap: number,
  policy: CollectPolicy,
): Promise<{ readonly gitDir: string } | NoHistory | undefined> {
  const gitDir = join(root, ".git");
  let st: Stats;
  try {
    st = await lstat(gitDir);
  } catch (err) {
    return isGone(err) ? undefined : { why: "unreadable" };
  }
  if (!st.isDirectory()) return { why: "outside-root" };
  try {
    lstatSync(join(gitDir, "commondir"));
    return { why: "outside-root" };
  } catch {
    // No commondir: the history is this directory's own.
  }
  try {
    if (realpathSync(gitDir) !== gitDir) return { why: "outside-root" };
  } catch (err) {
    return { why: isGone(err) ? "outside-root" : "unreadable" };
  }
  const counted = await walkFolder(gitDir, cap, {
    ...(policy.readDir !== undefined ? { readDir: policy.readDir } : {}),
    ...(policy.signal !== undefined ? { signal: policy.signal } : {}),
    enter: (path) =>
      GIT_LISTED.has(path) || path.startsWith("refs/") || path.startsWith("objects/"),
  });
  if (counted.elsewhere) return { why: "outside-root" };
  if (counted.timedOut) return { why: "timed-out" };
  if (counted.truncated) return { why: "cap-reached" };
  // A link in a part nobody could look through is not ruled out.
  if (counted.unreadable || counted.closed > 0) return { why: "unreadable" };
  if (
    linkLeadingOut(gitDir, root) !== undefined ||
    alternateLeadingOut(gitDir, root) !== undefined
  ) {
    return { why: "outside-root" };
  }
  return { gitDir };
}

/**
 * The commit a folder's HEAD names, read from the folder's own files and nowhere else;
 * `undefined` before its first commit, and `unreadable` when HEAD is kept some other way.
 */
function headOf(root: string, gitDir: string): { readonly sha: string } | NoHistory | undefined {
  const unreadable = { why: "unreadable" } as const;
  const own = (path: string, maxBytes: number): string | "absent" | NoHistory => {
    const read = openForReadSync(root, join(".git", path), { maxBytes, followLeafSymlink: false });
    if (!read.ok) return read.code === "not-found" ? "absent" : unreadable;
    return read.truncated || !inside(gitDir, read.real) ? unreadable : read.text;
  };
  let text = own("HEAD", 4096);
  for (let depth = 0; depth < REF_DEPTH; depth += 1) {
    if (typeof text !== "string" || text === "absent") return unreadable;
    const line = text.trim();
    if (SHA_RE.test(line)) return { sha: line };
    const ref = REF_RE.exec(line)?.[1];
    // A reftable repository keeps its refs elsewhere, and its HEAD says so with this name.
    if (ref === undefined || ref.split("/").includes("..") || ref === "refs/heads/.invalid") {
      return unreadable;
    }
    text = own(ref, 4096);
    if (text !== "absent") continue;
    const packed = own("packed-refs", PACKED_REFS_BYTES);
    if (packed === "absent") return undefined;
    if (typeof packed !== "string") return unreadable;
    const found = packed.split("\n").find((row) => row.slice(row.indexOf(" ") + 1) === ref);
    const sha = found?.slice(0, found.indexOf(" "));
    if (sha === undefined) return undefined;
    return SHA_RE.test(sha) ? { sha } : unreadable;
  }
  return unreadable;
}

/**
 * A folder's commit subjects, through tool-git's read hardening, from the folder's own git
 * directory named explicitly. git is asked for the commit the folder's HEAD was read to
 * name, so a repository that is not this one has no answer.
 */
async function folderCommits(
  root: string,
  caps: RepositoryCaps,
  policy: CollectPolicy,
): Promise<{ readonly commits: readonly CommitSubject[]; readonly why?: NoHistory["why"] }> {
  const { signal } = policy;
  const own = caps.commits <= 0 ? undefined : await folderGitDir(root, caps.treeEntries, policy);
  if (own === undefined) return { commits: [] };
  if ("why" in own) return { commits: [], why: own.why };
  const head = headOf(root, own.gitDir);
  if (head === undefined) return { commits: [] };
  if ("why" in head) return { commits: [], why: head.why };
  const done = await (policy.git ?? runGit)(
    [
      "log",
      "--no-notes",
      "--no-show-signature",
      "--no-decorate",
      "--format=%H%x00%ct%x00%s%x00",
      "-n",
      String(caps.commits),
      head.sha,
    ],
    {
      cwd: root,
      timeoutMs: 30_000,
      readOnly: true,
      ...(signal !== undefined ? { signal } : {}),
      env: {
        GIT_DIR: own.gitDir,
        GIT_WORK_TREE: root,
        GIT_CEILING_DIRECTORIES: join(root, ".."),
      },
    },
  );
  if (done.code !== 0) return { commits: [], why: "unreadable" };
  const parts = done.stdout.split("\0");
  const out: CommitSubject[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = (parts[i] ?? "").trim();
    const time = Number(parts[i + 1]);
    if (!SHA_RE.test(sha) || !Number.isSafeInteger(time)) continue;
    out.push({ sha, at: new Date(time * 1000).toISOString(), subject: parts[i + 2] ?? "" });
  }
  return { commits: out };
}

/**
 * Read one repository: the files the inclusion rules name (in their order, within the
 * caps), its commit subjects, and the map. Every other file is counted for the map only;
 * a link, a submodule and a file named like a secret are listed as left out. A folder is
 * named by its real path; `elsewhere` says that path leads somewhere else, and `unreadable`
 * that its files, or the clone's, could not be listed: then nothing of it is answered.
 */
export async function collectRepository(
  tree: CollectTree,
  policy: CollectPolicy = {},
): Promise<
  RepositoryCollected & {
    readonly timedOut: boolean;
    readonly elsewhere: boolean;
    readonly unreadable: boolean;
  }
> {
  const { signal } = policy;
  const caps = lowered(REPOSITORY_CAPS, policy.caps);
  const binding = policy.binding;
  const where = (ref: string, kind: ProjectSourceKind = "file") => ({
    kind,
    ...(binding !== undefined ? { binding } : {}),
    ref,
  });
  const included: ManifestEntry[] = [];
  const omitted: ManifestEntry[] = [];
  const excerpts: Excerpt[] = [];
  let entries: Entry[];
  let truncated: boolean;
  let closed = 0;
  let root: string | undefined;
  /** An answer with one line and nothing else: no half of a tree is a map of it. */
  const only = (ref: string, reason: ProjectOmissionReason) => ({
    included: [],
    omitted: [omission(where(ref), reason)],
    excerpts: [],
    map: mapOf([], false),
    timedOut: reason === "timed-out",
    elsewhere: reason === "outside-root",
    unreadable: reason === "unreadable",
  });
  if (tree.kind === "clone") {
    const { reader, sha } = tree;
    const listed = await withinSignal(
      signal,
      () => reader.listTree(sha, { cap: caps.treeEntries }),
      () => undefined,
    );
    if (listed?.ok !== true) {
      return only("(the repository)", listed === undefined ? "timed-out" : "unreadable");
    }
    entries = listed.entries
      .filter((e) => e.type !== "tree")
      .map((e) => ({
        path: e.path,
        kind:
          e.mode === "120000"
            ? "link"
            : e.mode === "160000" || e.type === "commit"
              ? "submodule"
              : "file",
        ...(e.size !== undefined ? { size: e.size } : {}),
      }));
    truncated = listed.truncated;
  } else {
    const folder = tree.root;
    root = folder;
    // The whole walk is raced too: one listing that never answers cannot hold it.
    const walked = await withinSignal(
      signal,
      async () => {
        await lstat(folder);
        if (realpathSync(folder) !== folder) return "elsewhere" as const;
        return walkFolder(folder, caps.treeEntries, {
          ...(policy.readDir !== undefined ? { readDir: policy.readDir } : {}),
          ...(signal !== undefined ? { signal } : {}),
          enter: (path) => !SKIPPED_DIRS.has(path.split("/").at(-1) ?? ""),
        });
      },
      () => undefined,
    ).catch(() => "unreadable" as const);
    if (walked === "unreadable") return only("(the folder)", "unreadable");
    if (walked === undefined || (walked !== "elsewhere" && walked.timedOut)) {
      return only("(the folder)", "timed-out");
    }
    if (walked === "elsewhere" || walked.elsewhere) return only("(the folder)", "outside-root");
    if (walked.unreadable) return only("(the folder)", "unreadable");
    entries = walked.entries;
    truncated = walked.truncated;
    closed = walked.closed;
  }
  if (truncated) omitted.push(omission(where("(the rest of the tree)"), "cap-reached"));
  if (closed > 0) omitted.push(omission(where("(some folders)"), "unreadable", closed));

  const candidates: { entry: Entry; rule: string; order: number }[] = [];
  for (const entry of entries) {
    const name = entry.path.split("/").at(-1) ?? "";
    if (entry.kind === "link") {
      omitted.push(omission(where(entry.path), "link"));
      continue;
    }
    if (entry.kind === "submodule") {
      omitted.push(omission(where(entry.path), "submodule"));
      continue;
    }
    if (entry.kind !== "file") continue;
    if (isSecretFileName(name, isCredentialFileName)) {
      omitted.push(omission(where(entry.path), "secret-shaped"));
      continue;
    }
    const inclusion = inclusionOf(entry.path);
    if (inclusion !== undefined) candidates.push({ entry, ...inclusion });
  }
  candidates.sort((a, b) => a.order - b.order || (a.entry.path < b.entry.path ? -1 : 1));

  let files = 0;
  let bytes = 0;
  let timedOut = false;
  for (const [i, { entry, rule }] of candidates.entries()) {
    const at = where(entry.path);
    if (root !== undefined) {
      // A turn for the deadline's timer: a file lookup may be answered without one. Then
      // a lookup, for a disk that no longer answers.
      await turn();
      const path = join(root, entry.path);
      await withinSignal(
        signal,
        () => lstat(path).catch(() => undefined),
        () => undefined,
      );
    }
    if (signal?.aborted === true) {
      timedOut = true;
      omitted.push(omission(where("(the rest of the files)"), "timed-out", candidates.length - i));
      break;
    }
    if ((await policy.excluded?.("file", entry.path)) === true) {
      omitted.push(omission(at, "excluded"));
      continue;
    }
    const size = entry.size ?? 0;
    if (size > caps.fileBytes) {
      omitted.push(omission(at, "too-large"));
      continue;
    }
    if (files >= caps.files || bytes + size > caps.totalBytes) {
      omitted.push(omission(at, "cap-reached"));
      continue;
    }
    let text: string;
    if (tree.kind === "clone") {
      const { reader, sha } = tree;
      const read = await withinSignal(
        signal,
        () => reader.readBlob(sha, entry.path, caps.fileBytes),
        () => undefined,
      );
      if (read === undefined) {
        timedOut = true;
        omitted.push(
          omission(where("(the rest of the files)"), "timed-out", candidates.length - i),
        );
        break;
      }
      if (!read.ok) {
        omitted.push(omission(at, read.code === "too_large" ? "too-large" : "unreadable"));
        continue;
      }
      text = read.text;
    } else {
      const read = openForReadSync(root as string, entry.path, {
        maxBytes: caps.fileBytes,
        followLeafSymlink: false,
      });
      if (!read.ok || !inside(root as string, read.real)) {
        // The folder itself led elsewhere, or only this file did.
        const place = folderAt(root as string);
        if (place === "other") return only("(the folder)", "outside-root");
        if (place === "closed") return only("(the folder)", "unreadable");
        const outside = read.ok || read.code === "escapes-root";
        omitted.push(omission(at, outside ? "outside-root" : "unreadable"));
        continue;
      }
      if (read.truncated) {
        omitted.push(omission(at, "too-large"));
        continue;
      }
      text = read.text;
    }
    files += 1;
    bytes += Buffer.byteLength(text);
    if (looksBinary(text)) {
      omitted.push(omission(at, "binary"));
      continue;
    }
    const made = await withinSignal(
      signal,
      () => sourceOf({ ...at, title: entry.path, rule }, text, caps, policy),
      () => undefined,
    );
    if (made === undefined) {
      timedOut = true;
      omitted.push(omission(where("(the rest of the files)"), "timed-out", candidates.length - i));
      break;
    }
    (made.entry.reason === undefined ? included : omitted).push(made.entry);
    if (made.excerpt !== undefined) excerpts.push(made.excerpt);
  }

  const readCommits = async (): ReturnType<typeof folderCommits> => {
    if (tree.kind === "folder") return folderCommits(tree.root, caps, policy);
    const read = await tree.reader.commitSubjects(tree.sha, caps.commits);
    return read.ok ? read : { commits: [], why: "unreadable" };
  };
  const history = timedOut ? undefined : await withinSignal(signal, readCommits, () => undefined);
  if (history === undefined || history.why === "timed-out") {
    timedOut = true;
    omitted.push(omission(where("(the history)", "commit"), "timed-out"));
  } else {
    if (history.why !== undefined) {
      omitted.push(omission(where("(the history)", "commit"), history.why));
    }
    const subjects = history.commits.slice(0, caps.commits);
    for (const [i, commit] of subjects.entries()) {
      await turn();
      const at = where(commit.sha, "commit");
      if ((await policy.excluded?.("commit", commit.sha)) === true) {
        omitted.push(omission(at, "excluded"));
        continue;
      }
      const made = await withinSignal(
        signal,
        () =>
          sourceOf(
            { ...at, title: commit.subject, happenedAt: commit.at, rule: "commit subject" },
            commit.subject,
            caps,
            policy,
          ),
        () => undefined,
      );
      if (made === undefined) {
        timedOut = true;
        omitted.push(
          omission(where("(the rest of the commits)", "commit"), "timed-out", subjects.length - i),
        );
        break;
      }
      (made.entry.reason === undefined ? included : omitted).push(made.entry);
      if (made.excerpt !== undefined) excerpts.push(made.excerpt);
    }
  }
  const map = mapOf(entries, truncated);
  return { included, omitted, excerpts, map, timedOut, elsewhere: false, unreadable: false };
}

/** One issue as a reader answers it. */
export type IssueRead = {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly htmlUrl?: string;
};

/**
 * Read the issues a person picked or adopted, in the order given, at most `caps.issues` of
 * them (an excluded issue takes no place), each cut to `caps.issueBytes`. `read` reaches the
 * code host; an issue it cannot read is left out.
 */
export async function collectIssues(
  binding: string,
  numbers: readonly number[],
  deps: CollectPolicy & {
    readonly read: (number: number) => Promise<IssueRead | { readonly problem: string }>;
  },
): Promise<Collected & { readonly timedOut: boolean }> {
  const { signal } = deps;
  const caps = lowered(REPOSITORY_CAPS, deps.caps);
  const included: ManifestEntry[] = [];
  const omitted: ManifestEntry[] = [];
  const excerpts: Excerpt[] = [];
  const unique = [...new Set(numbers)].filter((n) => Number.isSafeInteger(n) && n > 0);
  // Only an issue this collection asks the code host for takes a place under the cap: one a
  // person excluded takes none.
  let reads = 0;
  let timedOut = false;
  for (const [i, number] of unique.entries()) {
    const at = { kind: "issue" as const, binding, ref: `#${number}` };
    const late = (): void => {
      timedOut = true;
      const rest = { kind: "issue" as const, binding, ref: "(the rest of the issues)" };
      omitted.push(omission(rest, "timed-out", unique.length - i));
    };
    if ((await deps.excluded?.("issue", at.ref)) === true) {
      omitted.push(omission(at, "excluded"));
      continue;
    }
    if (reads >= caps.issues) {
      omitted.push(omission(at, "cap-reached"));
      continue;
    }
    reads += 1;
    const read = await withinSignal(
      signal,
      () => deps.read(number),
      () => undefined,
    );
    if (read === undefined) {
      late();
      break;
    }
    if ("problem" in read) {
      omitted.push(omission(at, "unreadable"));
      continue;
    }
    let text = `${read.title}\n\n${read.body}`;
    if (Buffer.byteLength(text) > caps.issueBytes) {
      text = Buffer.from(text).subarray(0, caps.issueBytes).toString("utf8").replace(/�+$/, "");
    }
    const made = await withinSignal(
      signal,
      () =>
        sourceOf(
          {
            ...at,
            title: read.title,
            ...((read.updatedAt ?? read.createdAt) !== undefined
              ? { happenedAt: (read.updatedAt ?? read.createdAt) as string }
              : {}),
            rule: "picked issue",
          },
          text,
          caps,
          deps,
        ),
      () => undefined,
    );
    if (made === undefined) {
      late();
      break;
    }
    (made.entry.reason === undefined ? included : omitted).push(made.entry);
    if (made.excerpt !== undefined) excerpts.push(made.excerpt);
  }
  return { included, omitted, excerpts, timedOut };
}

/**
 * Read uploaded documents under `root`, in the order given, within the upload caps: PDF,
 * DOCX and calendar text through tool-docs' readers (discovery's own table, never registered),
 * and the plain text formats. An encrypted, oversized or unsupported file is left out with
 * its reason, and a file past a cap is never opened.
 */
export async function collectDocuments(
  files: { readonly root: string; readonly paths: readonly string[] },
  policy: CollectPolicy & {
    readonly read?: typeof readDocument;
  } = {},
): Promise<Collected> {
  const caps = lowered(DOCUMENT_CAPS, policy.documentCaps);
  const chunkChars = lowered(REPOSITORY_CAPS, policy.caps).chunkChars;
  const read = policy.read ?? readDocument;
  const included: ManifestEntry[] = [];
  const omitted: ManifestEntry[] = [];
  const excerpts: Excerpt[] = [];
  let root: string;
  try {
    root = realpathSync(files.root);
  } catch {
    return {
      included,
      omitted: files.paths.map((ref) => omission({ kind: "document", ref }, "unreadable")),
      excerpts,
    };
  }
  let count = 0;
  let total = 0;
  for (const ref of files.paths) {
    const at = {
      kind: "document" as const,
      ...(policy.binding !== undefined ? { binding: policy.binding } : {}),
      ref,
    };
    if ((await policy.excluded?.("document", ref)) === true) {
      omitted.push(omission(at, "excluded"));
      continue;
    }
    const lexical = join(root, ref);
    if (isAbsolute(ref) || !inside(root, lexical)) {
      omitted.push(omission(at, "outside-root"));
      continue;
    }
    let size = 0;
    try {
      const st = lstatSync(lexical);
      if (st.isSymbolicLink()) {
        omitted.push(omission(at, "link"));
        continue;
      }
      size = st.size;
    } catch {
      omitted.push(omission(at, "unreadable"));
      continue;
    }
    if (size > caps.fileBytes) {
      omitted.push(omission(at, "too-large"));
      continue;
    }
    if (count >= caps.files || total + size > caps.totalBytes) {
      omitted.push(omission(at, "cap-reached"));
      continue;
    }
    count += 1;
    total += size;
    const doc = await read(root, ref, { maxBytes: caps.fileBytes, parsers: PROJECT_PARSERS });
    if (!doc.ok) {
      const reason: ProjectOmissionReason =
        doc.code === "unsupported"
          ? "unsupported"
          : doc.code === "too_large"
            ? "too-large"
            : doc.code === "outside_root"
              ? "outside-root"
              : doc.error instanceof PdfEncryptedError
                ? "encrypted"
                : "unreadable";
      omitted.push(omission(at, reason));
      continue;
    }
    if (looksBinary(doc.content)) {
      omitted.push(omission(at, "binary"));
      continue;
    }
    const made = await sourceOf(
      { ...at, title: ref, rule: "document" },
      doc.content,
      { chunkChars },
      policy,
    );
    (made.entry.reason === undefined ? included : omitted).push(made.entry);
    if (made.excerpt !== undefined) excerpts.push(made.excerpt);
  }
  return { included, omitted, excerpts };
}
