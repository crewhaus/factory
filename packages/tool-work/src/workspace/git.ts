/**
 * Git for the managed clone: every call through `@crewhaus/tool-git/run`, with the repository
 * named explicitly and an environment nothing inherited can steer.
 *
 * - **One credential mechanism.** {@link networkGitEnv} is the only way a token reaches git:
 *   one `http.<origin>/.extraheader` entry in the environment of the one child that talks to
 *   the code host (a fetch, the remote-head read before a push, and a push), for that
 *   origin only. Never argv, never a URL, never a config file. Askpass is not used, and no
 *   credential helper runs.
 * - **Nothing inherited.** Every inherited `GIT_*` variable is left out, and so is the
 *   variable that holds the token and everything credential-shaped. The machine's own git
 *   configuration and attributes are not read: what a run does depends on the arguments
 *   here alone.
 * - **No program the repository supplies.** Hooks are off on every call, no transport is
 *   allowed but https (http for an admitted loopback host), redirects are refused, and
 *   submodules and external diff drivers are off.
 * - **The clone's own files are git's.** At every entry of the engine, before any git call,
 *   the managed clone's config file and each worktree's own are read: a key `git init` did
 *   not write refuses the call, so no filter or merge driver the repository names runs on a
 *   local write. So does a clone that is not marked bare, one whose `info/attributes` says
 *   anything, and one that lacks a part git needs. A call that carries the token reads them again afterwards. A
 *   `merge-tree` and a `diff-tree` take their attributes from the empty tree.
 * - **The token goes where the binding says.** A call that carries it pins, for the host's
 *   origin and the repository's URL, TLS verification on, no proxy and no hand-made name
 *   resolution, on its own command line, ahead of anything a configuration file says.
 * - **A commit is what it says.** Its parents and its tree are read from the commit itself:
 *   no replace ref, graft, shallow boundary or commit-graph file answers for it.
 * - **The repository is named.** The bare clone by `--git-dir`, a worktree by its own
 *   administrative directory and `--work-tree`, so a `.git` file inside a worktree is never
 *   what git reads.
 */
import { basename, join } from "node:path";
import { type GitRun, NO_HOOKS_PATH, type runGit } from "@crewhaus/tool-git/run";

/** The runner, as a seam: tests record every argv and environment it is given. */
export type GitPort = typeof runGit;

/** How long a local git step may take. */
export const LOCAL_TIMEOUT_MS = 120_000;
/** How long a fetch or a push may take. */
export const NETWORK_TIMEOUT_MS = 300_000;
/** The most of a diff that is read back, in characters. */
export const DIFF_MAX_CHARS = 8_000_000;

/** A full SHA-1 or SHA-256 object name. */
export const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The environment entries that hand one token to one git process for one origin, and nothing
 * else. Clone, fetch and push use it; so does anything else that reads a repository with the
 * same credential.
 */
export function networkGitEnv(origin: string, token: string): Record<string, string> {
  return {
    // An empty entry first: whatever headers the repository's own configuration names for
    // this origin are dropped, so the token's is the only one the call sends.
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: `http.${origin}/.extraheader`,
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`,
  };
}

/**
 * The URL-scoped switches a call that carries the token pins on its command line, for the
 * code host's origin and for the repository's own URL: TLS is verified, no proxy is used
 * and no name is resolved by hand, whatever a configuration file says for that URL.
 */
export function networkPins(origin: string, url: string | undefined): string[] {
  const scopes = [`${origin}/`, ...(url !== undefined && url !== `${origin}/` ? [url] : [])];
  return scopes.flatMap((scope) => [
    `http.${scope}.sslVerify=true`,
    `http.${scope}.proxy=`,
    `http.${scope}.curloptResolve=`,
  ]);
}

/** Switches every call carries. */
const BASE_CONFIG: readonly string[] = [
  `core.hooksPath=${NO_HOOKS_PATH}`,
  "core.excludesFile=/dev/null",
  "core.attributesFile=/dev/null",
  "core.askPass=",
  "core.autocrlf=false",
  "credential.helper=",
  "commit.gpgSign=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "http.followRedirects=false",
  "protocol.allow=never",
  // A commit is what it names: no replace ref stands in for an object.
  "core.useReplaceRefs=false",
  // Its parents and its tree are read from the commit itself, never from a commit-graph file.
  "core.commitGraph=false",
];

/**
 * The tree a `merge-tree` and a `diff-tree` read attributes from: the empty one, so no
 * `.gitattributes` in a commit or a folder decides how two sides are merged, or whether a file
 * counts as text.
 */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type NetworkGit = {
  readonly origin: string;
  /** An admitted loopback host may be plain http. */
  readonly loopback: boolean;
  readonly token: string;
  /** The repository's URL on the host, when the call names one. */
  readonly url?: string;
};

export type GitCall = {
  readonly args: readonly string[];
  /** Absolute. The bare clone; absent only for the step that makes it, which names `cwd`. */
  readonly repoDir?: string;
  readonly cwd?: string;
  /** Absolute. Set for a step in a worktree. */
  readonly worktree?: string;
  /** A call that talks to the code host. */
  readonly network?: NetworkGit;
  readonly identity?: string;
  /** A commit's author and committer date, so the same tree on the same base is the same commit. */
  readonly date?: string;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxOutputChars?: number;
};

export type GitContext = {
  readonly run: GitPort;
  /** The variable the token is read from: never handed to a child. */
  readonly tokenEnv?: string;
  /** Other variables a credential is read from (a connection's): never handed to a child either. */
  readonly credentialEnvs?: readonly string[];
  /** The environment whose `GIT_*` names are dropped; `process.env` by default. */
  readonly env?: Readonly<Record<string, string | undefined>>;
};

/** A name git accepts in an identity: plain, bounded, never empty. */
function identityName(raw: string | undefined): string {
  const name = (raw ?? "")
    .replace(/[^A-Za-z0-9 ._-]/g, "")
    .trim()
    .slice(0, 64);
  return name === "" ? "crewhaus" : name;
}

/** Run one git step. The repository is always named; the child gets only what is pinned here. */
export function git(ctx: GitContext, call: GitCall): Promise<GitRun> {
  const config = [...BASE_CONFIG];
  if (call.network !== undefined) {
    config.push(
      "protocol.https.allow=always",
      ...(call.network.loopback ? ["protocol.http.allow=always"] : []),
      ...networkPins(call.network.origin, call.network.url),
    );
  }
  if (call.args[0] === "merge-tree" || call.args[0] === "diff-tree") {
    config.push(`attr.tree=${EMPTY_TREE}`);
  }
  const env = ctx.env ?? process.env;
  const dropNames = [
    ...Object.keys(env).filter((name) => name.startsWith("GIT_")),
    ...(ctx.tokenEnv !== undefined ? [ctx.tokenEnv] : []),
    ...(ctx.credentialEnvs ?? []),
  ];
  const name = identityName(call.identity);
  const { repoDir, worktree } = call;
  const where =
    repoDir === undefined
      ? []
      : worktree === undefined
        ? [`--git-dir=${repoDir}`]
        : [`--git-dir=${worktreeAdminDir(repoDir, worktree)}`, `--work-tree=${worktree}`];
  return ctx.run([...where, ...call.args], {
    cwd: worktree ?? repoDir ?? call.cwd ?? ".",
    timeoutMs:
      call.timeoutMs ?? (call.network !== undefined ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS),
    configArgs: config.flatMap((pair) => ["-c", pair]),
    isolatedEnv: { dropNames },
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      // Set after the drop: no replace object and no graft changes what a commit holds.
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_GRAFT_FILE: "/dev/null",
      // Empty, so git takes no commit for the first of its history.
      GIT_SHALLOW_FILE: "",
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}@crewhaus.invalid`,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}@crewhaus.invalid`,
      ...(call.date !== undefined
        ? { GIT_AUTHOR_DATE: call.date, GIT_COMMITTER_DATE: call.date }
        : {}),
      ...(call.network !== undefined ? networkGitEnv(call.network.origin, call.network.token) : {}),
    },
    ...(call.stdin !== undefined ? { stdin: call.stdin } : {}),
    ...(call.signal !== undefined ? { signal: call.signal } : {}),
    ...(call.maxOutputChars !== undefined ? { maxOutputChars: call.maxOutputChars } : {}),
  });
}

/** A worktree's administrative directory in the bare clone: named after the worktree's own. */
export function worktreeAdminDir(repoDir: string, worktree: string): string {
  return join(repoDir, "worktrees", basename(worktree));
}

/** Whether a git version line is 2.38 or newer. */
export function gitIsRecent(version: string): boolean {
  const m = /git version (\d+)\.(\d+)/.exec(version);
  if (m === null) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 38);
}

/**
 * The keys a managed clone's own configuration may hold: the ones `git init --bare` writes,
 * and the hooks path, which every call here overrides. Anything else (a filter, a merge
 * driver, a proxy, a header, per-worktree configuration) refuses every call.
 */
const CLONE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "core.logallrefupdates",
  "core.hookspath",
  "extensions.objectformat",
  "extensions.compatobjectformat",
  "extensions.refstorage",
]);

/** The other keys in a `git config --null --name-only --list`, plain and bounded. */
export function strangeConfigKeys(out: string): string[] {
  const keys = new Set<string>();
  for (const name of out.split("\0")) {
    if (name === "" || CLONE_CONFIG_KEYS.has(name.toLowerCase())) continue;
    // A key's section and its last word: what is between them can be a URL, and is not repeated.
    const parts = name.split(".");
    const plain = `${parts[0] ?? ""}.${parts.length > 1 ? (parts.at(-1) ?? "") : ""}`;
    keys.add(plain.replace(/[^A-Za-z0-9.-]/g, "").slice(0, 60));
  }
  return [...keys].sort();
}

/**
 * What a managed clone's `git config --null --list` holds that git did not write when it
 * made it: every key {@link strangeConfigKeys} names, and `core.bare` unless each of its
 * values is `true` and there is at least one.
 */
export function strangeCloneConfig(out: string): string[] {
  const names: string[] = [];
  const bare: (string | undefined)[] = [];
  for (const entry of out.split("\0")) {
    if (entry === "") continue;
    // `key\nvalue`, or a bare `key`: a value may hold line breaks, a key never does.
    const at = entry.indexOf("\n");
    const name = at === -1 ? entry : entry.slice(0, at);
    names.push(name);
    if (name.toLowerCase() === "core.bare") bare.push(at === -1 ? undefined : entry.slice(at + 1));
  }
  const strange = new Set(strangeConfigKeys(names.join("\0")));
  if (bare.length === 0 || bare.some((value) => value !== "true")) strange.add("core.bare");
  return [...strange].sort();
}

/** Why a network step failed, read from git's own words: the token, the host, or neither. */
export function networkFailure(
  run: GitRun,
): "credential" | "host" | "timeout" | "rejected" | "other" {
  if (run.timedOut) return "timeout";
  const text = `${run.stderr}\n${run.stdout}`;
  if (/stale info|\[rejected\]|non-fast-forward|fetch first/i.test(text)) return "rejected";
  if (
    /Authentication failed|could not read Username|HTTP Basic: Access denied|returned error: 40[13]|Invalid username or (?:password|token)|Permission to .* denied|Repository not found/i.test(
      text,
    )
  ) {
    return "credential";
  }
  if (
    /Could not resolve host|Failed to connect|Connection (?:refused|timed out|reset)|unable to access|SSL|returned error: 5\d\d/i.test(
      text,
    )
  ) {
    return "host";
  }
  return "other";
}

// ---------------------------------------------------------------------------
// The change
// ---------------------------------------------------------------------------

/** One line a change adds. */
export type AddedLine = { readonly file: string; readonly line: number; readonly text: string };

export type DiffStat = { readonly files: number; readonly lines: number };

/**
 * `git diff --numstat -z --no-renames` as counts. A binary file counts as a file and no
 * lines; a name is never read here.
 */
export function parseNumstat(out: string): DiffStat {
  let files = 0;
  let lines = 0;
  for (const entry of out.split("\0")) {
    if (entry === "") continue;
    const [added, deleted] = entry.split("\t");
    files += 1;
    for (const n of [added, deleted]) {
      const value = Number.parseInt(n ?? "", 10);
      if (Number.isFinite(value)) lines += value;
    }
  }
  return { files, lines };
}

/**
 * A `git diff --full-index` in a form two changes share only when they do the same to the
 * same files: every byte of what is added, removed and around it, and every mode. Where a
 * change sits in its file is left out, and so are the names of a file's two versions, so
 * other work in the same file does not matter. A file that is not plain UTF-8 text is held
 * to its exact two versions.
 */
export function exactPatch(diff: string): string {
  const out: string[] = [];
  let index: string | undefined;
  let opaque = false;
  const endFile = (): void => {
    if (index !== undefined && opaque) out.push(index);
    index = undefined;
    opaque = false;
  };
  // A line of a file starts with a space, `+`, `-` or `\`, so these heads are git's own.
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) endFile();
    if (line.startsWith("index ")) {
      index = line;
      continue;
    }
    if (line.startsWith("Binary files ") || line.includes("\uFFFD")) opaque = true;
    out.push(line.startsWith("@@ ") ? "@@" : line);
  }
  endFile();
  return out.join("\n");
}

/**
 * The lines a `git diff --unified=0 --no-color --text` adds, with the file each is in and
 * its line there. A hunk is read by its own counts, so a removed or added line that looks
 * like a header is still content.
 */
export function parseAddedLines(diff: string): readonly AddedLine[] {
  const out: AddedLine[] = [];
  let file = "";
  let next = 0;
  let addLeft = 0;
  let delLeft = 0;
  for (const raw of diff.split("\n")) {
    if (addLeft > 0 || delLeft > 0) {
      if (raw.startsWith("+") && addLeft > 0) {
        out.push({ file, line: next, text: raw.slice(1) });
        next += 1;
        addLeft -= 1;
        continue;
      }
      if (raw.startsWith("-") && delLeft > 0) {
        delLeft -= 1;
        continue;
      }
      if (raw.startsWith("\\")) continue;
      addLeft = 0;
      delLeft = 0;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk !== null) {
      delLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      next = Number(hunk[2]);
      addLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const name = raw.slice(4).replace(/\t$/, "");
      file = name === "/dev/null" ? "" : name.replace(/^b\//, "");
    }
  }
  return out;
}
