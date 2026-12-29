/**
 * The integrations area's zod schemas. Requests are strict; responses pass unknown
 * fields through. `integrations.type-checks.ts` holds each one to its type.
 */
import { z } from "zod";
import {
  GITHUB_ACCESS,
  GITHUB_ACCOUNTS,
  GITHUB_FLOW_OUTCOMES,
  GITHUB_HOST_RE,
  GITHUB_LOGIN_RE,
  PLUGIN_EVENT_FAMILIES,
  PLUGIN_GRANT_LIST_MAX,
  PLUGIN_NAME_RE,
  PLUGIN_READS,
  PLUGIN_REVIEW_STATES,
} from "../areas/integrations.js";
import { HARNESS_ID_RE } from "../index.js";
import { commandId, commandReceipt } from "./core.js";

function oneOf<const T extends readonly [string, ...string[]]>(list: T) {
  return z.enum(list as unknown as [T[number], ...T[number][]]);
}

/** A list of distinct values, at most `PLUGIN_GRANT_LIST_MAX` long. */
function distinct<T extends z.ZodTypeAny>(item: T) {
  return z
    .array(item)
    .max(PLUGIN_GRANT_LIST_MAX)
    .refine((list) => new Set(list).size === list.length, "lists a value twice");
}

const harnessId = z.string().regex(HARNESS_ID_RE);
/** A pane id: one safe path segment. */
const paneId = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/);
/** An origin: scheme, host and optional port, nothing more. */
const origin = z.string().regex(/^https?:\/\/[^/*?#\s]+$/);
const toolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);

const grantFields = {
  harnesses: z.union([distinct(harnessId), z.literal("all")]),
  panes: distinct(paneId),
  events: distinct(oneOf(PLUGIN_EVENT_FAMILIES)),
  reads: distinct(oneOf(PLUGIN_READS)),
  net: distinct(origin),
  tools: distinct(toolName),
};

/** The fields as a response shows them: the same lists, read back. */
const grantSet = z
  .object({
    harnesses: z.union([z.array(z.string()), z.literal("all")]),
    panes: z.array(z.string()),
    events: z.array(z.string()),
    reads: z.array(z.string()),
    net: z.array(z.string()),
    tools: z.array(z.string()),
  })
  .passthrough();

export const pluginGrantRequest = z
  .object({ ...grantFields, expect: z.number().int().positive().optional() })
  .strict();

export const pluginReview = z
  .object({
    plugin: z.string().regex(PLUGIN_NAME_RE),
    version: z.string(),
    entrypointDigest: z.string().nullable(),
    signed: z.boolean(),
    crewhausRange: z.string().nullable(),
    state: oneOf(PLUGIN_REVIEW_STATES),
    legacy: z.boolean(),
    asks: grantSet,
    granted: grantSet.nullable(),
    served: grantSet,
    gen: z.number().int().positive().nullable(),
    envNames: z.array(z.string()),
    verb: z.string(),
  })
  .passthrough();

const conId = z.string().regex(/^con_[0-9a-hjkmnp-tv-z]{26}$/);

export const githubAppStartRequest = z
  .object({
    account: oneOf(GITHUB_ACCOUNTS),
    org: z.string().regex(GITHUB_LOGIN_RE).optional(),
    host: z.string().max(253).regex(GITHUB_HOST_RE).optional(),
    access: oneOf(GITHUB_ACCESS),
    issuesWrite: z.boolean(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if ((body.account === "organization") !== (body.org !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "An organization's app names the organization (org); a personal one names none.",
      });
    }
  });

/** A page Home keeps for one GitHub flow, as a path on Home. */
const githubPagePath = (page: "form" | "go") =>
  z.string().regex(new RegExp(`^/oauth/github/${page}/[0-9a-f]{48}$`));

export const githubAppStartAnswer = z
  .object({ receipt: commandReceipt, connection: z.string(), formUrl: githubPagePath("form") })
  .passthrough();

export const githubUrlAnswer = z
  .object({ receipt: commandReceipt, url: githubPagePath("go") })
  .passthrough();

export const githubReplaceKeyRequest = z
  .object({ privateKey: z.string().min(1).max(16_384) })
  .strict();

export const githubDisconnectRequest = z
  .object({ confirmName: z.string().min(1).max(200) })
  .strict();

export const githubLinkStartRequest = z.object({ app: conId.optional() }).strict();

const githubConfigured = z
  .object({ pem: z.boolean(), webhook: z.boolean(), client: z.boolean() })
  .passthrough();

const githubInstallationView = z
  .object({
    connection: z.string(),
    state: z.string(),
    account: z.string(),
    selection: z.enum(["all", "selected"]),
    repositories: z.number().int().nonnegative(),
    permissions: z.record(z.string()),
    lacks: z.array(z.string()),
    settingsUrl: z.string().nullable(),
  })
  .passthrough();

const githubAppView = z
  .object({
    connection: z.string(),
    state: z.string(),
    name: z.string(),
    host: z.string().nullable(),
    account: z.string(),
    accountType: oneOf(GITHUB_ACCOUNTS),
    access: oneOf(GITHUB_ACCESS),
    issuesWrite: z.boolean(),
    updates: z.enum(["webhooks", "polling"]),
    configured: githubConfigured,
    settingsUrl: z.string().nullable(),
    uninstalled: z.boolean(),
    recording: z.boolean(),
    installations: z.array(githubInstallationView),
  })
  .passthrough();

const githubBoundView = z
  .object({
    harness: z.string(),
    binding: z.string(),
    repo: z.string(),
    leaseUntil: z.string().nullable(),
    why: z.string().nullable(),
    note: z.string().nullable(),
    verb: z.string().nullable(),
  })
  .passthrough();

export const githubStatusQuery = z.object({ flow: commandId.optional() }).strict();

const githubFlowResult = z
  .object({
    ref: commandId,
    outcome: oneOf(GITHUB_FLOW_OUTCOMES),
    connection: z.string().nullable(),
    heading: z.string(),
    next: z.string(),
  })
  .passthrough();

export const githubStatus = z
  .object({
    present: z.boolean(),
    note: z.string().nullable(),
    verb: z.string().nullable(),
    store: z.enum(["keychain", "file"]).nullable(),
    apps: z.array(githubAppView),
    bound: z.array(githubBoundView),
    boundNote: z.string().optional(),
    truncated: z.boolean(),
    address: z
      .object({
        url: z.string(),
        checkedAt: z.string().nullable(),
        reached: z.boolean().nullable(),
      })
      .passthrough()
      .nullable(),
    addressNote: z.string().optional(),
    flow: githubFlowResult.nullable().optional(),
  })
  .passthrough();

export const INTEGRATIONS_SCHEMAS = Object.freeze({
  pluginGrantRequest,
  pluginReview,
  githubAppStartRequest,
  githubAppStartAnswer,
  githubUrlAnswer,
  githubReplaceKeyRequest,
  githubDisconnectRequest,
  githubLinkStartRequest,
  githubStatusQuery,
  githubStatus,
});
