/**
 * `fakeGitHub`: an in-memory REST subset, attached through a client's `baseUrl`,
 * and real smart HTTP, attached as a git remote.
 *
 * Git traffic goes to the real `git http-backend` over a temporary bare
 * repository, so a clone and a push run the real protocol against the real
 * server half. REST state lives in memory and dies with `stop()`. Installation
 * tokens here are a plain issuer: nothing checks who asked.
 *
 * With `requireToken`, every REST request and every git request needs that token
 * (`Authorization: Bearer <token>` or `token <token>` on REST, HTTP basic with the
 * token as the password on git) and gets a 401 without it. A pull request's head SHA
 * is read from the bare repository, which serves it as `refs/pull/<n>/head` too; a
 * second create for an open head is a 422; a read of one pull request says how many
 * commits it holds, carries an ETag and answers 304 to a matching
 * `If-None-Match`; a commit's pull requests are the one that brought it to `main`. `interruptNextCreate` makes the next create land and then fail
 * its answer, by an error in the body or by never finishing it. `mergePull`,
 * `closePull`, `reopenPull` and `commitOnBranch` move the repository the way a
 * maintainer would.
 *
 * Starting a program is the slowest thing a test does, on Windows above all. So a branch is read
 * from its own file, git is asked once about commits it names by their whole ids, and a `seed`
 * is made once and copied. `gitStarts` counts what is left.
 */
import {
  type KeyObject,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify as verifySignature,
} from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runToEnd } from "@crewhaus/tool-safety/run-to-end";
import { type RecordedRequest, recordRequest } from "./record";
import { type FakeService, assertLoopbackUrl, jsonResponse, serveLoopback } from "./serve";

/** Git takes as long as it takes here; its answers are small. */
const GIT_LIMITS = {
  timeoutMs: Number.POSITIVE_INFINITY,
  maxOutputBytes: 16 * 1024 * 1024,
} as const;

/** Files by path. A text `-> target` is a symbolic link to `target`. */
export type SeedFiles = Readonly<Record<string, string>>;

/** Write files below a folder, with the folders they are in. */
export function writeFiles(at: string, files: SeedFiles): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    if (text.startsWith("-> ")) symlinkSync(text.slice(3), join(at, path));
    else writeFileSync(join(at, path), text);
  }
}

export type FakeGitHubOptions = {
  /** Repositories that exist from the start, as `owner/name`. */
  readonly repos?: readonly string[];
  /** What a repository's `main` holds from the start, as one commit; see {@link writeFiles}. */
  readonly seed?: Readonly<Record<string, SeedFiles>>;
  /** The webhook signing secret; generated at runtime when absent. */
  readonly webhookSecret?: string;
  /** The token every REST and git request must carry; absent, nothing is checked. */
  readonly requireToken?: string;
  /** The clock tokens expire by and App JWTs are checked against; `Date.now` by default. */
  readonly now?: () => number;
};

/** A GitHub App the fake converted from a manifest. */
export type FakeApp = {
  readonly id: number;
  readonly slug: string;
  readonly clientId: string;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
};

/** An installation token the fake issued. */
export type FakeInstallationToken = {
  readonly token: string;
  readonly installationId: number;
  readonly repositoryIds: readonly number[] | undefined;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  readonly expiresAt: number;
};

export type FakeGitHub = FakeService & {
  readonly webhookSecret: string;
  /** Create a repository, and its bare repository on first git use. */
  addRepo(fullName: string): void;
  /** The remote URL for a repository. */
  gitUrl(fullName: string): string;
  /** Every mutating request: REST writes and pushes. Credentials masked. */
  writes(): readonly RecordedRequest[];
  /** Every request's method and path, reads included, in order. */
  requests(): readonly string[];
  /** How many git programs this host has started. */
  gitStarts(): number;
  /** The SHA a branch points at, or `undefined` when it does not exist. */
  branchSha(fullName: string, branch: string): string | undefined;
  /**
   * The next pull request create lands, and then its answer fails: `error` sends the
   * 201 with its body cut off; `hang` never finishes the body until `stop()`.
   */
  interruptNextCreate(mode: "error" | "hang"): void;
  /**
   * Merge a pull request as a maintainer would: a merge commit on its base. With
   * `changeFirst`, a commit is added to its head first (merged with changes).
   */
  mergePull(
    fullName: string,
    number: number,
    opts?: { readonly changeFirst?: boolean },
  ): { readonly mergeSha: string; readonly headSha: string };
  closePull(fullName: string, number: number): void;
  reopenPull(fullName: string, number: number): void;
  /** Add an empty commit with `message` on a branch, and answer its SHA. */
  commitOnBranch(fullName: string, branch: string, message: string): string;
  /**
   * Write `files` (path to content) as one commit on a branch, and answer its SHA. A branch
   * that does not exist yet starts from `from` (a branch), or from nothing.
   */
  writeOnBranch(
    fullName: string,
    branch: string,
    files: Readonly<Record<string, string>>,
    message?: string,
    from?: string,
  ): string;
  /** What a pull request's `mergeable_state` reads as; `clean` for an open one by default. */
  setMergeableState(fullName: string, number: number, state: string): void;
  /** A file the pull request's list names from now on, beside the ones git says it changes. */
  listFile(fullName: string, number: number, filename: string): void;
  /** The head SHA a pull request reports from now on, whatever its branch holds. */
  setPullHead(fullName: string, number: number, sha: string): void;
  /** Point a branch at a commit, as a force-push would. */
  moveBranch(fullName: string, branch: string, sha: string): void;
  /** Add a check run on a commit, as an app would report it. */
  addCheckRun(
    fullName: string,
    sha: string,
    run: { readonly status: string; readonly conclusion?: string | null; readonly name?: string },
  ): void;
  /** Add a combined-status context on a commit. */
  setCommitStatus(fullName: string, sha: string, state: string, context?: string): void;
  /** The rules a branch is under, as GitHub's rules endpoint lists them. */
  setBranchRules(fullName: string, branch: string, rules: readonly Json[]): void;
  /** The comments on an issue or a pull request. */
  commentsOn(fullName: string, number: number): readonly string[];
  /** A pull request as the API shows it, or `undefined`. */
  pullOf(fullName: string, number: number): Json | undefined;
  /** The next `count` REST requests are answered 429, with a wait when one is given. */
  rateLimitNext(count: number, retryAfterSeconds?: number): void;
  /** The next REST request whose path ends with `pathEnd` is answered `status`, once. */
  refuseNext(pathEnd: string, status: number): void;
  /** Do `act` before the next REST request whose path ends with `pathEnd` is answered, once. */
  beforeNext(pathEnd: string, act: () => unknown): void;
  /** Set a pull request's reviews, as `GET …/reviews` lists them; its own record moves too. */
  setReviews(
    fullName: string,
    number: number,
    reviews: readonly { readonly login: string; readonly state: string }[],
  ): void;
  /** Deliver a signed webhook; `secret` signs it (a converted app's), the fake's own by default. */
  deliverWebhook(
    receiverUrl: string,
    event: string,
    payload: unknown,
    secret?: string,
  ): Promise<{ readonly status: number; readonly body: string; readonly delivery: string }>;
  /**
   * A person submits a manifest on GitHub: answers the single-use code GitHub sends back to
   * the manifest's redirect URL.
   */
  submitManifest(
    manifest: Record<string, unknown>,
    owner?: { readonly login: string; readonly type?: string },
  ): string;
  /** The apps converted so far. */
  apps(): readonly FakeApp[];
  /** Install `appId` on `account` for `repos` (`owner/name`); answers the installation id. */
  install(
    appId: number,
    opts: {
      readonly account: string;
      readonly repos: readonly string[];
      readonly selection?: "all" | "selected";
      readonly permissions?: Readonly<Record<string, "read" | "write">>;
    },
  ): number;
  /** Change an app's homepage, as its owner does on its settings page. */
  setHomepage(appId: number, url: string): void;
  /** Remove an installation, as uninstalling on GitHub does. */
  uninstall(installationId: number): void;
  /** Change which repositories an installation covers, as its owner does on GitHub. */
  coverRepositories(installationId: number, repos: readonly string[]): void;
  /** Rename a repository: it keeps its numeric id, and its installations keep covering it. */
  renameRepository(from: string, to: string): void;
  /** GitHub's numeric id of a repository. */
  repoId(fullName: string): number;
  /** Every installation token issued, in order. */
  issuedTokens(): readonly FakeInstallationToken[];
  /** Installation tokens revoked through `DELETE /installation/token`, in order. */
  revokedTokens(): readonly string[];
  /** A person signs in to app `clientId` on GitHub: answers the code sent to its callback. */
  authorizeUser(clientId: string, user: { readonly id: number; readonly login: string }): string;
  /** User tokens revoked through `DELETE /applications/{client_id}/token`, in order. */
  revokedUserTokens(): readonly string[];
};

type Json = Record<string, unknown>;
type Repo = {
  readonly owner: string;
  readonly name: string;
  readonly pulls: Map<number, Json>;
  readonly issues: Map<number, Json>;
  readonly comments: Map<number, Json[]>;
  readonly checks: Json[];
  readonly reviews: Map<number, Json[]>;
  /** Combined-status contexts, by commit SHA. */
  readonly statuses: Map<string, Json[]>;
  /** The rules a branch is under, as `GET …/rules/branches/<branch>` lists them. */
  readonly rules: Map<string, Json[]>;
  /** The pull request that brought a commit to its base, by the commit's SHA. */
  readonly landed: Map<string, number>;
  /** What git answered about commits named by their whole ids: that never changes. */
  readonly answers: Map<string, string>;
  nextNumber: number;
  bareReady: boolean;
};

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const notFound = (): Response =>
  jsonResponse(404, { message: "Not Found", documentation_url: "https://docs.github.com/rest" });

/** One page of a list, as GitHub pages one: `per_page` rows (30 unless asked, at most 100). */
function pageOf<T>(url: URL, rows: readonly T[]): T[] {
  const asked = Number(url.searchParams.get("per_page") ?? "30");
  const perPage = Number.isSafeInteger(asked) && asked > 0 ? Math.min(100, asked) : 30;
  const at = Number(url.searchParams.get("page") ?? "1");
  const page = Number.isSafeInteger(at) && at > 0 ? at : 1;
  return rows.slice((page - 1) * perPage, page * perPage);
}

/** A child's whole environment: no git config from the machine it runs on. */
const gitEnvAt = (home: string): Record<string, string> => ({
  PATH: process.env["PATH"] ?? "",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
});

/** What makes an empty bare repository. A push to it is taken from whoever the server names. */
const initBare = (dir: string): readonly string[] => [
  "git",
  "init",
  "--quiet",
  "--bare",
  "--initial-branch=main",
  dir,
];

/** A bare repository on disk: its folders, and its files with their bytes, by path. */
type BareFiles = {
  readonly dirs: readonly string[];
  readonly files: readonly (readonly [string, Uint8Array])[];
};
const seeds = new Map<string, BareFiles>();

/** A bare repository whose `main` is one commit of these files, made once in this process. */
function seedOf(files: SeedFiles, start: (cmd: readonly string[], home: string) => void) {
  const key = JSON.stringify(Object.entries(files));
  const known = seeds.get(key);
  if (known !== undefined) return known;
  const at = mkdtempSync(join(tmpdir(), "fake-github-seed-"));
  try {
    const [bare, work] = [join(at, "bare"), join(at, "work")];
    mkdirSync(work);
    writeFiles(work, files);
    start(initBare(bare), at);
    const git = ["git", "--git-dir", bare, "--work-tree", work];
    const by = ["-c", "user.name=Seed", "-c", "user.email=seed@example.invalid"];
    start([...git, "add", "-A"], at);
    // Nothing of git's stays behind, to write into a folder that is gone.
    const alone = ["-c", "maintenance.auto=false", "-c", "gc.auto=0"];
    start([...git, ...by, ...alone, "commit", "--quiet", "-m", "First"], at);
    const dirs: string[] = [];
    const kept: [string, Uint8Array][] = [];
    const walk = (rel: string): void => {
      for (const entry of readdirSync(join(bare, rel), { withFileTypes: true })) {
        const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
        // What only the commit's own work tree needed.
        if (["hooks", "logs", "index", "COMMIT_EDITMSG"].includes(path)) continue;
        if (entry.isDirectory()) {
          dirs.push(path);
          walk(path);
        } else kept.push([path, readFileSync(join(bare, path))]);
      }
    };
    walk("");
    const made = { dirs, files: kept };
    seeds.set(key, made);
    return made;
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}

/** A ref whose name is a path of plain parts: none starts with a dot, so none leads out. */
const PLAIN_REF_RE = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;
const WHOLE_SHA_RE = /^[0-9a-f]{40}$/;

/** Split a CGI response into its headers and its body. */
function parseCgi(bytes: Uint8Array): {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
} {
  const text = Buffer.from(bytes);
  const crlf = text.indexOf("\r\n\r\n");
  const lf = text.indexOf("\n\n");
  const end = crlf !== -1 && (lf === -1 || crlf < lf) ? crlf : lf;
  if (end === -1) return { status: 502, headers: new Headers(), body: bytes };
  const headers = new Headers();
  let status = 200;
  for (const line of text.subarray(0, end).toString("latin1").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 200;
    else headers.append(name, value);
  }
  return { status, headers, body: bytes.subarray(end + (end === crlf ? 4 : 2)) };
}

/** Start a fake GitHub. */
export function fakeGitHub(opts: FakeGitHubOptions = {}): FakeGitHub {
  const webhookSecret = opts.webhookSecret ?? randomBytes(16).toString("hex");
  const clock = opts.now ?? Date.now;
  const app = createAppState(clock);
  const gitRoot = mkdtempSync(join(tmpdir(), "fake-github-"));
  const repos = new Map<string, Repo>();
  const writes: RecordedRequest[] = [];
  let nextId = 1000;

  const addRepo = (fullName: string): Repo => {
    const existing = repos.get(fullName);
    if (existing !== undefined) return existing;
    const [owner, name] = fullName.split("/");
    if (owner === undefined || name === undefined || name === "") {
      throw new Error(`a repository is named owner/name, not ${fullName}`);
    }
    const repo: Repo = {
      owner,
      name,
      pulls: new Map(),
      issues: new Map(),
      comments: new Map(),
      checks: [],
      reviews: new Map(),
      statuses: new Map(),
      rules: new Map(),
      landed: new Map(),
      answers: new Map(),
      nextNumber: 1,
      bareReady: false,
    };
    repos.set(fullName, repo);
    return repo;
  };
  for (const fullName of opts.repos ?? []) addRepo(fullName);

  const gitEnv = () => gitEnvAt(gitRoot);

  let started = 0;
  /** Run one git program that has to succeed. */
  const mustRun = (cmd: readonly string[], home = gitRoot): void => {
    started += 1;
    const result = runToEnd({ cmd, env: gitEnvAt(home), ...GIT_LIMITS });
    if (result.exitCode !== 0) {
      throw new Error(`${cmd.join(" ")} failed: ${result.spawnError ?? result.stderr}`);
    }
  };

  const bareDir = (repo: Repo): string => join(gitRoot, repo.owner, `${repo.name}.git`);

  /**
   * Run git in a repository's bare directory; its trimmed stdout, or `undefined` when git
   * refuses. Throws when git gave no answer: that is not "no such branch".
   */
  const bareGit = (
    repo: Repo,
    args: readonly string[],
    env: Record<string, string> = {},
  ): string | undefined => {
    ensureBare(repo);
    started += 1;
    const result = runToEnd({
      cmd: ["git", "--git-dir", bareDir(repo), ...args],
      env: {
        ...gitEnv(),
        GIT_AUTHOR_NAME: "Maintainer",
        GIT_AUTHOR_EMAIL: "maintainer@example.invalid",
        GIT_COMMITTER_NAME: "Maintainer",
        GIT_COMMITTER_EMAIL: "maintainer@example.invalid",
        ...env,
      },
      ...GIT_LIMITS,
    });
    if (result.exitCode === null || result.truncated) {
      const why = result.spawnError ?? result.signal ?? "its answer was too long";
      throw new Error(`git ${args[0]} gave no answer: ${why}`);
    }
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  };

  /**
   * The commit a ref names: what its own file holds, as git reads it first. Anything else, a ref
   * with no file of its own included, is git's to answer.
   */
  const refOf = (repo: Repo, ref: string): string | undefined => {
    ensureBare(repo);
    if (PLAIN_REF_RE.test(ref)) {
      try {
        const said = readFileSync(join(bareDir(repo), ref), "utf8");
        if (said.endsWith("\n") && WHOLE_SHA_RE.test(said.trimEnd())) return said.trimEnd();
      } catch {
        // No file of its own: git knows whether there is such a ref.
      }
    }
    const sha = bareGit(repo, ["rev-parse", "--verify", "--quiet", ref]);
    return sha === undefined || sha === "" ? undefined : sha;
  };

  const shaOf = (repo: Repo, branch: string) => refOf(repo, `refs/heads/${branch}`);

  /** Ask git about two commits; once, when both are named by their whole ids. */
  const askOnce = (
    repo: Repo,
    [a, b]: readonly [string, string],
    args: readonly string[],
  ): string | undefined => {
    const key = args.join(" ");
    const known = repo.answers.get(key);
    if (known !== undefined) return known;
    const said = bareGit(repo, args);
    if (said !== undefined && WHOLE_SHA_RE.test(a) && WHOLE_SHA_RE.test(b)) {
      repo.answers.set(key, said);
    }
    return said;
  };

  /** An empty commit on top of `parents`, and the branch moved to it. */
  const commitOn = (
    repo: Repo,
    branch: string,
    message: string,
    parents: readonly string[],
  ): string => {
    const tree = bareGit(repo, ["mktree"], {}) ?? "";
    const sha = bareGit(repo, [
      "commit-tree",
      parents.length > 0 ? `${parents[0]}^{tree}` : tree,
      ...parents.flatMap((p) => ["-p", p]),
      "-m",
      message,
    ]);
    if (sha === undefined) throw new Error(`a commit on ${branch} could not be made`);
    if (bareGit(repo, ["update-ref", `refs/heads/${branch}`, sha]) === undefined) {
      throw new Error(`${branch} could not be moved`);
    }
    return sha;
  };

  /** The pull request as the API shows it: its head SHA read from the repository until it merges. */
  const pullView = (repo: Repo, pull: Json): Json => {
    const head = pull["head"] as Json;
    if (pull["merged"] === true || typeof head["sha"] === "string") return pull;
    const sha = shaOf(repo, String(head["ref"]));
    return sha === undefined ? pull : { ...pull, head: { ...head, sha } };
  };

  /** How many commits `head` holds past `base`; `undefined` when either is not a commit there. */
  const commitsBetween = (
    repo: Repo,
    base: string | undefined,
    head: string | undefined,
  ): number | undefined => {
    if (base === undefined || head === undefined || head === "") return undefined;
    const out = askOnce(repo, [base, head], ["rev-list", "--count", `${base}..${head}`]);
    return out === undefined || out === "" ? undefined : Number(out);
  };

  /**
   * How many commits a pull request holds: as recorded when it merged or as a test set it,
   * else now. A test that sets `null` has the host say no count.
   */
  const commitsOf = (repo: Repo, pull: Json): number | undefined => {
    if (typeof pull["commits"] === "number") return pull["commits"];
    if (pull["merged"] === true || pull["commits"] === null) return undefined;
    const head = (pullView(repo, pull)["head"] as Json)["sha"];
    const base = shaOf(repo, String((pull["base"] as Json)["ref"]));
    return commitsBetween(repo, base, typeof head === "string" ? head : undefined);
  };

  /** Record how many commits a pull request held when it merged, unless a test set it. */
  const keepCommits = (
    repo: Repo,
    pull: Json,
    base: string | undefined,
    head: string | undefined,
  ): void => {
    const held = commitsBetween(repo, base, head);
    if (held !== undefined && pull["commits"] === undefined) pull["commits"] = held;
  };

  /** Record which commits a pull request brought to its base: everything after `base` up to `tip`. */
  const keepLanded = (repo: Repo, number: number, base: string | undefined, tip: string): void => {
    const range = base === undefined ? tip : `${base}..${tip}`;
    for (const sha of (bareGit(repo, ["rev-list", range]) ?? "").split("\n")) {
      if (sha !== "") repo.landed.set(sha, number);
    }
  };

  /**
   * Put `refs/pull/<n>/head` at each pull request's head, as GitHub keeps it: where its
   * branch is while it is open, and where it was once it merged. Git refuses a head that is
   * no object there, so one a test made up leaves the ref as it was.
   */
  const refreshPullRefs = (repo: Repo): void => {
    for (const [number, pull] of repo.pulls) {
      const sha = (pullView(repo, pull)["head"] as Json)["sha"];
      const ref = `refs/pull/${number}/head`;
      if (typeof sha === "string" && sha !== "" && refOf(repo, ref) !== sha) {
        bareGit(repo, ["update-ref", ref, sha]);
      }
    }
  };

  /**
   * A pull request's commits put on `base` one by one, oldest first, as a rebase merge does:
   * each with its author, date and message, one parent and a committer of its own. One
   * whose change the base already holds is left out. Answers the last one, or `undefined`
   * when one conflicts or there is none.
   */
  const rebaseOnto = (repo: Repo, base: string, head: string): string | undefined => {
    const listed = bareGit(repo, ["rev-list", "--reverse", "--no-merges", `${base}..${head}`]);
    let tip: string | undefined;
    for (const commit of (listed ?? "").split("\n").filter((line) => line !== "")) {
      const on = tip ?? base;
      const ours = bareGit(repo, ["commit-tree", `${on}^{tree}`, "-p", `${commit}^`, "-m", "On"]);
      if (ours === undefined) return undefined;
      const tree = bareGit(repo, ["merge-tree", "--write-tree", ours, commit])?.split("\n")[0];
      const message = bareGit(repo, ["log", "-1", "--format=%B", commit]);
      const author = bareGit(repo, ["log", "-1", "--format=%an%n%ae%n%at", commit])?.split("\n");
      if (tree === undefined || message === undefined || author === undefined) return undefined;
      const treeOf = (sha: string) => bareGit(repo, ["rev-parse", `${sha}^{tree}`]);
      if (tree === treeOf(on) && treeOf(commit) !== treeOf(`${commit}^`)) continue;
      tip = bareGit(repo, ["commit-tree", tree, "-p", on, "-m", message], {
        GIT_AUTHOR_NAME: author[0] ?? "",
        GIT_AUTHOR_EMAIL: author[1] ?? "",
        GIT_AUTHOR_DATE: `@${author[2] ?? "0"} +0000`,
        GIT_COMMITTER_NAME: "GitHub",
        GIT_COMMITTER_EMAIL: "noreply@example.invalid",
      });
      if (tip === undefined) return undefined;
    }
    return tip;
  };

  /** The files a pull request changes, from its merge base to its head, as the API lists them. */
  const filesOf = (repo: Repo, pull: Json): Json[] => {
    const head =
      (pull["head"] as Json)["sha"] ?? shaOf(repo, String((pull["head"] as Json)["ref"]));
    const base =
      typeof pull["base_sha"] === "string"
        ? pull["base_sha"]
        : shaOf(repo, String((pull["base"] as Json)["ref"]));
    if (typeof head !== "string" || base === undefined) return [];
    const from = askOnce(repo, [base, head], ["merge-base", base, head]) ?? base;
    // NUL-separated, so a name is listed as it is (UTF-8, unquoted), as the API lists it.
    const diff = ["diff", "--numstat", "-z", "--no-renames", from, head];
    const out = askOnce(repo, [from, head], diff) ?? "";
    const listed = (pull["listed"] as string[] | undefined) ?? [];
    return out
      .split("\0")
      .filter((line) => line !== "")
      .map((line) => {
        const [added, deleted, ...name] = line.split("\t");
        return {
          filename: name.join("\t"),
          additions: Number.parseInt(added ?? "0", 10) || 0,
          deletions: Number.parseInt(deleted ?? "0", 10) || 0,
        };
      })
      .concat(listed.map((filename) => ({ filename, additions: 1, deletions: 0 })));
  };

  /** The commits of a range of `git log`, as the API lists them. */
  const commitRows = (repo: Repo, range: readonly string[]) =>
    (bareGit(repo, ["log", "--format=%H%x1f%cI%x1f%B%x1e", ...range]) ?? "")
      .split("\x1e")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "")
      .map((entry) => {
        const [sha, date, message] = entry.split("\x1f");
        return { sha, commit: { message: (message ?? "").trim(), committer: { date } } };
      });

  /** The commits `head` holds past `base`, oldest first. */
  const commitsPast = (repo: Repo, base: string | undefined, head: string | undefined) =>
    base === undefined || head === undefined
      ? []
      : commitRows(repo, ["--reverse", `${base}..${head}`]);

  /**
   * The message of the commit a merge makes: the text the request sends, else what GitHub
   * writes. That is the pull request's title, and for a squash its commits' messages too.
   */
  const mergeMessage = (
    repo: Repo,
    pull: Json,
    body: Json,
    made: { readonly method: string; readonly base: string; readonly head: string },
  ): string => {
    const own = String(pull["title"] ?? "");
    const isMerge = made.method === "merge";
    const { commit_title: title, commit_message: message } = body;
    const first = isMerge
      ? `Merge pull request #${pull["number"]}`
      : `${own} (#${pull["number"]})`.trim();
    const rest = isMerge
      ? own
      : commitsPast(repo, made.base, made.head)
          .map((row) => `* ${row.commit.message}`)
          .join("\n\n");
    return [typeof title === "string" ? title : first, typeof message === "string" ? message : rest]
      .filter((part) => part !== "")
      .join("\n\n");
  };

  /** A commit on `branch` that writes `files` over its parent's tree. */
  const writeOn = (
    repo: Repo,
    branch: string,
    files: Readonly<Record<string, string>>,
    message: string,
    from?: string,
  ): string => {
    const parent = shaOf(repo, branch) ?? (from !== undefined ? shaOf(repo, from) : undefined);
    const index = join(gitRoot, `index-${randomBytes(6).toString("hex")}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      if (parent !== undefined) bareGit(repo, ["read-tree", parent], env);
      else bareGit(repo, ["read-tree", "--empty"], env);
      for (const [path, content] of Object.entries(files)) {
        ensureBare(repo);
        started += 1;
        const blob = runToEnd({
          cmd: ["git", "--git-dir", bareDir(repo), "hash-object", "-w", "--stdin"],
          env: gitEnv(),
          stdin: content,
          ...GIT_LIMITS,
        });
        const id = blob.stdout.trim();
        if (blob.exitCode !== 0 || id === "") throw new Error(`${path} could not be written`);
        bareGit(repo, ["update-index", "--add", "--cacheinfo", `100644,${id},${path}`], env);
      }
      const tree = bareGit(repo, ["write-tree"], env);
      if (tree === undefined) throw new Error(`a tree on ${branch} could not be made`);
      const sha = bareGit(repo, [
        "commit-tree",
        tree,
        ...(parent !== undefined ? ["-p", parent] : []),
        "-m",
        message,
      ]);
      if (
        sha === undefined ||
        bareGit(repo, ["update-ref", `refs/heads/${branch}`, sha]) === undefined
      ) {
        throw new Error(`${branch} could not be moved`);
      }
      return sha;
    } finally {
      rmSync(index, { force: true });
    }
  };

  let limited = 0;
  let limitedWait: number | undefined;
  let refused: { readonly pathEnd: string; readonly status: number } | undefined;
  let before: { readonly pathEnd: string; readonly act: () => unknown } | undefined;
  let interrupt: "error" | "hang" | undefined;
  const hanging: Array<ReadableStreamDefaultController<Uint8Array>> = [];

  /** Whether a request carries the token, on REST or on git. */
  const authorized = (req: Request): boolean => {
    const want = opts.requireToken;
    if (want === undefined) return true;
    const header = req.headers.get("authorization") ?? "";
    const [scheme, value = ""] = header.split(/\s+/, 2);
    const lower = (scheme ?? "").toLowerCase();
    if (lower === "bearer" || lower === "token") return value === want;
    if (lower === "basic") {
      const decoded = Buffer.from(value, "base64").toString("utf8");
      return decoded.slice(decoded.indexOf(":") + 1) === want;
    }
    return false;
  };
  const allRequests: string[] = [];
  const repoIds = new Map<string, number>();
  const repoIdOf = (fullName: string): number => {
    let id = repoIds.get(fullName);
    if (id === undefined) {
      id = 100_000 + repoIds.size + 1;
      repoIds.set(fullName, id);
    }
    return id;
  };

  const ensureBare = (repo: Repo): void => {
    if (repo.bareReady) return;
    const dir = bareDir(repo);
    mkdirSync(dir, { recursive: true });
    const seed = opts.seed?.[`${repo.owner}/${repo.name}`];
    if (seed === undefined) mustRun(initBare(dir));
    else {
      const { dirs, files } = seedOf(seed, mustRun);
      for (const path of dirs) mkdirSync(join(dir, path));
      for (const [path, bytes] of files) writeFileSync(join(dir, path), bytes);
    }
    repo.bareReady = true;
  };

  const smartHttp = async (req: Request, url: URL, repo: Repo, tail: string): Promise<Response> => {
    ensureBare(repo);
    // Every git exchange starts by asking which refs there are.
    if (tail === "/info/refs") refreshPullRefs(repo);
    let input = new Uint8Array(await req.arrayBuffer());
    // Git gzips a large request body. The backend is handed the plain bytes,
    // with the matching length, so there is one code path behind this line.
    if (req.headers.get("content-encoding") === "gzip") input = Bun.gunzipSync(input);
    const gitProtocol = req.headers.get("git-protocol");
    started += 1;
    const child = Bun.spawn(["git", "http-backend"], {
      env: {
        ...gitEnv(),
        GIT_PROJECT_ROOT: gitRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${repo.owner}/${repo.name}.git${tail}`,
        REQUEST_METHOD: req.method,
        QUERY_STRING: url.search.replace(/^\?/, ""),
        CONTENT_TYPE: req.headers.get("content-type") ?? "",
        CONTENT_LENGTH: String(input.length),
        REMOTE_USER: "fake",
        REMOTE_ADDR: "127.0.0.1",
        ...(gitProtocol !== null ? { GIT_PROTOCOL: gitProtocol } : {}),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(input);
    await child.stdin.end();
    const [output, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) {
      return new Response(`git http-backend exited ${exitCode}: ${stderr}`, { status: 502 });
    }
    const cgi = parseCgi(new Uint8Array(output));
    return new Response(cgi.body, { status: cgi.status, headers: cgi.headers });
  };

  const repoJson = (repo: Repo): Json => ({
    id: nextId,
    name: repo.name,
    full_name: `${repo.owner}/${repo.name}`,
    owner: { login: repo.owner },
    private: false,
    default_branch: "main",
    clone_url: gitUrl(`${repo.owner}/${repo.name}`),
  });

  const gitUrl = (fullName: string): string => `http://127.0.0.1:${server.port}/${fullName}.git`;

  const repoRoute = async (
    req: Request,
    repo: Repo,
    rest: readonly string[],
    url: URL,
    body: Json,
  ): Promise<Response> => {
    const method = req.method;
    const [head, second, third] = rest;
    if (head === undefined)
      return method === "GET" ? jsonResponse(200, repoJson(repo)) : notFound();

    if (head === "pulls") {
      if (second === undefined) {
        if (method === "GET") {
          const wantHead = url.searchParams.get("head");
          const wantState = url.searchParams.get("state") ?? "open";
          const rows = [...repo.pulls.values()].filter((pull) => {
            const label = (pull["head"] as Json)["label"];
            return (
              (wantHead === null || label === wantHead) &&
              (wantState === "all" || pull["state"] === wantState)
            );
          });
          return jsonResponse(
            200,
            rows.map((pull) => {
              const { commits: _commits, ...row } = pullView(repo, pull);
              return row;
            }),
          );
        }
        if (method === "POST") {
          const ref = String(body["head"] ?? "");
          const label = ref.includes(":") ? ref : `${repo.owner}:${ref}`;
          const open = [...repo.pulls.values()].some(
            (pull) => pull["state"] === "open" && (pull["head"] as Json)["label"] === label,
          );
          if (open) {
            return jsonResponse(422, {
              message: "Validation Failed",
              errors: [
                {
                  resource: "PullRequest",
                  code: "custom",
                  message: `A pull request already exists for ${label}.`,
                },
              ],
            });
          }
          const number = repo.nextNumber++;
          const pull: Json = {
            id: ++nextId,
            number,
            state: "open",
            draft: body["draft"] === true,
            title: body["title"] ?? "",
            body: body["body"] ?? null,
            html_url: `${`http://127.0.0.1:${server.port}`}/${repo.owner}/${repo.name}/pull/${number}`,
            head: {
              ref: ref.includes(":") ? ref.slice(ref.indexOf(":") + 1) : ref,
              label,
            },
            base: { ref: body["base"] ?? "main" },
            merged: false,
            merged_at: null,
          };
          repo.pulls.set(number, pull);
          const view = pullView(repo, pull);
          const mode = interrupt;
          interrupt = undefined;
          if (mode === "error") {
            // The 201 with its body cut off: the client cannot read what was made.
            return new Response(`{"number":${number},`, {
              status: 201,
              headers: { "content-type": "application/json" },
            });
          }
          if (mode === "hang") {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                hanging.push(controller);
              },
            });
            return new Response(stream, {
              status: 201,
              headers: { "content-type": "application/json" },
            });
          }
          return jsonResponse(201, view);
        }
        return notFound();
      }
      const pull = repo.pulls.get(Number(second));
      if (pull === undefined) return notFound();
      if (third === undefined && method === "GET") {
        const commits = commitsOf(repo, pull);
        const view = {
          ...pullView(repo, pull),
          ...(commits !== undefined ? { commits } : {}),
          ...(pull["state"] === "open" && pull["mergeable_state"] === undefined
            ? { mergeable_state: pull["draft"] === true ? "draft" : "clean" }
            : {}),
        };
        const etag = `"${createHmac("sha256", "etag").update(JSON.stringify(view)).digest("hex").slice(0, 16)}"`;
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        return jsonResponse(200, view, { etag });
      }
      if (third === undefined && method === "PATCH") {
        for (const key of ["title", "body"] as const) {
          if (typeof body[key] === "string") pull[key] = body[key];
        }
        if (typeof body["base"] === "string") pull["base"] = { ref: body["base"] };
        if (body["state"] === "closed" || body["state"] === "open") {
          if (pull["merged"] !== true) pull["state"] = body["state"];
        }
        return jsonResponse(200, pullView(repo, pull));
      }
      if (third === "reviews" && method === "GET") {
        return jsonResponse(200, repo.reviews.get(Number(second)) ?? []);
      }
      if (third === "files" && method === "GET") {
        return jsonResponse(200, filesOf(repo, pull));
      }
      if (third === "commits" && method === "GET") {
        const head = (pullView(repo, pull)["head"] as Json)["sha"];
        const base = shaOf(repo, String((pull["base"] as Json)["ref"]));
        const rows = commitsPast(repo, base, typeof head === "string" ? head : undefined);
        const per = Number(url.searchParams.get("per_page") ?? "30");
        const from = (Number(url.searchParams.get("page") ?? "1") - 1) * per;
        return jsonResponse(200, rows.slice(from, from + per));
      }
      if (third === "merge" && method === "PUT") {
        if (pull["merged"] === true || pull["state"] !== "open") {
          return jsonResponse(405, { message: "Pull Request is not mergeable" });
        }
        const headRef = String((pull["head"] as Json)["ref"]);
        const baseRef = String((pull["base"] as Json)["ref"]);
        const headSha = shaOf(repo, headRef);
        if (typeof body["sha"] === "string" && body["sha"] !== headSha) {
          return jsonResponse(409, {
            message: "Head branch was modified. Review and try the merge again.",
          });
        }
        const state = pull["mergeable_state"];
        if (typeof state === "string" && state !== "clean") {
          return jsonResponse(405, { message: "At least 1 approving review is required" });
        }
        const baseSha = shaOf(repo, baseRef);
        if (headSha === undefined || baseSha === undefined) {
          // A pull request with no history to merge merges as a record alone.
          const sha = randomBytes(20).toString("hex");
          pull["merged"] = true;
          pull["state"] = "closed";
          pull["merged_at"] = new Date().toISOString();
          pull["merge_commit_sha"] = sha;
          return jsonResponse(200, {
            sha,
            merged: true,
            message: "Pull Request successfully merged",
          });
        }
        const tree = bareGit(repo, ["merge-tree", "--write-tree", baseSha, headSha])?.split(
          "\n",
        )[0];
        if (tree === undefined || !/^[0-9a-f]{40}$/.test(tree)) {
          return jsonResponse(405, { message: "Merge conflict" });
        }
        const methodName =
          typeof body["merge_method"] === "string" ? body["merge_method"] : "merge";
        const parents = methodName === "merge" ? [baseSha, headSha] : [baseSha];
        const sha =
          methodName === "rebase"
            ? rebaseOnto(repo, baseSha, headSha)
            : bareGit(repo, [
                "commit-tree",
                tree,
                ...parents.flatMap((p) => ["-p", p]),
                "-m",
                mergeMessage(repo, pull, body, {
                  method: methodName,
                  base: baseSha,
                  head: headSha,
                }),
              ]);
        if (
          sha === undefined ||
          bareGit(repo, ["update-ref", `refs/heads/${baseRef}`, sha, baseSha]) === undefined
        ) {
          return jsonResponse(409, { message: "Base branch was modified." });
        }
        keepCommits(repo, pull, baseSha, headSha);
        keepLanded(repo, Number(second), baseSha, sha);
        pull["head"] = { ...(pull["head"] as Json), sha: headSha };
        pull["merged"] = true;
        pull["state"] = "closed";
        pull["merged_at"] = new Date().toISOString();
        pull["merge_commit_sha"] = sha;
        pull["merge_method"] = methodName;
        return jsonResponse(200, {
          sha,
          merged: true,
          message: "Pull Request successfully merged",
        });
      }
      return notFound();
    }

    if (head === "issues") {
      if (second === undefined) {
        if (method === "GET") return jsonResponse(200, [...repo.issues.values()]);
        if (method === "POST") {
          const number = repo.nextNumber++;
          const issue: Json = {
            id: ++nextId,
            number,
            state: "open",
            title: body["title"] ?? "",
            body: body["body"] ?? null,
            labels: body["labels"] ?? [],
            comments: 0,
          };
          repo.issues.set(number, issue);
          return jsonResponse(201, issue);
        }
        return notFound();
      }
      const number = Number(second);
      const issue = repo.issues.get(number);
      if (issue === undefined && !repo.pulls.has(number)) return notFound();
      if (third === undefined && method === "GET" && issue !== undefined) {
        return jsonResponse(200, issue);
      }
      if (third === "comments") {
        const list = repo.comments.get(number) ?? [];
        if (method === "GET") return jsonResponse(200, list);
        if (method === "POST") {
          const comment: Json = { id: ++nextId, body: body["body"] ?? "" };
          list.push(comment);
          repo.comments.set(number, list);
          if (issue !== undefined) issue["comments"] = list.length;
          return jsonResponse(201, comment);
        }
      }
      return notFound();
    }

    if (head === "check-runs" && second === undefined && method === "POST") {
      const check: Json = {
        id: ++nextId,
        name: body["name"] ?? "",
        head_sha: body["head_sha"] ?? "",
        status: body["status"] ?? "queued",
        conclusion: body["conclusion"] ?? null,
      };
      repo.checks.push(check);
      return jsonResponse(201, check);
    }
    if (head === "commits" && second === undefined && method === "GET") {
      const branch = url.searchParams.get("sha") ?? "main";
      const since = url.searchParams.get("since");
      if (shaOf(repo, branch) === undefined) return jsonResponse(200, []);
      const range = [...(since !== null ? [`--since=${since}`] : []), `refs/heads/${branch}`];
      return jsonResponse(200, commitRows(repo, range));
    }
    if (head === "commits" && second !== undefined && third === "pulls" && method === "GET") {
      // GitHub names the pull request that brought a commit to the default branch.
      const pull = repo.pulls.get(repo.landed.get(second) ?? 0);
      const onMain =
        bareGit(repo, ["merge-base", "--is-ancestor", second, "refs/heads/main"]) !== undefined;
      return jsonResponse(200, pull !== undefined && onMain ? [pullView(repo, pull)] : []);
    }
    if (head === "commits" && second !== undefined && third === "status" && method === "GET") {
      const contexts = repo.statuses.get(second) ?? [];
      const states = contexts.map((c) => String(c["state"]));
      const state = states.some((s) => s === "failure" || s === "error")
        ? "failure"
        : states.length === 0 || states.some((s) => s === "pending")
          ? "pending"
          : "success";
      return jsonResponse(200, {
        state,
        total_count: contexts.length,
        statuses: pageOf(url, contexts),
      });
    }
    if (head === "branches" && second !== undefined && method === "GET") {
      const branch = decodeURIComponent(rest.slice(1).join("/"));
      const sha = shaOf(repo, branch);
      return sha === undefined ? notFound() : jsonResponse(200, { name: branch, commit: { sha } });
    }
    if (head === "rules" && second === "branches" && third !== undefined && method === "GET") {
      const branch = decodeURIComponent(rest.slice(2).join("/"));
      return jsonResponse(200, repo.rules.get(branch) ?? []);
    }
    if (head === "commits" && second !== undefined && third === "check-runs" && method === "GET") {
      const rows = repo.checks.filter((check) => check["head_sha"] === second);
      return jsonResponse(200, { total_count: rows.length, check_runs: pageOf(url, rows) });
    }
    return notFound();
  };

  const server = serveLoopback(async (req) => {
    const url = new URL(req.url);
    allRequests.push(`${req.method} ${url.pathname}`);
    const appAnswer = await app.route(req, url, (fullName) => repoIdOf(fullName));
    if (appAnswer !== undefined) return appAnswer;
    if (!authorized(req) && !app.acceptsToken(req)) {
      return new Response(JSON.stringify({ message: "Bad credentials" }), {
        status: 401,
        headers: {
          "content-type": "application/json",
          "www-authenticate": 'Basic realm="fake-github"',
        },
      });
    }
    const { recorded, parsed } = await recordRequest(req);
    const smart = /^\/([^/]+)\/([^/]+)\.git(\/.*)$/.exec(url.pathname);
    if (smart !== null) {
      const repo = repos.get(`${smart[1]}/${smart[2]}`);
      if (repo === undefined) return new Response("repository not found", { status: 404 });
      const tail = smart[3] ?? "";
      if (req.method === "POST" && tail === "/git-receive-pack") {
        writes.push({ ...recorded, body: null });
      }
      return smartHttp(req, url, repo, tail);
    }

    if (limited > 0) {
      limited -= 1;
      return jsonResponse(
        429,
        { message: "API rate limit exceeded" },
        limitedWait !== undefined ? { "retry-after": String(limitedWait) } : {},
      );
    }
    if (before !== undefined && url.pathname.endsWith(before.pathEnd)) {
      const { act } = before;
      before = undefined;
      await act();
    }
    if (refused !== undefined && url.pathname.endsWith(refused.pathEnd)) {
      const { status } = refused;
      refused = undefined;
      return jsonResponse(status, { message: "refused by the test" });
    }
    if (WRITE_METHODS.has(req.method)) writes.push(recorded);
    const body = (parsed !== null && typeof parsed === "object" ? parsed : {}) as Json;
    const parts = url.pathname.split("/").filter((part) => part !== "");

    if (parts[0] === "user" && parts[1] === "repos" && req.method === "POST") {
      const name = String(body["name"] ?? "");
      if (name === "") return jsonResponse(422, { message: "Repository name is required" });
      return jsonResponse(201, repoJson(addRepo(`fake/${name}`)));
    }
    if (parts[0] === "repos" && parts[1] !== undefined && parts[2] !== undefined) {
      const repo = repos.get(`${parts[1]}/${parts[2]}`);
      if (repo === undefined) return notFound();
      return repoRoute(req, repo, parts.slice(3), url, body);
    }
    return notFound();
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port as number,
    webhookSecret,
    addRepo: (fullName) => {
      addRepo(fullName);
    },
    gitUrl,
    writes: () => [...writes],
    requests: () => [...allRequests],
    gitStarts: () => started,
    branchSha: (fullName, branch) => {
      const repo = repos.get(fullName);
      return repo === undefined ? undefined : shaOf(repo, branch);
    },
    interruptNextCreate: (mode) => {
      interrupt = mode;
    },
    mergePull: (fullName, number, mergeOpts = {}) => {
      const repo = repos.get(fullName);
      const pull = repo?.pulls.get(number);
      if (repo === undefined || pull === undefined)
        throw new Error(`no pull ${fullName}#${number}`);
      const head = pull["head"] as Json;
      const headRef = String(head["ref"]);
      const baseRef = String((pull["base"] as Json)["ref"]);
      if (mergeOpts.changeFirst === true) {
        const parent = shaOf(repo, headRef);
        commitOn(repo, headRef, "A maintainer's change", parent === undefined ? [] : [parent]);
      }
      const headSha = shaOf(repo, headRef) ?? "";
      const baseSha = shaOf(repo, baseRef);
      keepCommits(repo, pull, baseSha, headSha);
      const mergeSha = commitOn(
        repo,
        baseRef,
        `Merge pull request #${number}`,
        baseSha === undefined ? [headSha] : [baseSha, headSha],
      );
      keepLanded(repo, number, baseSha, mergeSha);
      pull["head"] = { ...head, sha: headSha };
      pull["merged"] = true;
      pull["state"] = "closed";
      pull["merged_at"] = new Date().toISOString();
      pull["merge_commit_sha"] = mergeSha;
      return { mergeSha, headSha };
    },
    closePull: (fullName, number) => {
      const pull = repos.get(fullName)?.pulls.get(number);
      if (pull === undefined) throw new Error(`no pull ${fullName}#${number}`);
      pull["state"] = "closed";
    },
    reopenPull: (fullName, number) => {
      const pull = repos.get(fullName)?.pulls.get(number);
      if (pull === undefined) throw new Error(`no pull ${fullName}#${number}`);
      if (pull["merged"] !== true) pull["state"] = "open";
    },
    commitOnBranch: (fullName, branch, message) => {
      const repo = repos.get(fullName);
      if (repo === undefined) throw new Error(`no repository ${fullName}`);
      const parent = shaOf(repo, branch);
      return commitOn(repo, branch, message, parent === undefined ? [] : [parent]);
    },
    writeOnBranch: (fullName, branch, files, message, from) => {
      const repo = repos.get(fullName);
      if (repo === undefined) throw new Error(`no repository ${fullName}`);
      return writeOn(repo, branch, files, message ?? "A change", from);
    },
    setMergeableState: (fullName, number, state) => {
      const pull = repos.get(fullName)?.pulls.get(number);
      if (pull === undefined) throw new Error(`no pull ${fullName}#${number}`);
      pull["mergeable_state"] = state;
    },
    listFile: (fullName, number, filename) => {
      const pull = repos.get(fullName)?.pulls.get(number);
      if (pull === undefined) throw new Error(`no pull ${fullName}#${number}`);
      pull["listed"] = [...((pull["listed"] as string[] | undefined) ?? []), filename];
    },
    setPullHead: (fullName, number, sha) => {
      const pull = repos.get(fullName)?.pulls.get(number);
      if (pull === undefined) throw new Error(`no pull ${fullName}#${number}`);
      pull["head"] = { ...(pull["head"] as Json), sha };
    },
    moveBranch: (fullName, branch, sha) => {
      const repo = repos.get(fullName);
      if (repo === undefined) throw new Error(`no repository ${fullName}`);
      if (bareGit(repo, ["update-ref", `refs/heads/${branch}`, sha]) === undefined) {
        throw new Error(`${branch} could not be moved`);
      }
    },
    addCheckRun: (fullName, sha, run) => {
      const repo = repos.get(fullName);
      if (repo === undefined) throw new Error(`no repository ${fullName}`);
      const name = run.name ?? "ci";
      const running = repo.checks.findIndex(
        (c) => c["head_sha"] === sha && c["name"] === name && c["status"] !== "completed",
      );
      if (running >= 0) repo.checks.splice(running, 1);
      repo.checks.push({
        id: ++nextId,
        name,
        head_sha: sha,
        status: run.status,
        conclusion: run.conclusion ?? null,
      });
    },
    setCommitStatus: (fullName, sha, state, context = "ci/status") => {
      const repo = repos.get(fullName);
      if (repo === undefined) throw new Error(`no repository ${fullName}`);
      const list = repo.statuses.get(sha) ?? [];
      list.push({ id: ++nextId, state, context });
      repo.statuses.set(sha, list);
    },
    setBranchRules: (fullName, branch, rules) => {
      const repo = repos.get(fullName);
      if (repo === undefined) throw new Error(`no repository ${fullName}`);
      repo.rules.set(branch, [...rules]);
    },
    commentsOn: (fullName, number) =>
      (repos.get(fullName)?.comments.get(number) ?? []).map((c) => String(c["body"] ?? "")),
    pullOf: (fullName, number) => {
      const repo = repos.get(fullName);
      const pull = repo?.pulls.get(number);
      return repo === undefined || pull === undefined ? undefined : pullView(repo, pull);
    },
    setReviews: (fullName, number, reviews) => {
      const repo = repos.get(fullName);
      if (repo === undefined) throw new Error(`no repository ${fullName}`);
      repo.reviews.set(
        number,
        reviews.map((r) => ({ user: { login: r.login }, state: r.state })),
      );
      const pull = repo.pulls.get(number);
      if (pull !== undefined) pull["updated_at"] = new Date(++nextId * 1000).toISOString();
    },
    rateLimitNext: (count, retryAfterSeconds) => {
      limited = count;
      limitedWait = retryAfterSeconds;
    },
    refuseNext: (pathEnd, status) => {
      refused = { pathEnd, status };
    },
    beforeNext: (pathEnd, act) => {
      before = { pathEnd, act };
    },
    submitManifest: (manifest, owner) => app.submitManifest(manifest, owner),
    apps: () => app.apps(),
    install: (appId, installOpts) => {
      for (const fullName of installOpts.repos) {
        addRepo(fullName);
        repoIdOf(fullName);
      }
      return app.install(appId, installOpts);
    },
    setHomepage: (appId, url) => app.setHomepage(appId, url),
    uninstall: (id) => app.uninstall(id),
    coverRepositories: (id, covered) => {
      for (const fullName of covered) {
        addRepo(fullName);
        repoIdOf(fullName);
      }
      app.cover(id, () => covered);
    },
    renameRepository: (from, to) => {
      const id = repoIdOf(from);
      addRepo(to);
      repoIds.delete(from);
      repoIds.set(to, id);
      app.cover(undefined, (covered) => covered.map((name) => (name === from ? to : name)));
    },
    repoId: (fullName) => repoIdOf(fullName),
    issuedTokens: () => app.issued(),
    revokedTokens: () => app.revoked(),
    authorizeUser: (clientId, user) => app.authorizeUser(clientId, user),
    revokedUserTokens: () => app.revokedUser(),
    deliverWebhook: async (receiverUrl, event, payload, secret) => {
      assertLoopbackUrl(receiverUrl);
      const body = JSON.stringify(payload);
      const delivery = randomUUID();
      const signature = createHmac("sha256", secret ?? webhookSecret)
        .update(body)
        .digest("hex");
      const res = await fetch(receiverUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": delivery,
          "x-hub-signature-256": `sha256=${signature}`,
        },
        body,
      });
      return { status: res.status, body: await res.text(), delivery };
    },
    stop: async () => {
      for (const controller of hanging.splice(0)) {
        try {
          controller.close();
        } catch {
          // Already closed by the client going away.
        }
      }
      await server.stop(true);
      rmSync(gitRoot, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// GitHub App endpoints
// ---------------------------------------------------------------------------

type AppRecord = FakeApp & {
  readonly publicKey: KeyObject;
  readonly clientSecret: string;
  readonly homepage: string;
  readonly owner: { readonly login: string; readonly id: number; readonly type: string };
};

type InstallationRecord = {
  readonly id: number;
  readonly appId: number;
  readonly account: { readonly login: string; readonly id: number; readonly type: string };
  readonly repos: readonly string[];
  readonly selection: "all" | "selected";
  readonly permissions: Readonly<Record<string, "read" | "write">>;
};

const rank = (level: unknown): number => (level === "write" ? 2 : level === "read" ? 1 : 0);

function b64urlJson(part: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The fake's App state: manifests, apps, installations and the tokens they issue. */
function createAppState(now: () => number) {
  const codes = new Map<
    string,
    { manifest: Record<string, unknown>; owner: { login: string; type: string } }
  >();
  const apps = new Map<number, AppRecord>();
  const installations = new Map<number, InstallationRecord>();
  const tokens = new Map<string, FakeInstallationToken>();
  const issued: FakeInstallationToken[] = [];
  const revoked: string[] = [];
  const userCodes = new Map<string, { clientId: string; user: { id: number; login: string } }>();
  const userTokens = new Map<string, { clientId: string; user: { id: number; login: string } }>();
  const revokedUser: string[] = [];
  let nextApp = 1000;
  let nextInstallation = 5000;

  const bearer = (req: Request): string | undefined => {
    const [scheme, value] = (req.headers.get("authorization") ?? "").split(/\s+/, 2);
    return scheme?.toLowerCase() === "bearer" && value !== undefined ? value : undefined;
  };

  /** The app an App JWT proves: signature by its key, `iss` its id, `exp` at most 10 minutes on. */
  const appOfJwt = (req: Request): AppRecord | undefined => {
    const jwt = bearer(req);
    const parts = jwt?.split(".") ?? [];
    if (parts.length !== 3) return undefined;
    const [head, body, sig] = parts as [string, string, string];
    const claims = b64urlJson(body);
    if (b64urlJson(head)?.["alg"] !== "RS256" || claims === undefined) return undefined;
    const found = apps.get(Number(claims["iss"]));
    if (found === undefined || String(claims["iss"]) !== String(found.id)) return undefined;
    const seconds = Math.floor(now() / 1000);
    const exp = Number(claims["exp"]);
    const iat = Number(claims["iat"]);
    if (!(exp > seconds && exp <= seconds + 600 && iat <= seconds + 60)) return undefined;
    const ok = verifySignature(
      "RSA-SHA256",
      Buffer.from(`${head}.${body}`),
      found.publicKey,
      Buffer.from(sig, "base64url"),
    );
    return ok ? found : undefined;
  };

  const liveToken = (req: Request): FakeInstallationToken | undefined => {
    const value = bearer(req);
    const found = value === undefined ? undefined : tokens.get(value);
    return found !== undefined && found.expiresAt > now() ? found : undefined;
  };

  const installationJson = (i: InstallationRecord) => ({
    id: i.id,
    app_id: i.appId,
    account: i.account,
    permissions: i.permissions,
    repository_selection: i.selection,
    suspended_at: null,
  });

  const unauthorized = () =>
    jsonResponse(401, { message: "A JSON web token could not be decoded" });

  return {
    submitManifest(
      manifest: Record<string, unknown>,
      owner?: { login: string; type?: string },
    ): string {
      const code = randomBytes(10).toString("hex");
      codes.set(code, {
        manifest,
        owner: { login: owner?.login ?? "fake", type: owner?.type ?? "Organization" },
      });
      return code;
    },
    apps: (): readonly FakeApp[] =>
      [...apps.values()].map(({ id, slug, clientId, permissions }) => ({
        id,
        slug,
        clientId,
        permissions,
      })),
    install(
      appId: number,
      opts: {
        readonly account: string;
        readonly repos: readonly string[];
        readonly selection?: "all" | "selected";
        readonly permissions?: Readonly<Record<string, "read" | "write">>;
      },
    ): number {
      const found = apps.get(appId);
      if (found === undefined) throw new Error(`No app ${appId}`);
      const id = ++nextInstallation;
      installations.set(id, {
        id,
        appId,
        account: { login: opts.account, id: 7000 + id, type: found.owner.type },
        repos: [...opts.repos],
        selection: opts.selection ?? "selected",
        permissions: opts.permissions ?? found.permissions,
      });
      return id;
    },
    setHomepage(appId: number, url: string): void {
      const found = apps.get(appId);
      if (found === undefined) throw new Error(`No app ${appId}`);
      apps.set(appId, { ...found, homepage: url });
    },
    uninstall(id: number): void {
      installations.delete(id);
    },
    /** Rewrite what one installation covers, or every installation when `id` is omitted. */
    cover(id: number | undefined, change: (repos: readonly string[]) => readonly string[]): void {
      for (const [key, one] of installations) {
        if (id !== undefined && key !== id) continue;
        installations.set(key, { ...one, repos: [...change(one.repos)] });
      }
    },
    issued: (): readonly FakeInstallationToken[] => [...issued],
    revoked: (): readonly string[] => [...revoked],
    revokedUser: (): readonly string[] => [...revokedUser],
    authorizeUser(clientId: string, user: { id: number; login: string }): string {
      const code = randomBytes(10).toString("hex");
      userCodes.set(code, { clientId, user });
      return code;
    },
    /** An unexpired installation token, for REST and git requests. */
    acceptsToken(req: Request): boolean {
      if (liveToken(req) !== undefined) return true;
      const [scheme, value = ""] = (req.headers.get("authorization") ?? "").split(/\s+/, 2);
      if (scheme?.toLowerCase() !== "basic") return false;
      const decoded = Buffer.from(value, "base64").toString("utf8");
      const found = tokens.get(decoded.slice(decoded.indexOf(":") + 1));
      return found !== undefined && found.expiresAt > now();
    },
    async route(
      req: Request,
      url: URL,
      repoIdOf: (fullName: string) => number,
    ): Promise<Response | undefined> {
      const parts = url.pathname.split("/").filter((p) => p !== "");
      const method = req.method;
      const body = async (): Promise<Record<string, unknown>> => {
        try {
          const parsed = (await req.json()) as unknown;
          return typeof parsed === "object" && parsed !== null
            ? (parsed as Record<string, unknown>)
            : {};
        } catch {
          return {};
        }
      };
      if (parts[0] === "app-manifests" && parts[2] === "conversions" && method === "POST") {
        const pending = codes.get(parts[1] ?? "");
        if (pending === undefined) return jsonResponse(404, { message: "Not Found" });
        codes.delete(parts[1] ?? "");
        const pair = generateKeyPairSync("rsa", {
          modulusLength: 2048,
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs1", format: "pem" },
        });
        const id = ++nextApp;
        const name = String(pending.manifest["name"] ?? `app-${id}`);
        const slug =
          name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || `app-${id}`;
        const permissions = (pending.manifest["default_permissions"] ?? {}) as Record<
          string,
          "read" | "write"
        >;
        const clientId = `Iv1.${randomBytes(8).toString("hex")}`;
        // Built at run time: nothing secret-shaped is committed.
        const clientSecret = randomBytes(20).toString("hex");
        const hookSecret = randomBytes(16).toString("hex");
        const owner = { login: pending.owner.login, id: 9000 + id, type: pending.owner.type };
        apps.set(id, {
          id,
          slug,
          clientId,
          permissions,
          publicKey: createPublicKey(pair.publicKey),
          clientSecret,
          homepage: String(pending.manifest["url"] ?? ""),
          owner,
        });
        return jsonResponse(201, {
          id,
          slug,
          name,
          owner,
          client_id: clientId,
          client_secret: clientSecret,
          webhook_secret: hookSecret,
          pem: pair.privateKey,
          permissions,
        });
      }
      if (parts[0] === "app" && parts.length === 1 && method === "GET") {
        const { id, slug, owner, homepage } = appOfJwt(req) ?? {};
        return id === undefined
          ? unauthorized()
          : jsonResponse(200, { id, slug, owner, external_url: homepage });
      }
      if (parts[0] === "app" && parts[1] === "installations") {
        const owner = appOfJwt(req);
        if (owner === undefined) return unauthorized();
        if (parts.length === 2 && method === "GET") {
          return jsonResponse(
            200,
            [...installations.values()].filter((i) => i.appId === owner.id).map(installationJson),
          );
        }
        const one = installations.get(Number(parts[2]));
        if (one === undefined || one.appId !== owner.id)
          return jsonResponse(404, { message: "Not Found" });
        if (parts.length === 3 && method === "GET") return jsonResponse(200, installationJson(one));
        if (parts[3] === "access_tokens" && method === "POST") {
          const asked = await body();
          const ids = asked["repository_ids"];
          const allowedIds = one.repos.map(repoIdOf);
          if (
            ids !== undefined &&
            (!Array.isArray(ids) || ids.some((x) => !allowedIds.includes(Number(x))))
          ) {
            return jsonResponse(422, {
              message:
                "There is at least one repository that does not exist or is not accessible to the parent installation.",
            });
          }
          const wanted = (asked["permissions"] ?? undefined) as Record<string, unknown> | undefined;
          if (wanted !== undefined) {
            for (const [key, level] of Object.entries(wanted)) {
              if (rank(level) === 0 || rank(level) > rank(one.permissions[key])) {
                return jsonResponse(422, {
                  message: `The permissions requested are not granted to this installation: ${key}`,
                });
              }
            }
          }
          const permissions = (wanted ?? one.permissions) as Record<string, "read" | "write">;
          const record: FakeInstallationToken = {
            // Built from parts, at runtime: nothing token-shaped is committed.
            token: ["ghs", randomBytes(18).toString("hex")].join("_"),
            installationId: one.id,
            repositoryIds: Array.isArray(ids) ? ids.map(Number) : undefined,
            permissions,
            expiresAt: now() + 3_600_000,
          };
          tokens.set(record.token, record);
          issued.push(record);
          return jsonResponse(201, {
            token: record.token,
            expires_at: new Date(record.expiresAt).toISOString(),
            permissions,
            repository_selection: Array.isArray(ids) ? "selected" : one.selection,
          });
        }
        return jsonResponse(404, { message: "Not Found" });
      }
      if (parts[0] === "installation") {
        const token = liveToken(req);
        if (token === undefined) return jsonResponse(401, { message: "Bad credentials" });
        if (parts[1] === "token" && method === "DELETE") {
          tokens.delete(token.token);
          revoked.push(token.token);
          return new Response(null, { status: 204 });
        }
        if (parts[1] === "repositories" && method === "GET") {
          const one = installations.get(token.installationId);
          const rows = (one?.repos ?? [])
            .filter(
              (name) =>
                token.repositoryIds === undefined || token.repositoryIds.includes(repoIdOf(name)),
            )
            .map((name) => ({
              id: repoIdOf(name),
              full_name: name,
              name: name.split("/")[1],
              private: true,
            }));
          return jsonResponse(200, { total_count: rows.length, repositories: rows });
        }
        return jsonResponse(404, { message: "Not Found" });
      }
      if (
        parts[0] === "login" &&
        parts[1] === "oauth" &&
        parts[2] === "access_token" &&
        method === "POST"
      ) {
        const asked = await body();
        const pending = userCodes.get(String(asked["code"] ?? ""));
        const owner = [...apps.values()].find((a) => a.clientId === asked["client_id"]);
        if (
          pending === undefined ||
          owner === undefined ||
          owner.clientSecret !== asked["client_secret"] ||
          pending.clientId !== owner.clientId
        ) {
          return jsonResponse(200, { error: "bad_verification_code" });
        }
        userCodes.delete(String(asked["code"]));
        const access = ["ghu", randomBytes(18).toString("hex")].join("_");
        userTokens.set(access, pending);
        return jsonResponse(200, { access_token: access, token_type: "bearer", scope: "" });
      }
      if (parts.length === 1 && parts[0] === "user" && method === "GET") {
        const value = bearer(req);
        const found = value === undefined ? undefined : userTokens.get(value);
        return found === undefined ? undefined : jsonResponse(200, found.user);
      }
      if (parts[0] === "applications" && parts[2] === "token" && method === "DELETE") {
        const [scheme, value = ""] = (req.headers.get("authorization") ?? "").split(/\s+/, 2);
        const decoded =
          scheme?.toLowerCase() === "basic" ? Buffer.from(value, "base64").toString("utf8") : "";
        const owner = [...apps.values()].find((a) => a.clientId === parts[1]);
        if (owner === undefined || decoded !== `${owner.clientId}:${owner.clientSecret}`) {
          return jsonResponse(401, { message: "Bad credentials" });
        }
        const asked = await body();
        const access = String(asked["access_token"] ?? "");
        if (!userTokens.delete(access)) return jsonResponse(404, { message: "Not Found" });
        revokedUser.push(access);
        return new Response(null, { status: 204 });
      }
      return undefined;
    },
  };
}
