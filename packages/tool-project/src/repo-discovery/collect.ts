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
 * - **Bounded as a whole.** One cap counts every directory entry a folder's walk visits, and
 *   one signal ends a collection wherever it is: what was read by then is kept, and what was
 *   not reached is one line of the manifest, never a source.
 * - **Secrets stay out.** A file named like a credential or a key is never read; a chunk
 *   holding a credential's shape, or a value this harness holds, leaves its source out.
 */
import { lstatSync, opendirSync, realpathSync } from "node:fs";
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
import type { CloneReader, CommitSubject } from "@crewhaus/tool-work/workspace";
import { secretIn } from "@crewhaus/tool-work/workspace";
import { withinSignal } from "./deadline";
import { registerProjectReaders } from "./parsers";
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
  /** Opens a folder's directory, for a test; `opendirSync` by default. */
  readonly openDir?: OpenDir;
};

/** One directory, read an entry at a time. */
export type OpenDir = (path: string) => {
  readSync(): { readonly name: string } | null;
  closeSync(): void;
};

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

/** Whether any line of `text` holds a credential's shape or a value held. */
function holdsSecret(text: string, values: readonly string[]): boolean {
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

/**
 * A folder's entries, never following a link. `cap` bounds every directory entry the walk
 * visits: files, directories and the names it skips alike. A directory is read an entry at a
 * time and never past what is left of the cap, and what was read of it is visited in name
 * order.
 */
function walkFolder(
  root: string,
  cap: number,
  opts: { readonly open?: OpenDir; readonly signal?: AbortSignal } = {},
): { entries: Entry[]; truncated: boolean; timedOut: boolean } {
  const open: OpenDir = opts.open ?? ((path) => opendirSync(path));
  const entries: Entry[] = [];
  let visited = 0;
  let truncated = false;
  let timedOut = false;
  const namesOf = (path: string): string[] => {
    const names: string[] = [];
    let dir: ReturnType<OpenDir>;
    try {
      dir = open(path);
    } catch {
      return names;
    }
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (visited >= cap) {
          truncated = true;
          break;
        }
        visited += 1;
        names.push(entry.name);
      }
    } catch {
      // What was read of it before it failed is still visited.
    } finally {
      try {
        dir.closeSync();
      } catch {
        // Already closed.
      }
    }
    return names.sort();
  };
  const walk = (rel: string): void => {
    if (truncated || timedOut) return;
    if (opts.signal?.aborted === true) {
      timedOut = true;
      return;
    }
    for (const name of namesOf(join(root, rel))) {
      if (timedOut) return;
      const path = rel === "" ? name : `${rel}/${name}`;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(join(root, path));
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) entries.push({ path, kind: "link" });
      else if (st.isDirectory()) {
        if (!SKIPPED_DIRS.has(name)) walk(path);
      } else if (st.isFile()) entries.push({ path, kind: "file", size: st.size });
      else entries.push({ path, kind: "other" });
    }
  };
  walk("");
  return { entries, truncated, timedOut };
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

/**
 * A folder's own git directory, or why its commit subjects are not read. Only a `.git` that
 * is a real directory of the folder counts, with no `commondir`, no link leading out of the
 * folder and no object store borrowed from outside it: a `.git` file or link, which can name
 * any repository on the machine, is left out.
 */
function folderGitDir(root: string): { readonly gitDir?: string; readonly outside: boolean } {
  const gitDir = join(root, ".git");
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(gitDir);
  } catch {
    return { outside: false };
  }
  if (!st.isDirectory()) return { outside: true };
  try {
    lstatSync(join(gitDir, "commondir"));
    return { outside: true };
  } catch {
    // No commondir: the history is this directory's own.
  }
  let real: string;
  try {
    real = realpathSync(gitDir);
  } catch {
    return { outside: true };
  }
  if (!inside(root, real)) return { outside: true };
  if (linkLeadingOut(real, root) !== undefined || alternateLeadingOut(real, root) !== undefined) {
    return { outside: true };
  }
  return { gitDir: real, outside: false };
}

/**
 * A folder's commit subjects, through tool-git's read hardening, from the folder's own git
 * directory named explicitly; none when it is no repository, `outside` when its `.git` is
 * not the folder's own.
 */
async function folderCommits(
  root: string,
  n: number,
  signal?: AbortSignal,
): Promise<{ readonly commits: CommitSubject[]; readonly outside: boolean }> {
  const own = folderGitDir(root);
  if (own.outside) return { commits: [], outside: true };
  if (own.gitDir === undefined || n <= 0) return { commits: [], outside: false };
  const done = await runGit(
    [
      "log",
      "--no-notes",
      "--no-show-signature",
      "--no-decorate",
      "--format=%H%x00%ct%x00%s%x00",
      "-n",
      String(n),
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
  if (done.code !== 0) return { commits: [], outside: false };
  const parts = done.stdout.split("\0");
  const out: CommitSubject[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = (parts[i] ?? "").trim();
    const time = Number(parts[i + 1]);
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha) || !Number.isSafeInteger(time)) continue;
    out.push({ sha, at: new Date(time * 1000).toISOString(), subject: parts[i + 2] ?? "" });
  }
  return { commits: out, outside: false };
}

/**
 * Read one repository: the files the inclusion rules name (in their order, within the
 * caps), its commit subjects, and the map. Every other file is counted for the map only;
 * a link, a submodule and a file named like a secret are listed as left out.
 */
export async function collectRepository(
  tree: CollectTree,
  policy: CollectPolicy = {},
): Promise<RepositoryCollected & { readonly timedOut: boolean }> {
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
  let root: string | undefined;
  if (tree.kind === "clone") {
    const { reader, sha } = tree;
    const listed = await withinSignal(
      signal,
      () => reader.listTree(sha, { cap: caps.treeEntries }),
      () => undefined,
    );
    if (listed?.ok !== true) {
      const timedOut = listed === undefined;
      omitted.push(omission(where("(the repository)"), timedOut ? "timed-out" : "unreadable"));
      return { included, omitted, excerpts, map: mapOf([], false), timedOut };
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
    try {
      root = realpathSync(tree.root);
    } catch {
      omitted.push(omission(where("(the folder)"), "unreadable"));
      return { included, omitted, excerpts, map: mapOf([], false), timedOut: false };
    }
    const walked = walkFolder(root, caps.treeEntries, {
      ...(policy.openDir !== undefined ? { open: policy.openDir } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    entries = walked.entries;
    truncated = walked.truncated;
    if (walked.timedOut) {
      // Half a tree is no map of it: nothing of it is kept, and every source it holds stays.
      omitted.push(omission(where("(the folder)"), "timed-out"));
      return { included, omitted, excerpts, map: mapOf([], false), timedOut: true };
    }
  }
  if (truncated) omitted.push(omission(where("(the rest of the tree)"), "cap-reached"));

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
      if (!read.ok) {
        omitted.push(omission(at, read.code === "escapes-root" ? "outside-root" : "unreadable"));
        continue;
      }
      if (!inside(root as string, read.real)) {
        omitted.push(omission(at, "outside-root"));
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

  const readCommits = async (): Promise<Awaited<ReturnType<CloneReader["commitSubjects"]>>> => {
    if (tree.kind === "clone") return tree.reader.commitSubjects(tree.sha, caps.commits);
    const local = await folderCommits(root as string, caps.commits, signal);
    if (local.outside && signal?.aborted !== true) {
      omitted.push(omission(where("(the history)", "commit"), "outside-root"));
    }
    return { ok: true as const, commits: local.commits };
  };
  const commits = timedOut ? undefined : await withinSignal(signal, readCommits, () => undefined);
  if (commits === undefined) {
    timedOut = true;
    omitted.push(omission(where("(the history)", "commit"), "timed-out"));
  } else if (commits.ok) {
    const subjects = commits.commits.slice(0, caps.commits);
    for (const [i, commit] of subjects.entries()) {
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
  return { included, omitted, excerpts, map: mapOf(entries, truncated), timedOut };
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
 * DOCX and calendar text through tool-docs' readers (registered the first time this runs),
 * and the plain text formats. An encrypted, oversized or unsupported file is left out with
 * its reason, and a file past a cap is never opened.
 */
export async function collectDocuments(
  files: { readonly root: string; readonly paths: readonly string[] },
  policy: CollectPolicy & {
    readonly read?: typeof readDocument;
  } = {},
): Promise<Collected> {
  registerProjectReaders();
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
    const doc = await read(root, ref, { maxBytes: caps.fileBytes });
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
