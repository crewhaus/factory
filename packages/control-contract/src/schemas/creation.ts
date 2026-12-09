/**
 * The creation area's zod schemas. Responses pass unknown fields through.
 * `creation.type-checks.ts` holds each one to its type in the main entry.
 */
import { z } from "zod";
import {
  CONNECTION_API_ORIGIN_RE,
  CONNECTION_BINDING_RE,
  CONNECTION_KINDS,
  CONNECTION_PROVIDERS,
  CONNECTION_SCOPES,
  CONNECTION_STATES,
  ISO_WEEK_RE,
  PROJECT_OMISSION_REASONS,
  PROJECT_OUTCOMES,
  PROJECT_SOURCE_KINDS,
  PROJECT_SOURCE_STATES,
  REPO_SLUG_RE,
} from "../areas/creation.js";
import { commandReceipt, harnessId, listEnvelope, storedActor } from "./core.js";

const count = z.number().int().nonnegative();

function oneOf<const T extends readonly [string, ...string[]]>(list: T) {
  return z.enum(list as unknown as [T[number], ...T[number][]]);
}

const timestamp = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "expected a timestamp");
const ulidOf = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-9a-hjkmnp-tv-z]{26}$`));
const repoSlug = z.string().regex(REPO_SLUG_RE);
const bindingName = z.string().regex(CONNECTION_BINDING_RE);
/** A branch name no tool reads as an option. */
const branchName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)
  .refine((v) => !v.includes("..") && !v.endsWith("/") && !v.endsWith(".lock"), "not a branch");
/** An absolute folder path with no control character. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const NO_CONTROL_RE = /^[^\x00-\x1f\x7f]+$/;
const folderPath = z.string().min(1).max(4096).regex(NO_CONTROL_RE);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);

const credentialRef = z.object({ kind: z.literal("env"), name: envName }).strict();

const specSchemaIssue = z
  .object({
    path: z.array(z.string()),
    message: z.string(),
    code: z.string().nullable(),
  })
  .passthrough();

const specEffectiveRow = z
  .object({
    path: z.string(),
    segments: z.array(z.string()),
    value: z.unknown(),
    source: z.enum(["declared", "default"]),
  })
  .passthrough();

const specReadOnly = z
  .object({
    reason: z.string(),
    paths: z.array(z.string()),
    verb: z.string().nullable(),
  })
  .passthrough();

export const specSchemaView = z
  .object({
    harness: harnessId,
    present: z.boolean(),
    note: z.string().nullable(),
    verb: z.string().nullable(),
    specName: z.string(),
    target: z.string().nullable(),
    schema: z.record(z.unknown()).nullable(),
    schemaSource: z.enum(["harness", "manager"]),
    schemaVersion: z.string().nullable(),
    schemaNote: z.string().nullable(),
    effective: z.array(specEffectiveRow),
    effectiveTruncated: z.boolean(),
    effectiveNote: z.string().nullable(),
    declaredCount: count,
    defaultedCount: count,
    issues: z.array(specSchemaIssue),
    rev: z.string(),
    readOnly: specReadOnly.nullable(),
    truncated: z.boolean(),
  })
  .passthrough();

const nullableText = z.string().nullable();

export const connectionView = z
  .object({
    id: ulidOf("con"),
    kind: oneOf(CONNECTION_KINDS),
    provider: oneOf(CONNECTION_PROVIDERS),
    state: oneOf(CONNECTION_STATES),
    label: z.string(),
    repo: repoSlug.optional(),
    path: z.string().optional(),
    credentialRef: z
      .union([
        z.object({ kind: z.literal("env"), name: z.string() }).passthrough(),
        z
          .object({
            kind: z.literal("installation"),
            connection: z.string(),
            repoId: z.number().int().positive(),
          })
          .passthrough(),
      ])
      .optional(),
    owner: storedActor,
    at: timestamp,
    hidden: z.array(z.literal("path")).optional(),
  })
  .passthrough();

export const connectionList = listEnvelope.extend({ items: z.array(connectionView) });

export const connectionAnswer = z.object({ connection: connectionView }).passthrough();

export const connectionAddRequest = z
  .object({
    provider: oneOf(CONNECTION_PROVIDERS),
    repo: repoSlug.optional(),
    path: folderPath.optional(),
    credentialRef: credentialRef.optional(),
    apiOrigin: z.string().regex(CONNECTION_API_ORIGIN_RE).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const hosted = body.provider === "github";
    if (hosted ? body.repo === undefined || body.path !== undefined : body.path === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A hosted repository names repo (owner/name); a local folder names path.",
      });
    }
    if (
      !hosted &&
      (body.repo !== undefined || body.credentialRef !== undefined || body.apiOrigin !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A local folder takes no repo and no credential.",
      });
    }
  });

export const connectionBindRequest = z
  .object({
    name: bindingName,
    connection: ulidOf("con"),
    scope: oneOf(CONNECTION_SCOPES),
    base: branchName.optional(),
  })
  .strict();

export const repositoryBindingView = z
  .object({
    name: z.string(),
    connection: z.string(),
    provider: oneOf(CONNECTION_PROVIDERS),
    scope: oneOf(CONNECTION_SCOPES),
    repo: z.string().optional(),
    base: z.string().optional(),
    boundAt: timestamp,
    syncedAt: timestamp.optional(),
    headSha: z.string().optional(),
    sync: z.enum(["ok", "failed"]).optional(),
    why: z.string().optional(),
  })
  .passthrough();

export const projectDiscoverRequest = z
  .object({
    issues: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,39}#[1-9][0-9]{0,9}$/))
      .max(20)
      .optional(),
  })
  .strict();

export const projectExcludeRequest = z.object({ excluded: z.boolean() }).strict();

export const projectSourceView = z
  .object({
    id: ulidOf("src"),
    kind: oneOf(PROJECT_SOURCE_KINDS),
    binding: z.string().optional(),
    state: oneOf(PROJECT_SOURCE_STATES),
    reason: oneOf(PROJECT_OMISSION_REASONS).optional(),
    happenedAt: timestamp.optional(),
    seenAt: timestamp,
    chunks: count,
    suspicious: count,
    title: z.string().optional(),
    ref: z.string().optional(),
    hidden: z.array(z.literal("content")).optional(),
  })
  .passthrough();

export const projectChunkView = z
  .object({
    span: z.array(count).length(2),
    text: z.string(),
    verdict: z.enum(["clean", "suspicious", "redacted"]),
  })
  .passthrough();

export const projectSourceList = listEnvelope.extend({
  items: z.array(projectSourceView),
  bindings: z.array(repositoryBindingView),
  present: z.boolean(),
  note: nullableText,
  verb: nullableText,
});

export const projectSourceAnswer = z
  .object({
    source: projectSourceView.extend({ body: z.array(projectChunkView).optional() }),
  })
  .passthrough();

const projectOutcomeView = z
  .object({
    work: ulidOf("wi"),
    pr: z.number().int().positive(),
    outcome: oneOf(PROJECT_OUTCOMES),
    at: timestamp,
  })
  .passthrough();

export const projectOutcomesAnswer = z
  .object({
    harness: harnessId,
    present: z.boolean(),
    note: nullableText,
    verb: nullableText,
    counts: z
      .object({
        open: count,
        merged: count,
        "merged-with-changes": count,
        declined: count,
        reverted: count,
      })
      .passthrough(),
    items: z.array(projectOutcomeView),
    truncated: z.boolean(),
  })
  .passthrough();

const isoWeek = z.string().regex(ISO_WEEK_RE);

export const projectReportsAnswer = z
  .object({
    harness: harnessId,
    present: z.boolean(),
    note: nullableText,
    verb: nullableText,
    items: z.array(z.object({ week: isoWeek, at: timestamp }).passthrough()),
  })
  .passthrough();

export const projectReportAnswer = z
  .object({
    harness: harnessId,
    week: isoWeek,
    present: z.boolean(),
    note: nullableText,
    verb: nullableText,
    text: z.string().optional(),
    usage: z.object({ present: z.boolean(), note: nullableText }).passthrough(),
    hidden: z.array(z.literal("content")).optional(),
  })
  .passthrough();

export const projectCommandAnswer = z
  .object({
    receipt: commandReceipt,
    connection: z.string().optional(),
    problem: z.string().optional(),
  })
  .passthrough();

export const CREATION_SCHEMAS = {
  specSchemaView,
  connectionView,
  connectionList,
  connectionAnswer,
  connectionAddRequest,
  connectionBindRequest,
  repositoryBindingView,
  projectDiscoverRequest,
  projectExcludeRequest,
  projectSourceView,
  projectChunkView,
  projectSourceList,
  projectSourceAnswer,
  projectOutcomesAnswer,
  projectReportsAnswer,
  projectReportAnswer,
  projectCommandAnswer,
} as const;
