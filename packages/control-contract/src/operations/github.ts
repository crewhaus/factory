/**
 * The GitHub rows of the integrations area (#522, module brief 338): an app per account or
 * organization, its installations, and the short-lived access a harness gets. Data only.
 */
import { READ, WORKSPACE_COMMAND } from "./shared.js";

const GITHUB = "/api/v1/connections/github";
const APP = `${GITHUB}/apps/{con}`;

const OWNER_TEXT = {
  none: true,
  reason:
    "Checked against a closed grammar and sent to GitHub or stored as a record; no model reads it.",
} as const;

/** Why replacing a key has no twin: a key never goes in a command line. */
export const GITHUB_KEY_NO_TWIN = "Upload the key in Home; a key never goes in argv.";

/** Why linking has no twin: GitHub signs the person in, in a browser. */
export const GITHUB_LINK_NO_TWIN = "Linking needs a browser sign-in to GitHub.";

/** Why creating the app has no twin: GitHub asks a person to confirm it, in a browser. */
export const GITHUB_CREATE_NO_TWIN = "Creating the app needs a browser sign-in to GitHub.";

/** Why installing has no twin: a person picks the repositories on GitHub, in a browser. */
export const GITHUB_INSTALL_NO_TWIN =
  "Picking the app's repositories needs a browser sign-in to GitHub.";

export const GITHUB_TWINS = {
  status: { argv: ["github", "status"] },
  sync: { argv: ["github", "sync", "{con}"] },
  refresh: { argv: ["github", "refresh", "--harness", "{hrn}"] },
  disconnect: { argv: ["github", "disconnect", "{con}", "--confirm", "{appName}"] },
} as const;

export const GITHUB_OPERATIONS = [
  {
    ...READ,
    id: "github.status",
    method: "GET",
    path: GITHUB,
    permission: "home.read",
    request: "noBody",
    response: "githubStatus",
    cliTwin: GITHUB_TWINS.status,
    qualifiers: [],
  },
  {
    ...WORKSPACE_COMMAND,
    id: "github.apps.start",
    method: "POST",
    path: `${GITHUB}/apps`,
    permission: "home.settings.manage",
    request: "githubAppStartRequest",
    response: "githubAppStartAnswer",
    cliTwin: null,
    noTwinReason: GITHUB_CREATE_NO_TWIN,
    qualifiers: ["human-only"],
    modelBound: { org: OWNER_TEXT, host: OWNER_TEXT },
  },
  {
    ...WORKSPACE_COMMAND,
    id: "github.installations.start",
    method: "POST",
    path: `${APP}/installations`,
    permission: "home.settings.manage",
    request: "emptyRequest",
    response: "githubUrlAnswer",
    cliTwin: null,
    noTwinReason: GITHUB_INSTALL_NO_TWIN,
    qualifiers: ["human-only"],
  },
  {
    ...WORKSPACE_COMMAND,
    // It reaches GitHub: every caller names its attempt.
    idempotency: "required",
    id: "github.installations.sync",
    method: "POST",
    path: `${GITHUB}/installations/{con}/sync`,
    permission: "home.registry.manage",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: GITHUB_TWINS.sync,
    qualifiers: [],
  },
  {
    receipt: "harness",
    // It mints on GitHub: every caller names its attempt.
    idempotency: "required",
    id: "github.leases.refresh",
    method: "POST",
    path: "/api/v1/harnesses/{h}/github/refresh",
    permission: "h.connection.manage",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: GITHUB_TWINS.refresh,
    qualifiers: [],
  },
  {
    ...WORKSPACE_COMMAND,
    id: "github.apps.key.replace",
    method: "POST",
    path: `${APP}/key`,
    permission: "home.settings.manage",
    request: "githubReplaceKeyRequest",
    response: "projectCommandAnswer",
    cliTwin: null,
    noTwinReason: GITHUB_KEY_NO_TWIN,
    qualifiers: ["human-only"],
    secretFields: ["privateKey"],
    modelBound: {
      privateKey: {
        none: true,
        reason: "A key, checked and stored in Home's secret store; no model reads it.",
      },
    },
  },
  {
    ...WORKSPACE_COMMAND,
    // It reaches GitHub: every caller names its attempt.
    idempotency: "required",
    id: "github.disconnect",
    method: "POST",
    path: `${APP}/disconnect`,
    permission: "home.settings.manage",
    request: "githubDisconnectRequest",
    response: "projectCommandAnswer",
    cliTwin: GITHUB_TWINS.disconnect,
    qualifiers: ["human-only"],
    modelBound: { confirmName: OWNER_TEXT },
  },
  {
    ...WORKSPACE_COMMAND,
    id: "me.links.github.start",
    method: "POST",
    path: "/api/v1/me/links/github",
    permission: "self.preferences",
    request: "githubLinkStartRequest",
    response: "githubUrlAnswer",
    cliTwin: null,
    noTwinReason: GITHUB_LINK_NO_TWIN,
    qualifiers: ["self", "human-only"],
  },
] as const;

export const GITHUB_COMMAND_KINDS = [
  {
    id: "github.apps.start",
    permission: "home.settings.manage",
    idempotent: true,
    effect: "local",
    cliTwin: null,
  },
  {
    id: "github.installations.start",
    permission: "home.settings.manage",
    idempotent: true,
    effect: "local",
    cliTwin: null,
  },
  {
    id: "github.installations.sync",
    permission: "home.registry.manage",
    // It reads GitHub: the reconciler reads the connection log first.
    idempotent: false,
    effect: "external",
    cliTwin: GITHUB_TWINS.sync,
  },
  {
    id: "github.leases.refresh",
    permission: "h.connection.manage",
    // It mints tokens on GitHub: the reconciler reads the leases first.
    idempotent: false,
    effect: "external",
    cliTwin: GITHUB_TWINS.refresh,
  },
  {
    id: "github.apps.key.replace",
    permission: "home.settings.manage",
    idempotent: true,
    effect: "local",
    cliTwin: null,
  },
  {
    id: "github.disconnect",
    permission: "home.settings.manage",
    // It revokes tokens on GitHub: the reconciler reads the connection log first.
    idempotent: false,
    effect: "external",
    cliTwin: GITHUB_TWINS.disconnect,
  },
  {
    id: "me.links.github.start",
    permission: "self.preferences",
    idempotent: true,
    effect: "local",
    cliTwin: null,
  },
  {
    // One webhook delivery, received at `/hooks/github/<con>`.
    id: "github.delivery",
    permission: "home.read",
    idempotent: false,
    effect: "local",
    cliTwin: null,
    noRowReason: "GitHub delivers it to Home's ingress listener; no API caller submits it.",
  },
  {
    // A browser coming back from GitHub (`/oauth/github/<purpose>`).
    id: "github.callback",
    permission: "home.read",
    idempotent: false,
    effect: "external",
    cliTwin: null,
    noRowReason:
      "A browser coming back from GitHub reaches a callback page; no API caller submits it.",
  },
] as const;
