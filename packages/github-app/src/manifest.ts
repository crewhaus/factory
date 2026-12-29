/**
 * The app Home registers: private, with a preset's permissions and no other, its callbacks
 * under Home's own address, and a webhook only when Home has a public address for GitHub.
 */
import type { GithubAccess } from "@crewhaus/control-contract";
import { maskCredentialTokens } from "@crewhaus/spec-patch";
import {
  GITHUB_SERVER,
  codehostServerOf,
  githubApiBaseOf,
} from "@crewhaus/tool-codehost/credentials";

export type PermissionLevel = "read" | "write";
export type Permissions = Readonly<Record<string, PermissionLevel>>;

const READ: Permissions = Object.freeze({
  metadata: "read",
  contents: "read",
  issues: "read",
  pull_requests: "read",
  checks: "read",
  actions: "read",
});

/** What each access asks GitHub for. Nothing else is ever asked: no administration, workflows or secrets. */
export const PRESETS: Readonly<Record<GithubAccess, Permissions>> = Object.freeze({
  read: READ,
  propose: Object.freeze({ ...READ, contents: "write", pull_requests: "write" }),
});

/** A preset's permissions, with `issues: write` when harnesses may comment on issues. */
export function presetPermissions(access: GithubAccess, issuesWrite: boolean): Permissions {
  return issuesWrite ? { ...PRESETS[access], issues: "write" } : PRESETS[access];
}

/** The events an app with a public address subscribes to. */
export const DEFAULT_EVENTS = Object.freeze([
  "issues",
  "issue_comment",
  "pull_request",
  "check_suite",
  "installation_target",
]);

/** A GitHub server's web and API bases. */
export type GithubServer = { readonly web: string; readonly api: string };

/** The API base of the GitHub server at `host` (`githubApiBaseOf`). */
export function apiBaseOf(host: string): string {
  return githubApiBaseOf(host);
}

/**
 * What a hosted repository's connection is found by: `owner/name` on github.com, and its
 * server's API origin before it anywhere else, so one name on two servers is two
 * repositories, and one server named by either of its origins is one.
 */
export function repositorySubject(repo: string, api?: string): string {
  const server = api === undefined ? GITHUB_SERVER : codehostServerOf(api);
  if (server === undefined) throw new Error("A GitHub server is named by a URL.");
  return server.api === GITHUB_SERVER.api ? repo : `${server.api}/${repo}`;
}

/** The web and API bases of `host`. */
export function serverOf(host: string): GithubServer {
  return { web: `https://${host}`, api: apiBaseOf(host) };
}

/** The server a Home's ports name for `host`; GitHub's own or an Enterprise Server's by default. */
export function serverFor(
  home: { readonly ports: { readonly serverFor?: (host: string) => GithubServer } },
  host: string,
): GithubServer {
  return home.ports.serverFor?.(host) ?? serverOf(host);
}

/** Where the manifest form posts: the account's or the organization's new-app page. */
export function formTarget(opts: { readonly org?: string; readonly host: string }): string {
  const web = `https://${opts.host}`;
  return opts.org === undefined
    ? `${web}/settings/apps/new`
    : `${web}/organizations/${encodeURIComponent(opts.org)}/settings/apps/new`;
}

export type AppManifest = {
  readonly name: string;
  readonly url: string;
  readonly public: false;
  readonly redirect_url: string;
  readonly setup_url: string;
  readonly setup_on_update: false;
  readonly callback_urls: readonly string[];
  readonly request_oauth_on_install: false;
  readonly default_permissions: Permissions;
  readonly hook_attributes?: { readonly url: string; readonly active: true };
  readonly default_events?: readonly string[];
};

/**
 * The longest name Home proposes for an app. GitHub takes 34 characters; its slug is as long
 * as the name, and an address is answered whole only while each part of it is shorter than
 * {@link ADDRESS_PART_MAX}.
 */
export const APP_NAME_MAX = 31;

/** A part of an address this long reads as a credential, so Home's answers cover it. */
const ADDRESS_PART_MAX = 32;

/** The manifest for one app. `homeOrigin` is Home's own address, where GitHub sends people back. */
export function buildManifest(opts: {
  readonly name: string;
  readonly access: GithubAccess;
  readonly issuesWrite: boolean;
  readonly homeOrigin: string;
  readonly publicUrl?: string;
  readonly con: string;
}): AppManifest {
  const home = new URL(opts.homeOrigin).origin;
  const base = {
    name: opts.name.slice(0, APP_NAME_MAX),
    url: home,
    public: false as const,
    redirect_url: `${home}/oauth/github/manifest`,
    setup_url: `${home}/oauth/github/setup`,
    // GitHub sends a person here only from a flow Home started: Home reads a later change of
    // the app's repositories by itself.
    setup_on_update: false as const,
    callback_urls: [`${home}/oauth/github/user`],
    request_oauth_on_install: false as const,
    default_permissions: presetPermissions(opts.access, opts.issuesWrite),
  };
  if (opts.publicUrl === undefined) return base;
  const pub = new URL(opts.publicUrl).origin;
  return {
    ...base,
    hook_attributes: { url: `${pub}/hooks/github/${opts.con}`, active: true },
    default_events: DEFAULT_EVENTS,
  };
}

/**
 * The app's settings page on GitHub, or `undefined` when Home's answers would cover any part
 * of its address, for its length or because it reads as a credential: an address with a part
 * covered leads nowhere.
 */
export function appSettingsUrl(opts: {
  readonly host: string;
  readonly slug: string;
  readonly org?: string;
}): string | undefined {
  if ([opts.slug, opts.org ?? ""].some((part) => part.length >= ADDRESS_PART_MAX)) return undefined;
  const web = `https://${opts.host}`;
  const url =
    opts.org === undefined
      ? `${web}/settings/apps/${opts.slug}`
      : `${web}/organizations/${encodeURIComponent(opts.org)}/settings/apps/${opts.slug}`;
  return maskCredentialTokens(url) === url ? url : undefined;
}

/**
 * An installation's settings page on GitHub, where its account's owner accepts permissions
 * and picks repositories; `undefined` under the rule of {@link appSettingsUrl}.
 */
export function installationSettingsUrl(opts: {
  readonly host: string;
  readonly installationId: number;
  readonly org?: string;
}): string | undefined {
  if ((opts.org ?? "").length >= ADDRESS_PART_MAX) return undefined;
  const web = `https://${opts.host}`;
  const at = `settings/installations/${opts.installationId}`;
  const url =
    opts.org === undefined
      ? `${web}/${at}`
      : `${web}/organizations/${encodeURIComponent(opts.org)}/${at}`;
  return maskCredentialTokens(url) === url ? url : undefined;
}

/**
 * What an app asks for and an installation does not hold, each `<permission>:<level>`: its
 * owner has not accepted it yet. A `write` covers a `read`.
 */
export function lackingPermissions(
  asked: Permissions,
  held: Readonly<Partial<Record<string, string>>>,
): readonly string[] {
  return Object.entries(asked)
    .filter(([key, level]) => held[key] !== level && held[key] !== "write")
    .map(([key, level]) => `${key}:${level}`);
}

/** Where a person picks the repositories an app may reach. */
export function installUrl(opts: { readonly host: string; readonly slug: string }): string {
  return `https://${opts.host}/apps/${opts.slug}/installations/new`;
}
