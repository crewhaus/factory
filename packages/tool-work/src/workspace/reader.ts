/**
 * Reading a managed clone without checking it out, and the credential a connection names.
 *
 * - {@link cloneReader} lists a commit's tree and reads blobs and commit subjects from the
 *   bare clone, through the one git runner ({@link git}): the repository named by
 *   `--git-dir`, hooks off, no transport, nothing inherited. Nothing is checked out, so no
 *   filter, textconv driver, fsmonitor or hook the repository names ever runs; `cat-file
 *   blob` prints the object as stored.
 * - {@link managedCloneProblem} says why a managed clone is not the harness's own: a link,
 *   a directory outside the harness, or a git directory that takes its history from
 *   elsewhere. The reader and the engine both refuse such a clone.
 * - {@link connectionCredential} is the default credential provider for a binding: the
 *   variable a connection's `credentialRef` names when the harness's binding file binds that
 *   name to the same repository, with a scope that allows the step, else the variable the
 *   build's bindings name, read from the harness's own environment. Only the variable's NAME
 *   is ever stored.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { connectionStanding, readConnectionBindings } from "@crewhaus/control-records";
import {
  REGISTRY_FILENAME,
  resolveHangarRoot,
  resolveRegistryRoot,
} from "@crewhaus/harness-registry";
import {
  type CredentialProvider,
  GITHUB_SERVER,
  codehostServerOf,
  leaseCredentialProvider,
  serverHolds,
  tokenEnvProvider,
} from "@crewhaus/tool-codehost/credentials";
import { alternateLeadingOut, linkLeadingOut, runGit } from "@crewhaus/tool-git/run";
import { LOG_MAX_BYTES, readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { type BindingsFile, bindingDirOf } from "./bindings";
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

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Why the managed clone at `repoDir` is not this harness's own, or `undefined` when it is
 * (or is not made yet). It must be a real directory, not a link, whose real path is inside
 * the harness directory, with no `commondir`, no link in its git directory leading out of
 * the harness and no object store borrowed from outside it.
 */
export function managedCloneProblem(harnessDir: string, repoDir: string): string | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(repoDir);
  } catch {
    return undefined;
  }
  const problem = "The managed clone is not a directory of this harness's own";
  if (!st.isDirectory()) return `${problem}: it is a link or a file.`;
  let root: string;
  let real: string;
  try {
    root = realpathSync(harnessDir);
    real = realpathSync(repoDir);
  } catch {
    return `${problem}: its path cannot be resolved.`;
  }
  if (!within(root, real)) return `${problem}: it lies outside the harness directory.`;
  try {
    lstatSync(join(real, "commondir"));
    return `${problem}: it takes its history from another repository.`;
  } catch {
    // No commondir: the history is the clone's own.
  }
  if (alternateLeadingOut(real, root) !== undefined) {
    return `${problem}: its object store borrows from outside the harness.`;
  }
  if (linkLeadingOut(real, root) !== undefined) {
    return `${problem}: it holds a link leading outside the harness.`;
  }
  if (rewritesHistory(real)) {
    return `${problem}: it holds replace refs, grafts or a shallow list, which change what its commits hold.`;
  }
  return undefined;
}

/** The most entries walked under a clone's `refs/replace`. */
const REPLACE_WALK_MAX = 10_000;

/**
 * Whether a git directory says a commit holds something other than what it names: a grafts
 * file, a list of shallow commits, or any replace ref, loose, packed or in a reftable. Every
 * git call turns them off; a clone that holds one is refused before any call anyway. `true`
 * when it cannot tell.
 */
export function rewritesHistory(gitDir: string): boolean {
  for (const file of [join(gitDir, "info", "grafts"), join(gitDir, "shallow")]) {
    try {
      lstatSync(file);
      return true;
    } catch {
      // It is not there.
    }
  }
  const stack = [join(gitDir, "refs", "replace")];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      return true;
    }
    for (const name of names) {
      seen += 1;
      if (seen > REPLACE_WALK_MAX) return true;
      try {
        const st = lstatSync(join(dir, name));
        if (!st.isDirectory()) return true;
        stack.push(join(dir, name));
      } catch {
        return true;
      }
    }
  }
  const holds = (path: string): boolean => {
    const refs = readRegularFile(path, LOG_MAX_BYTES);
    if (refs.kind === "read") return refs.bytes.includes("refs/replace/");
    // Something there that was not read may name one: only "no such file" says there is none.
    return refs.kind !== "absent" || (refs.error as NodeJS.ErrnoException).code !== "ENOENT";
  };
  if (holds(join(gitDir, "packed-refs"))) return true;
  let tables: string[] = [];
  try {
    tables = readdirSync(join(gitDir, "reftable"));
  } catch {
    tables = [];
  }
  return tables.some((name) => name.endsWith(".ref") && holds(join(gitDir, "reftable", name)));
}

/**
 * A reader over the managed clone of `binding`, at `.crewhaus/workspaces/<binding>/repo`. It
 * makes no network call, writes nothing and runs nothing the repository supplies, and it
 * reads nothing from a clone {@link managedCloneProblem} refuses.
 */
export function cloneReader(
  harnessDir: string,
  binding: string,
  opts: {
    readonly git?: GitPort;
    readonly env?: Readonly<Record<string, string | undefined>>;
    /** The build's token variable: never in a child's environment. */
    readonly tokenEnv?: string;
    /** Other credential variables (a connection's): never in a child's environment either. */
    readonly credentialEnvs?: readonly string[];
    /** Ends every git call this reader makes. */
    readonly signal?: AbortSignal;
  } = {},
): CloneReader {
  const repoDir = join(harnessDir, bindingDirOf(binding), "repo");
  // Every connection's credential variable is dropped too, named before the first call.
  const drop = [
    ...new Set([...(opts.credentialEnvs ?? []), ...connectionCredentialEnvs(harnessDir)]),
  ];
  const ctx = {
    run: opts.git ?? runGit,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.tokenEnv !== undefined ? { tokenEnv: opts.tokenEnv } : {}),
    ...(drop.length > 0 ? { credentialEnvs: drop.sort() } : {}),
  };
  const until = opts.signal !== undefined ? { signal: opts.signal } : {};
  const commitOk = (sha: string): boolean => SHA_RE.test(sha);
  let checked: { readonly problem: string | undefined } | undefined;
  const problem = (): string | undefined => {
    checked ??= { problem: managedCloneProblem(harnessDir, repoDir) };
    return checked.problem;
  };
  return {
    async listTree(sha, { cap = TREE_CAP } = {}) {
      const refused = problem();
      if (refused !== undefined) return bad(refused);
      if (!commitOk(sha)) return bad("a tree is read at a full commit SHA");
      const done = await git(ctx, {
        repoDir,
        ...until,
        args: ["ls-tree", "-r", "-l", "-z", "--full-tree", sha],
        maxOutputChars: TREE_MAX_CHARS,
      });
      if (done.code !== 0) return bad(`the tree of ${sha.slice(0, 12)} could not be listed`);
      const entries = parseTree(done.stdout);
      const truncated = done.truncated || entries.length > cap;
      return { ok: true, entries: entries.slice(0, cap), truncated };
    },

    async readBlob(sha, path, maxBytes) {
      const refused = problem();
      if (refused !== undefined) return { ok: false, code: "unreadable", reason: refused };
      if (!commitOk(sha) || !plainPath(path)) {
        return { ok: false, code: "unreadable", reason: "a blob is read by commit and path" };
      }
      const listed = await git(ctx, {
        repoDir,
        ...until,
        args: ["ls-tree", "-l", "-z", "--full-tree", sha, "--", path],
      });
      // A listing that failed or was stopped says nothing about whether the file is there.
      if (listed.code !== 0) {
        return { ok: false, code: "unreadable", reason: `${path} could not be read` };
      }
      const entry = parseTree(listed.stdout).find((e) => e.path === path);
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
        ...until,
        args: ["cat-file", "blob", entry.sha],
        maxOutputChars: maxBytes + 1,
      });
      if (done.code !== 0 || done.truncated) {
        return { ok: false, code: "unreadable", reason: `${path} could not be read` };
      }
      return { ok: true, text: done.stdout };
    },

    async commitSubjects(sha, n) {
      const refused = problem();
      if (refused !== undefined) return bad(refused);
      if (!commitOk(sha)) return bad("commits are read from a full commit SHA");
      const count = Math.max(1, Math.min(Math.trunc(n), 1000));
      const done = await git(ctx, {
        repoDir,
        ...until,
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
 * Every variable a connection binding of this harness names for its credential (an env
 * `credentialRef`), sorted: what no git child's environment may carry, whichever binding a
 * call is for. A binding file that cannot be read names none.
 */
export function connectionCredentialEnvs(harnessDir: string): string[] {
  try {
    const read = readConnectionBindings(harnessDir);
    if (read.state !== "present") return [];
    const names = new Set<string>();
    for (const b of Object.values(read.file.bindings)) {
      if (b.credentialRef?.kind === "env") names.add(b.credentialRef.name);
    }
    return [...names].sort();
  } catch {
    return [];
  }
}

/** What a network step does with the credential: reads the repository, or proposes to it. */
export type CredentialPurpose = "read" | "propose";

const REGISTRY_MAX_BYTES = 4 * 1024 * 1024;

function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The Home whose connection log governs the harness in `harnessDir`, seen from the harness
 * itself: the Hangar root `env` names, when it keeps connection records and its registry
 * lists this harness's directory. Otherwise `undefined`, and nothing is checked against a
 * Home. Reads only.
 */
export function harnessHangarRoot(
  harnessDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  try {
    const root = resolveHangarRoot(env);
    if (!existsSync(join(root, "connections"))) return undefined;
    const registry = join(resolveRegistryRoot(env), REGISTRY_FILENAME);
    const st = lstatSync(registry);
    if (!st.isFile() || st.size > REGISTRY_MAX_BYTES) return undefined;
    const doc = JSON.parse(readFileSync(registry, "utf8")) as { harnesses?: unknown };
    const own = realOrUndefined(harnessDir);
    if (own === undefined || !Array.isArray(doc.harnesses)) return undefined;
    const listed = doc.harnesses.some(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { dir?: unknown }).dir === "string" &&
        realOrUndefined((entry as { dir: string }).dir) === own,
    );
    return listed ? root : undefined;
  } catch {
    return undefined;
  }
}

/** What a step bound to a removed connection is told. */
export function removedConnectionMessage(binding: string): string {
  return `This repository's connection was removed. Bind another: crewhaus repo bind ${binding} <connection>`;
}

/**
 * Whether `binding`'s connection is gone from Home's log (`removed`, or never there), when a
 * Home is named. A log Home cannot read decides nothing here; Home's own commands refuse it.
 */
export function bindingConnectionRemoved(
  harnessDir: string,
  binding: string,
  hangarRoot: string | undefined,
): boolean {
  if (hangarRoot === undefined) return false;
  const read = readConnectionBindings(harnessDir);
  const bound = read.state === "present" ? read.file.bindings[binding] : undefined;
  if (bound === undefined) return false;
  const standing = connectionStanding(hangarRoot, bound.connection);
  return standing === "removed" || standing === "unknown";
}

/** What a build declares that decides where its own token may go. */
export type BuildBindings = Pick<BindingsFile, "repositories" | "tokenEnv">;

/**
 * Whether the build's token may go to every one of `origins`: they are all the server's that
 * one of its repositories names, or GitHub's own when it names no repository.
 */
function buildServerHolds(build: BuildBindings | undefined, origins: readonly string[]): boolean {
  const repositories = build?.repositories ?? [];
  if (repositories.length === 0) return serverHolds(GITHUB_SERVER.api, origins);
  return (
    origins.length > 0 &&
    repositories.some(({ server }) =>
      origins.every((o) => serverHolds(server.api, [o]) || serverHolds(server.git, [o])),
    )
  );
}

/**
 * What a step is told where neither its connection nor the build has a credential for the
 * server: how to add the repository again with one. The command line adds one for GitHub's
 * own server, and Home's API one for any other.
 */
function noCredentialMessage(
  binding: string,
  repo: string,
  connection: string | undefined,
  origin: string | undefined,
): string {
  const server = origin === undefined ? undefined : codehostServerOf(origin);
  const again =
    server?.api === GITHUB_SERVER.api
      ? `crewhaus repo add ${repo} --credential-env <NAME>`
      : "POST /api/v1/connections/repositories with apiOrigin and credentialRef";
  return `This connection has no credential for ${server?.git ?? "that server"}, and the build has none for it. Unbind ${binding}, remove ${connection ?? "its connection"}, then add the repository again with a credential: ${again}`;
}

/**
 * The credential a binding is reached with, when nobody passes a provider. The binding
 * file's credential (`credentialRef`) is used only when that binding names the same
 * repository, `repo`, and its scope allows the step: any scope for a `read` (a sync,
 * discovery, an issue, an outcome), `propose` for a `propose` (the fetch before a change,
 * the push and the pull request).
 *
 * - An `env` credential is the variable's value, lent only to the server the connection was
 *   added for: GitHub's own (`GITHUB_SERVER`), or the binding's `apiOrigin`. The choice is
 *   made per query, by every origin the query names (`serverHolds`); a step that reaches
 *   any other server is answered with the build's token instead.
 * - An `installation` credential is the binding's lease, which answers only for its own
 *   repository and server.
 * - Otherwise it is the build's token, the variable `build.tokenEnv` names. That token belongs
 *   to the servers the build's repositories name, or to GitHub's own when it names no
 *   repository, and is lent to no other: there the answer says that this connection has no
 *   credential, and how to add the repository again with one. When the build's gives none, a
 *   propose step on a read-scoped connection is refused naming the command that binds it for
 *   proposals. When what the build declares can't be used (`problem`), nobody can say which
 *   servers its token is for, so the answer is that problem.
 *
 * With `hangarRoot`, a binding whose connection Home's log holds as removed, or never held,
 * is refused before any variable is read. Each variable is read from `env`, the harness's
 * own environment. `credentialEnv` is the binding's variable, so the git context drops it
 * from every child's environment too.
 */
export function connectionCredential(
  harnessDir: string,
  binding: string,
  opts: {
    /** What the build declares: its repositories, and the variable that holds its token. */
    readonly build: BuildBindings | { readonly problem: string } | undefined;
    readonly env: Readonly<Record<string, string | undefined>>;
    /** The repository the step reaches, `owner/name`. */
    readonly repo: string;
    readonly purpose: CredentialPurpose;
    /** Home's root, when its connection log decides whether the binding still stands. */
    readonly hangarRoot?: string;
  },
): { readonly provider: CredentialProvider; readonly credentialEnv: string | undefined } {
  const read = readConnectionBindings(harnessDir);
  const bound = read.state === "present" ? read.file.bindings[binding] : undefined;
  const ref = bound !== undefined && bound.repo === opts.repo ? bound.credentialRef : undefined;
  const envName = ref?.kind === "env" ? ref.name : undefined;
  const problem =
    opts.build !== undefined && "problem" in opts.build ? opts.build.problem : undefined;
  const build = opts.build !== undefined && "problem" in opts.build ? undefined : opts.build;
  const tokenEnv = build?.tokenEnv;
  if (bindingConnectionRemoved(harnessDir, binding, opts.hangarRoot)) {
    const message = removedConnectionMessage(binding);
    return {
      provider: async () => ({ ok: false, code: "credential_unavailable", message }),
      credentialEnv: envName ?? tokenEnv,
    };
  }
  // The one way to the build's token, so no branch below lends it to a server it is not for.
  const ofBuild = tokenEnvProvider({ tokenEnv, env: opts.env });
  const fallback: CredentialProvider = async (query) => {
    if (problem !== undefined) {
      return { ok: false, code: "credential_unavailable", message: problem };
    }
    if (buildServerHolds(build, query.origins)) return ofBuild(query);
    return {
      ok: false,
      code: "credential_unavailable",
      why: "other_server",
      message: noCredentialMessage(binding, opts.repo, bound?.connection, query.origins[0]),
    };
  };
  const allowed = ref !== undefined && (opts.purpose === "read" || bound?.scope === "propose");
  if (ref !== undefined && bound !== undefined && !allowed) {
    // Bound for reading only: a proposal goes out only with the build's own credential.
    return {
      provider: async (target) => {
        const got = await fallback(target);
        if (got.ok) return got;
        return {
          ok: false,
          code: "credential_unavailable",
          message: `The repository bound as ${binding} is bound for reading only, so nothing is proposed to it with its connection. A person binds it for proposals: crewhaus repo bind ${binding} ${bound.connection} --scope propose`,
        };
      },
      credentialEnv: envName ?? tokenEnv,
    };
  }
  if (ref?.kind === "installation") {
    return {
      provider: leaseCredentialProvider({ harnessDir, binding }),
      credentialEnv: tokenEnv,
    };
  }
  if (envName !== undefined) {
    const own = tokenEnvProvider({ tokenEnv: envName, env: opts.env });
    const server = bound?.apiOrigin ?? GITHUB_SERVER.api;
    return {
      // The connection's credential goes only to its own server; any other is the build's.
      provider: async (query) =>
        serverHolds(server, query.origins) ? own(query) : fallback(query),
      credentialEnv: envName,
    };
  }
  return { provider: fallback, credentialEnv: tokenEnv };
}
