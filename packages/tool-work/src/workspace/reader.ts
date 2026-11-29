/**
 * Reading a managed clone without checking it out, and the credential a connection names.
 *
 * - {@link cloneReader} lists a commit's tree and reads blobs and commit subjects from the
 *   bare clone, through the one git runner ({@link git}): the repository named by
 *   `--git-dir`, hooks off, no transport, nothing inherited. Nothing is checked out, so no
 *   filter, textconv driver, fsmonitor or hook the repository names ever runs; `cat-file
 *   blob` prints the object as stored.
 * - {@link connectionCredential} is the default credential provider for a binding: the
 *   variable a connection's `credentialRef` names when the harness's binding file names one
 *   for that binding, else the variable the build's bindings name, read from the harness's
 *   own environment. Only the variable's NAME is ever stored.
 */
import { join } from "node:path";
import { readConnectionBindings } from "@crewhaus/control-records";
import { type CredentialProvider, tokenEnvProvider } from "@crewhaus/tool-codehost/credentials";
import { runGit } from "@crewhaus/tool-git/run";
import { bindingDirOf } from "./bindings";
import { type GitPort, SHA_RE, git } from "./git";

/** One entry of a commit's tree. `size` is a blob's, as git lists it. */
export type TreeEntry = {
  readonly path: string;
  /** git's mode: `100644`, `100755`, `120000` (a link), `160000` (a submodule), `040000`. */
  readonly mode: string;
  readonly type: "blob" | "tree" | "commit";
  readonly sha: string;
  readonly size?: number;
};

export type TreeListing =
  | { readonly ok: true; readonly entries: readonly TreeEntry[]; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: string };

export type BlobRead =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly code: "too_large" | "missing" | "unreadable";
      readonly reason: string;
      /** The blob's listed size, when the refusal is about it. */
      readonly size?: number;
    };

export type CommitSubject = { readonly sha: string; readonly at: string; readonly subject: string };

export type CommitList =
  | { readonly ok: true; readonly commits: readonly CommitSubject[] }
  | { readonly ok: false; readonly reason: string };

export type CloneReader = {
  /** Every entry of the commit's tree, recursively, at most `cap`; the cut is reported. */
  listTree(sha: string, opts?: { readonly cap?: number }): Promise<TreeListing>;
  /** One blob's text, refused from its listed size, before it is read, when past `maxBytes`. */
  readBlob(sha: string, path: string, maxBytes: number): Promise<BlobRead>;
  /** The newest `n` commit subjects reachable from `sha`, with their commit times. */
  commitSubjects(sha: string, n: number): Promise<CommitList>;
};

/** The most entries a tree listing reads by default. */
export const TREE_CAP = 20_000;
/** The longest a tree listing may print, in characters. */
const TREE_MAX_CHARS = 16_000_000;
const PATH_MAX = 4096;

function bad(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

/** A path as a tree lists it: relative, no `..`, no NUL. */
function plainPath(path: string): boolean {
  return (
    path !== "" &&
    path.length <= PATH_MAX &&
    !path.includes("\0") &&
    !path.startsWith("/") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** Parse `ls-tree -r -l -z --full-tree`: `<mode> SP <type> SP <sha> SP+ <size|-> TAB <path> NUL`. */
export function parseTree(stdout: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, sha, size] = record.slice(0, tab).split(/ +/);
    const path = record.slice(tab + 1);
    if (
      mode === undefined ||
      sha === undefined ||
      !SHA_RE.test(sha) ||
      (type !== "blob" && type !== "tree" && type !== "commit") ||
      !plainPath(path)
    ) {
      continue;
    }
    const n = size !== undefined && /^\d+$/.test(size) ? Number(size) : undefined;
    out.push({ path, mode, type, sha, ...(n !== undefined ? { size: n } : {}) });
  }
  return out;
}

/**
 * A reader over the managed clone of `binding`, at `.crewhaus/workspaces/<binding>/repo`. It
 * makes no network call, writes nothing and runs nothing the repository supplies.
 */
export function cloneReader(
  harnessDir: string,
  binding: string,
  opts: {
    readonly git?: GitPort;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): CloneReader {
  const repoDir = join(harnessDir, bindingDirOf(binding), "repo");
  const ctx = { run: opts.git ?? runGit, ...(opts.env !== undefined ? { env: opts.env } : {}) };
  const commitOk = (sha: string): boolean => SHA_RE.test(sha);
  return {
    async listTree(sha, { cap = TREE_CAP } = {}) {
      if (!commitOk(sha)) return bad("a tree is read at a full commit SHA");
      const done = await git(ctx, {
        repoDir,
        args: ["ls-tree", "-r", "-l", "-z", "--full-tree", sha],
        maxOutputChars: TREE_MAX_CHARS,
      });
      if (done.code !== 0) return bad(`the tree of ${sha.slice(0, 12)} could not be listed`);
      const entries = parseTree(done.stdout);
      const truncated = done.truncated || entries.length > cap;
      return { ok: true, entries: entries.slice(0, cap), truncated };
    },

    async readBlob(sha, path, maxBytes) {
      if (!commitOk(sha) || !plainPath(path)) {
        return { ok: false, code: "unreadable", reason: "a blob is read by commit and path" };
      }
      const listed = await git(ctx, {
        repoDir,
        args: ["ls-tree", "-l", "-z", "--full-tree", sha, "--", path],
      });
      const entry =
        listed.code === 0 ? parseTree(listed.stdout).find((e) => e.path === path) : undefined;
      if (entry === undefined || entry.type !== "blob") {
        return { ok: false, code: "missing", reason: `${path} is not a file at that commit` };
      }
      if (entry.size === undefined || entry.size > maxBytes) {
        return {
          ok: false,
          code: "too_large",
          reason: `${path} is larger than ${maxBytes} bytes`,
          ...(entry.size !== undefined ? { size: entry.size } : {}),
        };
      }
      const done = await git(ctx, {
        repoDir,
        args: ["cat-file", "blob", entry.sha],
        maxOutputChars: maxBytes + 1,
      });
      if (done.code !== 0 || done.truncated) {
        return { ok: false, code: "unreadable", reason: `${path} could not be read` };
      }
      return { ok: true, text: done.stdout };
    },

    async commitSubjects(sha, n) {
      if (!commitOk(sha)) return bad("commits are read from a full commit SHA");
      const count = Math.max(1, Math.min(Math.trunc(n), 1000));
      const done = await git(ctx, {
        repoDir,
        args: [
          "log",
          "--no-notes",
          "--no-show-signature",
          "--no-decorate",
          "--format=%H%x00%ct%x00%s%x00",
          "-n",
          String(count),
          sha,
        ],
      });
      if (done.code !== 0) return bad(`the history of ${sha.slice(0, 12)} could not be read`);
      const parts = done.stdout.split("\0");
      const commits: CommitSubject[] = [];
      for (let i = 0; i + 2 < parts.length; i += 3) {
        const id = (parts[i] ?? "").trim();
        const time = Number(parts[i + 1]);
        if (!SHA_RE.test(id) || !Number.isSafeInteger(time)) continue;
        commits.push({
          sha: id,
          at: new Date(time * 1000).toISOString(),
          subject: parts[i + 2] ?? "",
        });
      }
      return { ok: true, commits };
    },
  };
}

/**
 * The credential a binding is reached with, when nobody passes a provider: the variable the
 * harness's binding file names for it (`credentialRef`, kind `env`), else `tokenEnv`, the
 * variable the build's bindings name. Each is read from `env`, the harness's own
 * environment. `credentialEnv` is the variable used, so the git context drops it from every
 * child's environment too.
 */
export function connectionCredential(
  harnessDir: string,
  binding: string,
  opts: {
    readonly tokenEnv: string | undefined;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): { readonly provider: CredentialProvider; readonly credentialEnv: string | undefined } {
  const read = readConnectionBindings(harnessDir);
  const named = read.state === "present" ? read.file.bindings[binding]?.credentialRef : undefined;
  const tokenEnv = named?.kind === "env" ? named.name : opts.tokenEnv;
  return { provider: tokenEnvProvider({ tokenEnv, env: opts.env }), credentialEnv: tokenEnv };
}
