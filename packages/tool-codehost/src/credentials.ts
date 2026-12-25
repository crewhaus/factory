/**
 * `@crewhaus/tool-codehost/credentials`: where a caller outside the tools gets a code host
 * token, and the check a code host's origin passes before anything dials it.
 *
 * - {@link CredentialProvider} answers a token for one repository and every origin the
 *   caller will send it to, or `credential_unavailable` saying what to set. {@link tokenEnvProvider} reads the
 *   environment variable a spec names (`tool_config.codehost.token_env`); the variable's
 *   NAME is configuration, its value never is.
 * - {@link assertCodehostOrigin} is the tools' own SSRF check (`assertNotSsrf`): an
 *   `https:` origin with no userinfo that does not resolve to a private address. A
 *   loopback origin, `http:` included, is admitted only when the caller passes
 *   `allowLoopback` because the spec declared that host private; RFC1918, link-local and
 *   CGNAT addresses are refused whatever it says.
 * - A **lease** is a short-lived installation token Home writes for one binding
 *   ({@link leasePathOf}); {@link leaseCredentialProvider} lends it only for its own
 *   repository, its own server and the permissions it holds, and refuses before any
 *   request otherwise.
 * - A credential belongs to one **server**: an API origin and the git origin beside it.
 *   {@link serverHolds} is the one answer to whether a step stays on that server. This module only reads leases; `@crewhaus/github-app` writes them.
 */
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { INSTALLATION_KEY, LEASE_BINDING_RE, assertNotSsrf, canonicalizeOrigin } from "./net";

export { INSTALLATION_KEY, LEASE_BINDING_RE };

/** Why a credential was refused, when it is one of the known reasons. */
export type CredentialRefusalWhy =
  | "absent"
  | "unreadable"
  | "expired"
  | "permission_missing"
  | "repository_not_granted"
  | "other_server";

export type CredentialAnswer =
  | { readonly ok: true; readonly token: string; readonly expiresAt?: string }
  | {
      readonly ok: false;
      readonly code: "credential_unavailable";
      readonly message: string;
      readonly why?: CredentialRefusalWhy;
    };

/**
 * GitHub's own API and git origins: what a binding the build does not declare is reached
 * at, and the server a GitHub connection's env credential is lent to unless the connection
 * was added for another. The spec's `repositories:` defaults are the same two (a test holds
 * them equal).
 */
export const GITHUB_SERVER = Object.freeze({
  api: "https://api.github.com",
  git: "https://github.com",
});

function originOf(raw: string): string | undefined {
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

/** A company's own GitHub at `<name>.ghe.com`: its API is at `api.<name>.ghe.com`. */
const TENANT_HOST_RE = /^(?:api\.)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com)$/;

/**
 * The two origins of one GitHub server, from either of them (an origin, or a URL under one):
 * GitHub's API and github.com, `https://api.<name>.ghe.com` and `https://<name>.ghe.com`,
 * or for any other server the one origin that serves both. `undefined` when `at` is not a
 * URL. This is the one place that decides which origins are one server's.
 */
export function codehostServerOf(
  at: string,
): { readonly api: string; readonly git: string } | undefined {
  const origin = originOf(at);
  if (origin === undefined) return undefined;
  if (origin === GITHUB_SERVER.api || origin === GITHUB_SERVER.git) return GITHUB_SERVER;
  const { protocol, host } = new URL(origin);
  const tenant = protocol === "https:" ? TENANT_HOST_RE.exec(host)?.[1] : undefined;
  return tenant === undefined
    ? { api: origin, git: origin }
    : { api: `https://api.${tenant}`, git: `https://${tenant}` };
}

/**
 * The web address of the server a connection names, when that is not GitHub's own;
 * `undefined` when it is, or when the connection names none. A connection names its server by
 * an API origin or, reached through a GitHub App, by the app's host. What is not a URL is no
 * server of GitHub's, and is answered as it stands.
 */
export function otherServerOf(named: {
  readonly apiOrigin?: string;
  readonly host?: string;
}): string | undefined {
  const at = named.apiOrigin ?? (named.host !== undefined ? `https://${named.host}` : undefined);
  if (at === undefined) return undefined;
  const server = codehostServerOf(at);
  return server?.api === GITHUB_SERVER.api ? undefined : (server?.git ?? at);
}

/** The API base of the GitHub server at `host`; see {@link githubApiBaseAt}. */
export function githubApiBaseOf(host: string): string {
  return githubApiBaseAt(`https://${host}`);
}

/**
 * The API base of the GitHub server at `origin`, either of its two: the API's own origin
 * where it has one, or an Enterprise Server's `/api/v3`. A loopback `http:` server answers
 * at its root.
 */
export function githubApiBaseAt(origin: string): string {
  const server = codehostServerOf(origin);
  if (server === undefined) return origin;
  if (server.api !== server.git || server.api.startsWith("http:")) return server.api;
  return `${server.api}/api/v3`;
}

/**
 * Whether every one of `origins` (each an origin, or a URL under one) belongs to the server
 * whose API answers at `api`. A credential is lent, and a binding is made, only when this
 * holds; a step that names no origin holds nothing.
 */
export function serverHolds(api: string, origins: readonly string[]): boolean {
  const server = codehostServerOf(api);
  if (server === undefined || origins.length === 0) return false;
  return origins.every((raw) => {
    const origin = originOf(raw);
    return origin !== undefined && (origin === server.api || origin === server.git);
  });
}

/**
 * A token for `repo` (`owner/name`), sent to `origins` and nowhere else: a caller names
 * every origin the credential will reach, the git one included.
 */
export type CredentialProvider = (query: {
  readonly origins: readonly string[];
  readonly repo: string;
}) => Promise<CredentialAnswer>;

/** Where a spec names the variable that holds the token. Every refusal names it. */
export const TOKEN_ENV_KEY = "tool_config.codehost.token_env";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * The default provider: the value of the variable `tokenEnv` names, read from `env` (a
 * harness's own environment, or the files its daemon is started with). An absent name, a
 * name that is not one, and an empty value each answer `credential_unavailable`, naming
 * the key and never a value.
 */
export function tokenEnvProvider(opts: {
  readonly tokenEnv: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): CredentialProvider {
  return async () => {
    const name = opts.tokenEnv;
    if (name === undefined || name === "") {
      return {
        ok: false,
        code: "credential_unavailable",
        message: `No code host token is configured: set ${TOKEN_ENV_KEY} to the name of the environment variable that holds it.`,
      };
    }
    if (!ENV_NAME_RE.test(name)) {
      return {
        ok: false,
        code: "credential_unavailable",
        message: `${TOKEN_ENV_KEY} names an environment variable, written without a $; it is not one.`,
      };
    }
    const value = opts.env[name];
    if (value === undefined || value.trim() === "") {
      return {
        ok: false,
        code: "credential_unavailable",
        message: `The variable ${TOKEN_ENV_KEY} names (${name}) is not set for this harness.`,
      };
    }
    return { ok: true, token: value.trim() };
  };
}

/** A code host origin that may be dialled: its canonical form and whether it is a loopback one. */
export type CheckedOrigin = { readonly origin: string; readonly loopback: boolean };

/** Why an origin is refused. */
export class CodehostOriginError extends Error {
  override readonly name = "CodehostOriginError";
}

const LOOPBACK_NAME_RE = /^(?:localhost|[^.]+\.localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Check a code host origin before git or an API request is pointed at it. Throws
 * {@link CodehostOriginError} naming what is wrong; never dials the host itself.
 */
export async function assertCodehostOrigin(
  raw: string | URL,
  opts: { readonly allowLoopback?: boolean; readonly signal?: AbortSignal } = {},
): Promise<CheckedOrigin> {
  let url: URL;
  try {
    url = typeof raw === "string" ? new URL(raw) : raw;
  } catch {
    throw new CodehostOriginError(
      "A code host origin is an absolute URL, such as https://github.com.",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new CodehostOriginError("A code host origin carries no user or password.");
  }
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    throw new CodehostOriginError("A code host origin is a scheme, a host and a port only.");
  }
  const loopbackName = LOOPBACK_NAME_RE.test(url.hostname);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && opts.allowLoopback === true && loopbackName)
  ) {
    throw new CodehostOriginError(
      url.protocol === "http:"
        ? "A code host is reached over https; http is for a loopback host the spec declares private."
        : `A code host is reached over https, not ${url.protocol}.`,
    );
  }
  try {
    await assertNotSsrf(url.hostname, opts.signal, undefined, opts.allowLoopback === true);
  } catch (err) {
    throw new CodehostOriginError(
      opts.allowLoopback === true
        ? `${(err as Error).message}; only a loopback host may be declared private.`
        : `${(err as Error).message}; a private host needs allow_private_target on its binding, and only a loopback one is admitted.`,
    );
  }
  return { origin: canonicalizeOrigin(url.toString()), loopback: loopbackName };
}

// ---------------------------------------------------------------------------
// Leases
// ---------------------------------------------------------------------------

/** Where a harness's leases live, relative to its directory. */
export const LEASE_DIR = ".crewhaus/run/control/keys/codehost";

/** The permission levels a lease can carry. */
export type LeaseLevel = "read" | "write";

/** The permissions a codehost operation needs. */
export type CodehostNeed = `${
  | "contents"
  | "pull_requests"
  | "issues"
  | "checks"
  | "actions"
  | "metadata"}:${LeaseLevel}`;

/** One binding's installation token, for one repository, until `expiresAt`. */
export type CodehostLease = {
  readonly v: 1;
  readonly binding: string;
  /** The repository connection (`con_…`) it was minted for. */
  readonly connection: string;
  /** `owner/name`. */
  readonly repo: string;
  readonly repoId: number;
  /** The installation connection (`con_…`) that minted it. */
  readonly installation: string;
  /** The GitHub server's host. */
  readonly host: string;
  /** The API base it answers for. */
  readonly apiBase: string;
  readonly permissions: Readonly<Record<string, LeaseLevel>>;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly token: string;
};

/** A lease file's path, relative to the harness directory. */
export function leasePathOf(binding: string): string {
  if (!LEASE_BINDING_RE.test(binding)) throw new Error("A binding's name is a-z, 0-9 and -.");
  return `${LEASE_DIR}/${binding}.json`;
}

const LEASE_MAX_BYTES = 16 * 1024;
const LEASE_KEYS = [
  "v",
  "binding",
  "connection",
  "repo",
  "repoId",
  "installation",
  "host",
  "apiBase",
  "permissions",
  "issuedAt",
  "expiresAt",
  "token",
] as const;

function leaseOf(raw: unknown, binding: string): CodehostLease | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).some((k) => !(LEASE_KEYS as readonly string[]).includes(k))) return undefined;
  const strings = [
    "connection",
    "repo",
    "installation",
    "host",
    "apiBase",
    "issuedAt",
    "expiresAt",
    "token",
  ];
  if (strings.some((k) => typeof r[k] !== "string" || r[k] === "")) return undefined;
  if (r["v"] !== 1 || r["binding"] !== binding) return undefined;
  if (!Number.isSafeInteger(r["repoId"]) || (r["repoId"] as number) < 1) return undefined;
  if (Number.isNaN(Date.parse(r["expiresAt"] as string))) return undefined;
  const permissions = r["permissions"];
  if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
    return undefined;
  }
  for (const level of Object.values(permissions)) {
    if (level !== "read" && level !== "write") return undefined;
  }
  return r as unknown as CodehostLease;
}

/** A lease, as the harness's directory holds it. Reads only; never follows a link. */
export type LeaseRead =
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly lease: CodehostLease }
  | { readonly state: "unreadable"; readonly reason: string };

/**
 * Read `binding`'s lease under `harnessDir`. The file must sit inside the harness's real
 * directory, be a regular file (a link is refused) and parse as a lease for this binding.
 */
export function readLease(harnessDir: string, binding: string): LeaseRead {
  let rel: string;
  try {
    rel = leasePathOf(binding);
  } catch (err) {
    return { state: "unreadable", reason: (err as Error).message };
  }
  let root: string;
  try {
    root = realpathSync(harnessDir);
  } catch {
    return { state: "absent" };
  }
  const path = join(root, rel);
  let parent: string;
  try {
    parent = realpathSync(join(root, LEASE_DIR));
  } catch {
    return { state: "absent" };
  }
  const inside = relative(root, parent);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    return { state: "unreadable", reason: "The lease directory is outside the harness." };
  }
  try {
    if (!lstatSync(path).isFile()) return { state: "unreadable", reason: "A lease is a file." };
  } catch {
    return { state: "absent" };
  }
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return { state: "unreadable", reason: "The lease could not be opened." };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > LEASE_MAX_BYTES) {
      return { state: "unreadable", reason: "A lease is a small file." };
    }
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    const lease = leaseOf(JSON.parse(buf.subarray(0, got).toString("utf8")), binding);
    return lease === undefined
      ? { state: "unreadable", reason: "The lease is not one this version reads." }
      : { state: "present", lease };
  } catch {
    return { state: "unreadable", reason: "The lease is not one this version reads." };
  } finally {
    closeSync(fd);
  }
}

/** A lease this close to its end is treated as ended: a request must finish inside it. */
const LEASE_MARGIN_MS = 60_000;

/**
 * One word of a command a message prints, so that the line runs as it reads when it is
 * pasted: as it is, or quoted when it holds anything a shell reads for itself (a space in a
 * folder's or an app's name).
 *
 * First consumers: {@link refreshVerb}, control-service's refusals that name a folder, and
 * the command line's remote twin.
 */
export function shellWord(value: string, platform: string = process.platform): string {
  if (platform === "win32") {
    return /^[\w@+=:,.\\/-]+$/.test(value) ? value : `"${value.replaceAll('"', '\\"')}"`;
  }
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** The command that mints a fresh lease for the harness in `harnessDir`. */
export function refreshVerb(harnessDir: string): string {
  return `crewhaus github refresh --harness ${shellWord(harnessDir)}`;
}

function levelMeets(held: LeaseLevel | undefined, wanted: LeaseLevel): boolean {
  return held === "write" || (held === "read" && wanted === "read");
}

/**
 * Why `binding` has no GitHub access to lend, in the words every surface uses: it was never
 * issued, its file cannot be read, or it ran out. `undefined` while it stands.
 */
export function leaseProblem(
  read: LeaseRead,
  now: number,
): { readonly why: "absent" | "unreadable" | "expired"; readonly says: string } | undefined {
  if (read.state === "absent") return { why: "absent", says: "has not been issued yet" };
  if (read.state === "unreadable") {
    return { why: "unreadable", says: `could not be read: ${read.reason.replace(/\.$/, "")}` };
  }
  return Date.parse(read.lease.expiresAt) - LEASE_MARGIN_MS <= now
    ? { why: "expired", says: "expired" }
    : undefined;
}

/** The permissions binding a repository for proposals adds to what a read binding holds. */
const PROPOSE_ADDS: ReadonlySet<string> = new Set(["contents:write", "pull_requests:write"]);

/**
 * A provider over `binding`'s lease. It reads the lease on each query and answers its
 * token only for the lease's own repository and server ({@link serverHolds}), while it
 * lasts, and when it holds every permission in `needs`. Every refusal comes before any
 * request.
 */
export function leaseCredentialProvider(opts: {
  readonly harnessDir: string;
  readonly binding: string;
  readonly needs?: readonly CodehostNeed[];
  readonly now?: () => number;
}): CredentialProvider {
  return async (query) => {
    const read = readLease(opts.harnessDir, opts.binding);
    const now = (opts.now ?? Date.now)();
    const problem = leaseProblem(read, now);
    if (problem !== undefined || read.state !== "present") {
      return {
        ok: false,
        code: "credential_unavailable",
        why: problem?.why ?? "absent",
        message: `GitHub access for ${opts.binding} ${problem?.says ?? "has not been issued yet"}. Run: ${refreshVerb(opts.harnessDir)}`,
      };
    }
    const lease = read.lease;
    if (lease.repo.toLowerCase() !== query.repo.toLowerCase()) {
      return {
        ok: false,
        code: "credential_unavailable",
        why: "repository_not_granted",
        message: `${opts.binding}'s GitHub access is for ${lease.repo} only.`,
      };
    }
    if (!serverHolds(lease.apiBase, query.origins)) {
      return {
        ok: false,
        code: "credential_unavailable",
        why: "other_server",
        message: `${opts.binding}'s GitHub access is for ${lease.host} only.`,
      };
    }
    for (const need of opts.needs ?? []) {
      const [permission, level] = need.split(":") as [string, LeaseLevel];
      if (!levelMeets(lease.permissions[permission], level)) {
        return {
          ok: false,
          code: "credential_unavailable",
          why: "permission_missing",
          message: `This needs ${permission}: ${level}, which ${opts.binding}'s access does not include.${
            PROPOSE_ADDS.has(need)
              ? ` If it is bound to read, bind it for proposals: crewhaus repo bind ${opts.binding} ${lease.connection} --scope propose`
              : ""
          }`,
        };
      }
    }
    return { ok: true, token: lease.token, expiresAt: lease.expiresAt };
  };
}

/** What each codehost tool needs from a lease, and whether a call names its repository. */
export const OPERATION_NEEDS: Readonly<
  Record<string, { readonly needs: readonly CodehostNeed[]; readonly repoScoped: boolean }>
> = Object.freeze({
  PrList: { needs: ["pull_requests:read"], repoScoped: true },
  PrGet: { needs: ["pull_requests:read", "checks:read"], repoScoped: true },
  PrFiles: { needs: ["pull_requests:read"], repoScoped: true },
  PrComments: { needs: ["pull_requests:read"], repoScoped: true },
  PrReviews: { needs: ["pull_requests:read"], repoScoped: true },
  IssueList: { needs: ["issues:read"], repoScoped: true },
  IssueGet: { needs: ["issues:read"], repoScoped: true },
  CheckRuns: { needs: ["checks:read"], repoScoped: true },
  WorkflowRuns: { needs: ["actions:read"], repoScoped: true },
  WorkflowRunLogs: { needs: ["actions:read"], repoScoped: true },
  ReleaseList: { needs: ["contents:read"], repoScoped: true },
  ReleaseGet: { needs: ["contents:read"], repoScoped: true },
  RepoGet: { needs: ["metadata:read"], repoScoped: true },
  CompareRefs: { needs: ["contents:read"], repoScoped: true },
  SearchCode: { needs: ["contents:read"], repoScoped: true },
  SearchIssues: { needs: ["issues:read"], repoScoped: true },
  RateLimitStatus: { needs: ["metadata:read"], repoScoped: false },
  PrCreate: { needs: ["pull_requests:write"], repoScoped: true },
  PrUpdate: { needs: ["pull_requests:write"], repoScoped: true },
  PrComment: { needs: ["pull_requests:write"], repoScoped: true },
  PrReviewSubmit: { needs: ["pull_requests:write"], repoScoped: true },
  IssueCreate: { needs: ["issues:write"], repoScoped: true },
  IssueUpdate: { needs: ["issues:write"], repoScoped: true },
  IssueComment: { needs: ["issues:write"], repoScoped: true },
  ReleaseCreate: { needs: ["contents:write"], repoScoped: true },
  WorkflowRunRerun: { needs: ["actions:write"], repoScoped: true },
});
