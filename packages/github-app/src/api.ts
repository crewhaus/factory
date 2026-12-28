/**
 * Home's own requests to the GitHub server the owner connected. Every URL's origin passes
 * `assertCodehostOrigin` first; redirects are refused, each request has a 30-second deadline
 * and each answer is read to at most 1 MiB. No answer's text reaches a model.
 *
 * What a request carries (an app's signed token, a client secret, a token Home issued) is for
 * that server alone: its certificate is always checked and nothing of the request is printed,
 * whatever the environment, or a `.env` file in the folder a command starts in, says about
 * either ({@link SEALED}). A server with a certificate of its own authority is trusted through
 * `NODE_EXTRA_CA_CERTS`, set in the shell.
 */
import { assertCodehostOrigin } from "@crewhaus/tool-codehost/credentials";
import type { GithubServer, Permissions } from "./manifest";

/** What a request is made with: injectable for tests, the global `fetch` otherwise. */
export type GithubPorts = {
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  /** Admit a loopback server (a fake in tests, a declared-private host). */
  readonly allowLoopback?: boolean;
  /**
   * The log of the head these ports are lent by. What Home's own files and locks answer goes
   * there whole; an answer or a receipt holds only what it comes to.
   */
  readonly onWarn?: (message: string) => void;
};

/** A request GitHub did not answer as asked. */
export class GithubApiError extends Error {
  override readonly name = "GithubApiError";
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** What each request settles for itself, whatever the environment says. */
const SEALED = { tls: { rejectUnauthorized: true }, verbose: false } as const;

const TIMEOUT_MS = 30_000;
const BODY_MAX = 1024 * 1024;

async function boundedText(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > BODY_MAX) {
      await reader.cancel();
      throw new GithubApiError("GitHub's answer was larger than expected.", res.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One request; answers the parsed JSON body (or `null` for an empty one) and the status. */
export async function githubRequest(
  ports: GithubPorts,
  base: string,
  path: string,
  init: {
    readonly method?: string;
    readonly auth?: string;
    readonly body?: unknown;
    readonly accept?: string;
  } = {},
): Promise<{ readonly status: number; readonly body: unknown }> {
  const url = new URL(`${base.replace(/\/+$/, "")}${path}`);
  await assertCodehostOrigin(url.origin, { allowLoopback: ports.allowLoopback === true });
  const headers: Record<string, string> = {
    accept: init.accept ?? "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "crewhaus-home",
  };
  if (init.auth !== undefined) headers["authorization"] = init.auth;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await (ports.fetch ?? fetch)(url.toString(), {
    method: init.method ?? "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    ...SEALED,
  } as RequestInit);
  if (res.status >= 300 && res.status < 400) {
    throw new GithubApiError("GitHub answered with a redirect, which is not followed.", res.status);
  }
  const text = await boundedText(res);
  let body: unknown = null;
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: res.status, body };
}

function expect2xx(
  answer: { status: number; body: unknown },
  what: string,
): Record<string, unknown> {
  if (answer.status < 200 || answer.status >= 300) {
    throw new GithubApiError(`GitHub refused ${what} (${answer.status}).`, answer.status);
  }
  return (answer.body ?? {}) as Record<string, unknown>;
}

const bearer = (token: string) => `Bearer ${token}`;

/** What a manifest conversion answers: the app, and its key and secrets (store them first). */
export type ConvertedApp = {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly owner: { readonly login: string; readonly id: number; readonly type: string };
  readonly pem: string;
  readonly webhookSecret: string | null;
  readonly clientId: string;
  readonly clientSecret: string;
};

/** Exchange the manifest flow's single-use code for the app. */
export async function convertManifest(
  ports: GithubPorts,
  server: GithubServer,
  code: string,
): Promise<ConvertedApp> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code))
    throw new GithubApiError("The code is not GitHub's.", 400);
  const b = expect2xx(
    await githubRequest(ports, server.api, `/app-manifests/${code}/conversions`, {
      method: "POST",
    }),
    "the app's creation",
  );
  const owner = (b["owner"] ?? {}) as Record<string, unknown>;
  if (
    typeof b["id"] !== "number" ||
    typeof b["slug"] !== "string" ||
    typeof b["pem"] !== "string" ||
    typeof b["client_id"] !== "string" ||
    typeof b["client_secret"] !== "string" ||
    typeof owner["login"] !== "string" ||
    typeof owner["id"] !== "number"
  ) {
    throw new GithubApiError("GitHub's answer did not describe an app.", 502);
  }
  return {
    id: b["id"],
    slug: b["slug"],
    name: typeof b["name"] === "string" ? b["name"] : b["slug"],
    owner: { login: owner["login"], id: owner["id"], type: String(owner["type"] ?? "User") },
    pem: b["pem"],
    webhookSecret: typeof b["webhook_secret"] === "string" ? b["webhook_secret"] : null,
    clientId: b["client_id"],
    clientSecret: b["client_secret"],
  };
}

/** One installation of an app, as GitHub lists it. */
export type InstallationInfo = {
  readonly id: number;
  readonly account: { readonly login: string; readonly id: number; readonly type: string };
  readonly permissions: Permissions;
  readonly selection: "all" | "selected";
  readonly suspended: boolean;
};

function installationOf(raw: unknown): InstallationInfo | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const account = (r["account"] ?? {}) as Record<string, unknown>;
  if (typeof r["id"] !== "number" || typeof account["login"] !== "string") return undefined;
  const permissions: Record<string, "read" | "write"> = {};
  for (const [k, v] of Object.entries((r["permissions"] ?? {}) as Record<string, unknown>)) {
    if (v === "read" || v === "write") permissions[k] = v;
  }
  return {
    id: r["id"],
    account: {
      login: account["login"],
      id: typeof account["id"] === "number" ? account["id"] : 0,
      type: String(account["type"] ?? "User"),
    },
    permissions,
    selection: r["repository_selection"] === "all" ? "all" : "selected",
    suspended: r["suspended_at"] !== null && r["suspended_at"] !== undefined,
  };
}

/** The rows of a list GitHub pages, 100 to a page, and how many pages of one are read. */
const PAGE = 100;
const PAGES = 10;

/** The most rows Home reads of any one list. */
export const LIST_LIMIT = PAGE * PAGES;

/** What a list answered. `cut`: GitHub lists more than Home read. */
export type Listed<T> = { readonly items: readonly T[]; readonly cut: boolean };

/**
 * Read a list page by page, to {@link LIST_LIMIT} rows. It is whole once a page comes short,
 * or the rows read reach the total GitHub gives; anything else is `cut`. A row that a list
 * changing between two pages gives twice is read once, and counts once.
 */
async function pagesOf<T extends { readonly id: number }>(
  page: (query: string) => Promise<{ readonly rows: readonly unknown[]; readonly total?: number }>,
  itemOf: (row: unknown) => T | undefined,
): Promise<Listed<T>> {
  const items = new Map<number, T>();
  let read = 0;
  for (let n = 1; n <= PAGES; n += 1) {
    const { rows, total } = await page(`per_page=${PAGE}&page=${n}`);
    for (const row of rows) {
      const item = itemOf(row);
      if (item !== undefined && items.has(item.id)) continue;
      read += 1;
      if (item !== undefined) items.set(item.id, item);
    }
    if (total !== undefined ? read >= total : rows.length < PAGE) {
      return { items: [...items.values()], cut: false };
    }
    if (rows.length === 0) break;
  }
  return { items: [...items.values()], cut: true };
}

/** The installations of the app the JWT is for. */
export async function listInstallations(
  ports: GithubPorts,
  server: GithubServer,
  jwt: string,
): Promise<Listed<InstallationInfo>> {
  return pagesOf(async (query) => {
    const answer = await githubRequest(ports, server.api, `/app/installations?${query}`, {
      auth: bearer(jwt),
    });
    if (answer.status < 200 || answer.status >= 300 || !Array.isArray(answer.body)) {
      throw new GithubApiError(
        `GitHub refused the installations list (${answer.status}).`,
        answer.status,
      );
    }
    return { rows: answer.body };
  }, installationOf);
}

/** The homepage of the app the JWT is for: Home's own address, as the manifest gave it. */
export async function getAppHomepage(
  ports: GithubPorts,
  server: GithubServer,
  jwt: string,
): Promise<string | undefined> {
  const app = expect2xx(
    await githubRequest(ports, server.api, "/app", { auth: bearer(jwt) }),
    "the app",
  );
  return typeof app["external_url"] === "string" ? app["external_url"] : undefined;
}

/** One installation, or `undefined` when GitHub does not have it. */
export async function getInstallation(
  ports: GithubPorts,
  server: GithubServer,
  jwt: string,
  id: number,
): Promise<InstallationInfo | undefined> {
  const answer = await githubRequest(ports, server.api, `/app/installations/${id}`, {
    auth: bearer(jwt),
  });
  if (answer.status === 404) return undefined;
  return installationOf(expect2xx(answer, "the installation"));
}

/** A repository an installation reaches. */
export type InstalledRepository = { readonly id: number; readonly fullName: string };

function repositoryOf(raw: unknown): InstalledRepository | undefined {
  const row = (raw ?? {}) as Record<string, unknown>;
  return typeof row["id"] === "number" && typeof row["full_name"] === "string"
    ? { id: row["id"], fullName: row["full_name"] }
    : undefined;
}

/** The repositories an installation token reaches. */
export async function listInstallationRepositories(
  ports: GithubPorts,
  server: GithubServer,
  token: string,
): Promise<Listed<InstalledRepository>> {
  return pagesOf(async (query) => {
    const b = expect2xx(
      await githubRequest(ports, server.api, `/installation/repositories?${query}`, {
        auth: bearer(token),
      }),
      "the repositories list",
    );
    const total = b["total_count"];
    return {
      rows: Array.isArray(b["repositories"]) ? b["repositories"] : [],
      ...(typeof total === "number" ? { total } : {}),
    };
  }, repositoryOf);
}

/** A minted installation token. */
export type MintedToken = {
  readonly token: string;
  readonly expiresAt: string;
  readonly permissions: Permissions;
};

/** Mint a token for `installationId`, narrowed to `repositoryIds` and `permissions` when given. */
export async function mintInstallationToken(
  ports: GithubPorts,
  server: GithubServer,
  jwt: string,
  opts: {
    readonly installationId: number;
    readonly repositoryIds?: readonly number[];
    readonly permissions?: Permissions;
  },
): Promise<MintedToken> {
  const b = expect2xx(
    await githubRequest(
      ports,
      server.api,
      `/app/installations/${opts.installationId}/access_tokens`,
      {
        method: "POST",
        auth: bearer(jwt),
        body: {
          ...(opts.repositoryIds !== undefined ? { repository_ids: opts.repositoryIds } : {}),
          ...(opts.permissions !== undefined ? { permissions: opts.permissions } : {}),
        },
      },
    ),
    "a token",
  );
  if (typeof b["token"] !== "string" || typeof b["expires_at"] !== "string") {
    throw new GithubApiError("GitHub's answer did not carry a token.", 502);
  }
  const permissions: Record<string, "read" | "write"> = {};
  for (const [k, v] of Object.entries((b["permissions"] ?? {}) as Record<string, unknown>)) {
    if (v === "read" || v === "write") permissions[k] = v;
  }
  return { token: b["token"], expiresAt: b["expires_at"], permissions };
}

/** Revoke an installation token. `true` when GitHub confirmed it. */
export async function revokeInstallationToken(
  ports: GithubPorts,
  server: GithubServer,
  token: string,
): Promise<boolean> {
  try {
    const answer = await githubRequest(ports, server.api, "/installation/token", {
      method: "DELETE",
      auth: bearer(token),
    });
    return answer.status === 204 || answer.status === 401;
  } catch {
    return false;
  }
}

/** Exchange a sign-in code for a user token, with the app's client id and secret. */
export async function exchangeUserCode(
  ports: GithubPorts,
  server: GithubServer,
  opts: { readonly clientId: string; readonly clientSecret: string; readonly code: string },
): Promise<string> {
  const b = expect2xx(
    await githubRequest(ports, server.web, "/login/oauth/access_token", {
      method: "POST",
      accept: "application/json",
      body: { client_id: opts.clientId, client_secret: opts.clientSecret, code: opts.code },
    }),
    "the sign-in",
  );
  if (typeof b["access_token"] !== "string")
    throw new GithubApiError("GitHub did not sign the person in.", 401);
  return b["access_token"];
}

/** The signed-in person's GitHub id and login. */
export async function getUser(
  ports: GithubPorts,
  server: GithubServer,
  token: string,
): Promise<{ readonly id: number; readonly login: string }> {
  const b = expect2xx(
    await githubRequest(ports, server.api, "/user", { auth: bearer(token) }),
    "the person's account",
  );
  if (typeof b["id"] !== "number" || typeof b["login"] !== "string") {
    throw new GithubApiError("GitHub's answer did not describe an account.", 502);
  }
  return { id: b["id"], login: b["login"] };
}

/** Revoke a user token at once. `true` when GitHub confirmed it. */
export async function revokeUserToken(
  ports: GithubPorts,
  server: GithubServer,
  opts: { readonly clientId: string; readonly clientSecret: string; readonly token: string },
): Promise<boolean> {
  try {
    const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64");
    const answer = await githubRequest(
      ports,
      server.api,
      `/applications/${encodeURIComponent(opts.clientId)}/token`,
      { method: "DELETE", auth: `Basic ${basic}`, body: { access_token: opts.token } },
    );
    return answer.status === 204;
  } catch {
    return false;
  }
}
