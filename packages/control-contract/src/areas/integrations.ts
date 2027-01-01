/**
 * The integrations area: what outside code may see of Home, granted by its owner.
 * Static data, like every area module.
 *
 * Plugins (#522): a plugin's manifest asks for panes, event families, reads,
 * origins and host tools; the owner grants some of them on some harnesses; Home
 * serves the intersection of the live grant and what the current manifest asks.
 * A grant is a `pluginGrant` object in Home's own ledger, never a spec field.
 *
 * Later integrations append their own rows to each list below, after the plugin
 * rows, and leave these alone.
 */
import type { CommandReceipt } from "../commands.js";
import { GITHUB_COMMAND_KINDS, GITHUB_OPERATIONS } from "../operations/github.js";
import { PLUGIN_OPERATIONS } from "../operations/plugins.js";
import { deepFreeze } from "../util.js";
import type { AreaModule } from "./types.js";

/**
 * A plugin's name: the manifest name grammar (plugin-sdk's
 * `PLUGIN_NAME_PATTERN`, copied: this package has no dependencies; a test in
 * apps/cli holds the two equal).
 */
export const PLUGIN_NAME_RE = /^[a-z][a-z0-9-]{1,62}[a-z0-9]$/;

/** Event families a plugin may be granted (plugin-sdk's `PLUGIN_INTEGRATION_EVENT_FAMILIES`). */
export const PLUGIN_EVENT_FAMILIES = deepFreeze([
  "run",
  "decision",
  "deployment",
  "harness",
] as const);

export type PluginEventFamily = (typeof PLUGIN_EVENT_FAMILIES)[number];

/** What a plugin may be granted to read (plugin-sdk's `PLUGIN_INTEGRATION_READS`). */
export const PLUGIN_READS = deepFreeze([
  "run.lifecycle",
  "run.trace",
  "decisions",
  "costs",
] as const);

export type PluginRead = (typeof PLUGIN_READS)[number];

/** A plugin's standing with the owner, as a review reads it. Never stored: computed at read time. */
export const PLUGIN_REVIEW_STATES = deepFreeze([
  "waiting",
  "allowed",
  "asks-for-more",
  "revoked",
] as const);

export type PluginReviewState = (typeof PLUGIN_REVIEW_STATES)[number];

/** The most entries one granted list holds. */
export const PLUGIN_GRANT_LIST_MAX = 64;

/** What a plugin asks for, or what a grant allows, field by field. */
export type PluginGrantSet = {
  readonly harnesses: readonly string[] | "all";
  readonly panes: readonly string[];
  readonly events: readonly string[];
  readonly reads: readonly string[];
  readonly net: readonly string[];
  readonly tools: readonly string[];
};

export type PluginGrantRequest = {
  readonly harnesses: readonly string[] | "all";
  readonly panes: readonly string[];
  readonly events: readonly PluginEventFamily[];
  readonly reads: readonly PluginRead[];
  readonly net: readonly string[];
  readonly tools: readonly string[];
  /** The live grant's generation the caller read. Absent: there is no live grant. */
  readonly expect?: number;
};

export type PluginReview = {
  readonly plugin: string;
  readonly version: string;
  readonly entrypointDigest: string | null;
  readonly signed: boolean;
  /** The crewhaus versions the plugin says it runs on. */
  readonly crewhausRange: string | null;
  readonly state: PluginReviewState;
  /** No grant yet, and a manifest with no integration section. */
  readonly legacy: boolean;
  readonly asks: PluginGrantSet;
  readonly granted: PluginGrantSet | null;
  readonly served: PluginGrantSet;
  /** The live grant's generation, or null when there is none. */
  readonly gen: number | null;
  /** The environment variables the plugin says it reads. Names only. */
  readonly envNames: readonly string[];
  readonly verb: string;
};

// ---------------------------------------------------------------------------
// GitHub, through a GitHub App each Home registers (#522, #515, #514, #513; module
// brief 338). Apps, installations and the repositories they back are connections
// (creation's `connection` machine); a harness reaches a repository with a token Home
// mints for it, which lasts at most an hour.
// ---------------------------------------------------------------------------

/** What harnesses may do through an app: read, or also open pull requests. */
export const GITHUB_ACCESS = deepFreeze(["read", "propose"] as const);
export type GithubAccess = (typeof GITHUB_ACCESS)[number];

/** Whose repositories an app reaches: the owner's own account, or an organization's. */
export const GITHUB_ACCOUNTS = deepFreeze(["personal", "organization"] as const);
export type GithubAccount = (typeof GITHUB_ACCOUNTS)[number];

/** The GitHub permission keys an app may ask for. Closed: nothing else is ever asked. */
export const GITHUB_PERMISSION_KEYS = deepFreeze([
  "metadata",
  "contents",
  "issues",
  "pull_requests",
  "checks",
  "actions",
] as const);
export type GithubPermissionKey = (typeof GITHUB_PERMISSION_KEYS)[number];

/** A GitHub login or organization name. */
export const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** A GitHub Enterprise Server host name, with an optional port. */
export const GITHUB_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::[0-9]{1,5})?$/;

/** `github.apps.start`: the app's owner, where it lives, and what harnesses may do. */
export type GithubAppStartRequest = {
  readonly account: GithubAccount;
  /** The organization, when `account` is `organization`. */
  readonly org?: string;
  /** A GitHub Enterprise Server host; absent for github.com. */
  readonly host?: string;
  readonly access: GithubAccess;
  readonly issuesWrite: boolean;
};

/**
 * `github.apps.start`: the app's connection, and the path on Home of the page that posts it
 * to GitHub. The page opens once, only in the browser that started it. A repeated request
 * is answered with its receipt alone.
 */
export type GithubAppStartAnswer = {
  readonly receipt: CommandReceipt;
  readonly connection: string;
  readonly formUrl: string;
};

/**
 * An answer that sends a browser to GitHub (`github.installations.start`,
 * `me.links.github.start`): a path on Home that opens once, only in the browser that started
 * it. A repeated request is answered with its receipt alone.
 */
export type GithubUrlAnswer = {
  readonly receipt: CommandReceipt;
  readonly url: string;
};

/** `github.apps.replaceKey`: a new private key for the app, written to Home's secret store only. */
export type GithubReplaceKeyRequest = { readonly privateKey: string };

/** `github.disconnect`: the app's name, typed again. */
export type GithubDisconnectRequest = { readonly confirmName: string };

/** `me.links.github.start`: which app's sign-in links the account; the only one when absent. */
export type GithubLinkStartRequest = { readonly app?: string };

/** How a way back from GitHub ended: what the page reads to word and place its result. */
export const GITHUB_FLOW_OUTCOMES = deepFreeze([
  "app-created",
  "app-pending",
  "app-failed",
  "installed",
  "waiting",
  "install-failed",
  "linked",
  "already-linked",
  "link-failed",
] as const);
export type GithubFlowOutcome = (typeof GITHUB_FLOW_OUTCOMES)[number];

/** `github.status`: with `flow`, the result of one way back from GitHub too. */
export type GithubStatusQuery = {
  /** The `github.callback` receipt the way back ran under. */
  readonly flow?: string;
};

/**
 * What one way back from GitHub came to. Home holds it for an hour, in memory, and answers
 * it only to the person who started the flow.
 */
export type GithubFlowResult = {
  readonly ref: string;
  readonly outcome: GithubFlowOutcome;
  /** The app the flow was started from; null when it was started from none. */
  readonly connection: string | null;
  readonly heading: string;
  /** What to do next, in one or two sentences. */
  readonly next: string;
};

/** Which of an app's secrets Home holds. Booleans only: a value is never read back. */
export type GithubConfigured = {
  readonly pem: boolean;
  readonly webhook: boolean;
  readonly client: boolean;
};

/** One installation of an app, as `github.status` reads it. */
export type GithubInstallationView = {
  readonly connection: string;
  readonly state: string;
  /** The account it is installed on. */
  readonly account: string;
  readonly selection: "all" | "selected";
  readonly repositories: number;
  readonly permissions: Readonly<Record<string, string>>;
  /**
   * What the app asks for and this account has not granted, each `<permission>:<level>`.
   * Empty while it waits for approval.
   */
  readonly lacks: readonly string[];
  /** Where its owner accepts permissions and picks repositories on GitHub. */
  readonly settingsUrl: string | null;
};

/** One app, as `github.status` reads it. */
export type GithubAppView = {
  readonly connection: string;
  readonly state: string;
  readonly name: string;
  /** The GitHub server it is on; null when Home cannot read which. */
  readonly host: string | null;
  readonly account: string;
  readonly accountType: GithubAccount;
  readonly access: GithubAccess;
  readonly issuesWrite: boolean;
  /** How Home hears of changes: GitHub's webhooks, or a check every fifteen minutes. */
  readonly updates: "webhooks" | "polling";
  readonly configured: GithubConfigured;
  /** Where its owner manages the app on GitHub. */
  readonly settingsUrl: string | null;
  /** It was installed, and is on no account any more. */
  readonly uninstalled: boolean;
  /** GitHub created it and Home holds its key; Home finishes its record by itself. */
  readonly recording: boolean;
  readonly installations: readonly GithubInstallationView[];
};

/**
 * One harness's access to a repository an installation backs, as Home's own records have it.
 * What the harness's files say of it is only ever a `why` or a `note`.
 */
export type GithubBoundView = {
  readonly harness: string;
  readonly binding: string;
  readonly repo: string;
  /** Until when the access Home issued for it stands on GitHub; null when none does. */
  readonly leaseUntil: string | null;
  /** Why the harness cannot use it now: `absent`, `unreadable` or `expired`; null when it can. */
  readonly why: string | null;
  /** What Home's records and the harness's folder or files do not agree on; null for nothing. */
  readonly note: string | null;
  readonly verb: string | null;
};

/** The public address Home receives webhooks at, which Home asks every ten minutes. */
export type GithubWebhookAddress = {
  readonly url: string;
  /** Null until the first check, and when its record cannot be read. */
  readonly checkedAt: string | null;
  /**
   * Whether that check arrived at this Home's own listener and its answer came back. Null
   * until the first check, and once the last one is over half an hour old.
   */
  readonly reached: boolean | null;
};

/** `github.status`: apps, installations and the harnesses they reach. Reads only. */
export type GithubStatus = {
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
  /** Where the apps' keys are kept on this computer; null before any app. */
  readonly store: "keychain" | "file" | null;
  readonly apps: readonly GithubAppView[];
  readonly bound: readonly GithubBoundView[];
  /**
   * With no app connected, where `note` says how to connect one: why `bound` may not hold
   * every harness that still has access. With an app connected, `note` itself says it.
   */
  readonly boundNote?: string;
  readonly truncated: boolean;
  /**
   * Home's public address for webhooks and what its last check said; null while the owner's
   * settings name none.
   */
  readonly address: GithubWebhookAddress | null;
  /** Why Home cannot use what its owner's settings say of that address, when it cannot. */
  readonly addressNote?: string;
  /** The flow the query named; null when Home holds no result of it for this caller. */
  readonly flow?: GithubFlowResult | null;
};

const ULID = "ulid";

export const INTEGRATIONS_MODULE = {
  area: "integrations",
  operations: [
    // Plugins (#522).
    ...PLUGIN_OPERATIONS,
    // GitHub (#522, module brief 338).
    ...GITHUB_OPERATIONS,
  ],
  grammars: [
    // A plugin grant.
    { prefix: "pgt", grammar: ULID },
  ],
  refKinds: [],
  eventFamilies: [
    // On Home's stream, from the plugin grants ledger and the installed plugins.
    {
      family: "plugin",
      audience: "home.read",
      types: [
        { type: "plugin.installed", sensitivity: "internal" },
        { type: "plugin.granted", sensitivity: "internal" },
        { type: "plugin.revoked", sensitivity: "internal" },
        { type: "plugin.asks-for-more", sensitivity: "internal" },
      ],
    },
  ],
  machines: {
    // One grant's lifecycle. A grant after a revoke is a new object: the revoked
    // one stays as history.
    pluginGrant: {
      states: ["granted", "revoked"],
      entry: ["granted"],
      terminal: ["revoked"],
      transitions: { granted: ["granted", "revoked"], revoked: [] },
      recoveryOwner: { granted: "operator", revoked: "none" },
    },
  },
  commandKinds: [
    {
      id: "plugins.grant",
      permission: "home.settings.manage",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "plugins.revoke",
      permission: "home.settings.manage",
      idempotent: true,
      effect: "local",
      cliTwin: { argv: ["plugins", "revoke", "{plugin}"] },
    },
    ...GITHUB_COMMAND_KINDS,
    {
      id: "home.ingress.set",
      permission: "home.settings.manage",
      // Set again after the owner changed it, it would undo what they set since.
      idempotent: false,
      effect: "external",
      cliTwin: null,
      noRowReason: "Home never writes the owner's settings; crewhaus hangar expose submits this.",
    },
  ],
  permissions: [],
  // Whether a harness's build reaches GitHub through its installation's short-lived access.
  capabilityKeys: ["codehost.installation"],
} as const satisfies AreaModule;
