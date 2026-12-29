/**
 * The creation area's zod schemas. Responses pass unknown fields through.
 * `creation.type-checks.ts` holds each one to its type in the main entry.
 */
import { z } from "zod";
import {
  ACTIVATION_ACKNOWLEDGEMENTS,
  ACTIVATION_HOSTS,
  AGREEMENT_PRESETS,
  CONNECTION_API_ORIGIN_RE,
  CONNECTION_BINDING_RE,
  CONNECTION_KINDS,
  CONNECTION_PROVIDERS,
  CONNECTION_SCOPES,
  CONNECTION_STATES,
  CREATION_CHOICE_RE,
  CREATION_FROM,
  CREATION_OUTCOMES,
  CREATION_REMEDIES,
  CREATION_RESOURCE_ID_RE,
  CREATION_RESOURCE_KINDS,
  CREATION_SESSION_STATES,
  CREATION_START_WHY,
  CREATION_STEPS,
  CREATION_STEP_STATES,
  EXAMPLE_CASE_RE,
  ISO_WEEK_RE,
  PROJECT_OMISSION_REASONS,
  PROJECT_OUTCOMES,
  PROJECT_REPORT_REF_KINDS,
  PROJECT_REPORT_SECTIONS,
  PROJECT_SOURCE_KINDS,
  PROJECT_SOURCE_STATES,
  PROJECT_UNREAD_PARTS,
  PROJECT_USAGE_FORMATS,
  PROJECT_USAGE_PARTS,
  REHEARSAL_CODE,
  REHEARSAL_HELD_BACK,
  REHEARSAL_REASONS,
  REPO_SLUG_RE,
  SPEC_DRAFT_ID_RE,
  isProjectReportTarget,
} from "../areas/creation.js";
import {
  commandId,
  commandReceipt,
  deployment,
  deploymentId,
  harnessId,
  listEnvelope,
  storedActor,
} from "./core.js";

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
    server: z.string().optional(),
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

const projectNextStep = z.object({ text: z.string(), commands: z.array(z.string()) }).passthrough();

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
    lastOkAt: timestamp.nullable(),
    headSha: z.string().optional(),
    sync: z.enum(["ok", "failed"]).optional(),
    why: z.string().optional(),
    nextStep: projectNextStep.optional(),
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
    sameAs: ulidOf("src").nullable(),
    hidden: z.array(z.literal("content")).optional(),
  })
  .passthrough();

const usageNote = z.object({ present: z.boolean(), note: nullableText }).passthrough();

const projectUsageRead = z
  .object({
    at: timestamp,
    okAt: timestamp.nullable(),
    state: z.enum(["ok", "failed"]),
    why: z.string().optional(),
    events: count,
    newest: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    omitted: z.array(
      z
        .object({
          of: oneOf(PROJECT_USAGE_PARTS),
          reason: oneOf(PROJECT_OMISSION_REASONS),
          name: z.string().optional(),
          count: count.optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const projectUsageAnswer = z
  .object({
    harness: harnessId,
    present: z.boolean(),
    note: nullableText,
    verb: nullableText,
    format: oneOf(PROJECT_USAGE_FORMATS).optional(),
    boundAt: timestamp.optional(),
    path: z.string().optional(),
    read: projectUsageRead.optional(),
    nextStep: projectNextStep.optional(),
    hidden: z.array(z.literal("path")).optional(),
  })
  .passthrough();

export const projectUsageConnectRequest = z.object({ path: folderPath }).strict();

export const projectChunkView = z
  .object({
    span: z.array(count).length(2),
    text: z.string(),
    verdict: z.enum(["clean", "suspicious", "redacted"]),
  })
  .passthrough();

const projectUnreadView = z
  .object({
    binding: z.string().optional(),
    part: oneOf(PROJECT_UNREAD_PARTS),
    reason: oneOf(PROJECT_OMISSION_REASONS),
    count: count.optional(),
  })
  .passthrough();

export const projectSourceList = listEnvelope.extend({
  items: z.array(projectSourceView),
  bindings: z.array(repositoryBindingView),
  unread: z.array(projectUnreadView),
  usage: usageNote,
  readAt: timestamp.nullable(),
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

export const projectReportRef = z
  .object({
    scope: z.enum(["harness", "home"]),
    kind: oneOf(PROJECT_REPORT_REF_KINDS),
    id: z.string(),
    label: z.string().min(1).max(80),
  })
  .passthrough()
  .refine(isProjectReportTarget, "not a ref Home resolves");

export const projectReportSection = z
  .object({
    id: oneOf(PROJECT_REPORT_SECTIONS),
    heading: z.string(),
    by: z.enum(["records", "harness"]),
    lines: z.array(
      z
        .object({
          text: z.string(),
          attempt: z.string().min(1).optional(),
          refs: z.array(projectReportRef),
        })
        .passthrough(),
    ),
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
    sections: z.array(projectReportSection).nullable().optional(),
    usage: usageNote,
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

// ---------------------------------------------------------------------------
// Creation sessions
// ---------------------------------------------------------------------------

const revision = z.number().int().positive();
const outcomeId = oneOf(CREATION_OUTCOMES);
const line = z.string().min(1).max(200);
const questionView = z
  .object({
    id: z.string(),
    text: z.string(),
    kind: z.enum(["text", "choice", "confirm"]),
    class: z.enum(["authority", "budget", "scope", "style"]),
    choices: z.array(z.object({ id: z.string(), label: z.string() }).passthrough()).optional(),
    hint: z.string().optional(),
    default: z.string().optional(),
    answer: z.string().optional(),
    agreed: z.string().optional(),
  })
  .passthrough();
const reflectionView = z
  .object({
    available: z.boolean(),
    model: z.string().nullable(),
    reason: z.string().nullable(),
  })
  .passthrough();

export const creationCatalogAnswer = z
  .object({
    outcomes: z.array(
      z
        .object({
          id: outcomeId,
          title: z.string(),
          describe: z.string(),
          runsContinuously: z.boolean(),
          questions: z.array(questionView),
        })
        .passthrough(),
    ),
    shapes: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          target: z.string(),
          summary: z.string(),
          scaffolds: z.array(z.string()),
          answers: z.array(z.string()),
        })
        .passthrough(),
    ),
    model: z.string(),
    reflection: reflectionView,
    demo: z
      .object({
        available: z.boolean(),
        source: z.string().nullable(),
        starters: z.array(z.string()),
        reason: z.string().nullable(),
        remedy: z.string().nullable(),
      })
      .passthrough(),
    registry: z.array(
      z.object({ name: z.string(), version: z.string(), description: z.string() }).passthrough(),
    ),
    registryReason: z.string().nullable().optional(),
    scanRootCount: count.nullable(),
    note: z.string().nullable(),
    needs: z.string().optional(),
  })
  .passthrough();

const summaryFields = {
  id: ulidOf("crs"),
  name: z.string().nullable(),
  state: oneOf(CREATION_SESSION_STATES),
  outcome: outcomeId.nullable(),
  template: z.string().nullable(),
  from: oneOf(CREATION_FROM),
  createdAt: timestamp,
  mine: z.boolean(),
  next: oneOf(CREATION_STEPS).nullable(),
  harness: harnessId.nullable(),
};
export const creationSummary = z.object(summaryFields).passthrough();
export const creationList = listEnvelope.extend({ items: z.array(creationSummary) });

const intentFields = z
  .object({
    purpose: z.string().min(1).max(500).optional(),
    serves: z.array(line).max(8).optional(),
    outcomes: z.array(line).max(8).optional(),
    excludes: z.array(line).max(8).optional(),
  })
  .strict();

const agreementView = z
  .object({
    rev: count,
    rows: z.array(
      z
        .object({
          id: z.string(),
          label: z.string(),
          control: z.record(z.unknown()),
          value: z.unknown(),
          consequence: z.string(),
          details: z.array(z.string()),
          paths: z.array(z.string()),
          owner: z.boolean(),
        })
        .passthrough(),
    ),
    pending: z.array(z.string()),
    notApproved: z.array(z.string()).optional(),
    footer: z.string(),
    checks: z.array(z.array(z.string())),
    checksOnThisComputer: z.boolean(),
    suggestedChecks: z.array(
      z
        .object({
          argv: z.array(z.string()),
          from: z.enum(["you", "project"]),
          source: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const deploymentView = z
  .object({
    host: z.string(),
    start: z.array(z.string()),
    autostart: z.boolean(),
    requiredConnections: z.array(z.string()),
    install: z.array(z.string()),
    tenantsRoot: z.string(),
    credentialNames: z.array(z.string()),
  })
  .passthrough();

const resourceView = z
  .object({
    id: z.string().regex(CREATION_RESOURCE_ID_RE),
    kind: oneOf(CREATION_RESOURCE_KINDS),
    label: z.string().nullable(),
    confirmName: z.string().optional(),
    kept: z.string().optional(),
  })
  .passthrough();

const rehearsalState = z.enum(["running", "completed", "failed", "skipped", "cancelled"]);

const startView = z
  .object({
    state: z.enum(["starting", "installing", "not-started"]),
    cmd: commandId.optional(),
    why: oneOf(CREATION_START_WHY).optional(),
    message: z.string().optional(),
    verb: z.string().optional(),
  })
  .passthrough();

const builtView = z
  .object({
    build: z
      .object({
        deployment: deploymentId,
        state: z.enum(["prepared", "active"]),
        startCheck: z.enum(["passed", "failed"]).optional(),
        stale: z.boolean(),
        byLastStep: z.boolean(),
      })
      .passthrough()
      .nullable(),
    rehearsal: z
      .object({
        id: ulidOf("rh"),
        state: rehearsalState,
        reason: oneOf(REHEARSAL_REASONS).optional(),
        byLastStep: z.boolean(),
      })
      .passthrough()
      .nullable(),
    triedSinceBuild: z.boolean(),
    rehearsable: z.boolean(),
    runsContinuously: z.boolean(),
    sandbox: z.boolean(),
    example: z.object({ id: z.string(), text: z.string() }).passthrough().nullable(),
    start: startView.nullable(),
  })
  .passthrough();

export const creationSessionView = z
  .object({
    ...summaryFields,
    rev: revision,
    steps: z.array(
      z
        .object({
          step: z.string(),
          state: oneOf(CREATION_STEP_STATES),
          remedy: oneOf(CREATION_REMEDIES).optional(),
        })
        .passthrough(),
    ),
    busy: z.string().nullable(),
    sources: z.array(
      z
        .object({
          id: ulidOf("csrc"),
          kind: z.enum(["repo", "path", "url", "upload"]),
          target: z.string().nullable(),
          included: z.boolean(),
          read: z.enum(["read", "omitted"]).optional(),
          reason: z.string().optional(),
          excerpts: count,
        })
        .passthrough(),
    ),
    intent: z.object({ rev: count, value: intentFields }).passthrough(),
    answersRev: count,
    questions: z.array(questionView),
    missing: z.array(z.string()),
    problem: z
      .object({ question: z.string().nullable(), message: z.string() })
      .passthrough()
      .nullable(),
    claims: z.array(
      z
        .object({
          id: z.string(),
          kind: z.enum(["user", "project", "inferred"]),
          label: z.string(),
          text: z.string(),
          quote: z.string().optional(),
          source: ulidOf("csrc").optional(),
        })
        .passthrough(),
    ),
    agreement: agreementView.nullable(),
    deployment: deploymentView.nullable(),
    built: builtView.nullable(),
    reflection: reflectionView,
    cost: z
      .object({ usdMicros: count.nullable(), capUsdMicros: count, label: z.string() })
      .passthrough(),
    folder: z.string().nullable(),
    made: count,
    removed: z.boolean(),
    kept: z.array(resourceView),
    approval: ulidOf("dec").nullable(),
    note: z.string().nullable(),
    needs: z.string().optional(),
  })
  .passthrough();

export const creationSessionAnswer = z.object({ session: creationSessionView }).passthrough();

export const creationStartRequest = z
  .object({
    outcome: outcomeId.optional(),
    template: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}$/)
      .optional(),
    from: z.enum(["home", "cli"]).optional(),
  })
  .strict();

export const creationSourceRequest = z
  .object({
    connection: ulidOf("con").optional(),
    name: bindingName.optional(),
    path: z.string().min(1).max(4096).optional(),
    url: z.string().min(1).max(2048).optional(),
  })
  .strict();

export const creationUploadRequest = z
  .object({
    name: z.string().min(1).max(255),
    bytes: count,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const creationIntentRequest = z.object({ expectedRev: count, edits: intentFields }).strict();

export const creationAnswerRequest = z
  .object({
    answer: z.string().max(2_000).optional(),
    choice: z.string().regex(CREATION_CHOICE_RE).optional(),
    text: z.string().max(2_000).optional(),
    unknown: z.literal(true).optional(),
  })
  .strict();

export const creationAgreementRequest = z
  .object({
    expectedRev: count,
    preset: oneOf(AGREEMENT_PRESETS).optional(),
    checks: z
      .array(z.array(z.string().min(1).max(500)).min(1).max(32))
      .max(20)
      .optional(),
    checksOnThisComputer: z.boolean().optional(),
    rows: z.record(z.unknown()).optional(),
  })
  .strict();

export const creationGenerateRequest = z
  .object({ dir: z.string().min(1).max(4096).optional() })
  .strict();

export const creationBuildRequest = z.object({ check: z.boolean().optional() }).strict();

/** The longest job a person may type for a rehearsal. */
const REHEARSED_TEXT_MAX = 20_000;
const rehearseFields = {
  case: z.string().regex(EXAMPLE_CASE_RE).optional(),
  input: z.string().min(1).max(REHEARSED_TEXT_MAX).optional(),
  code: oneOf(REHEARSAL_CODE).optional(),
  jobsPerWeek: z.number().int().min(1).max(999_999).optional(),
};
export const creationRehearseRequest = z.object(rehearseFields).strict();
export const rehearsalCreateRequest = z
  .object({ deployment: deploymentId, ...rehearseFields })
  .strict();

export const creationActivateRequest = z
  .object({
    deployment: deploymentId,
    host: oneOf(ACTIVATION_HOSTS),
    start: z.boolean(),
    acknowledge: z.array(oneOf(ACTIVATION_ACKNOWLEDGEMENTS)).max(3).optional(),
  })
  .strict();

export const creationActivateAnswer = z
  .object({
    receipt: commandReceipt,
    session: ulidOf("crs"),
    harness: harnessId.optional(),
    deployment: deployment.optional(),
    start: startView.optional(),
  })
  .passthrough();

export const creationCorrectionRequest = z
  .object({ rh: ulidOf("rh"), expected: z.string().min(1).max(REHEARSED_TEXT_MAX) })
  .strict();

export const creationCorrectionAnswer = z
  .object({ receipt: commandReceipt, session: ulidOf("crs"), case: z.string().optional() })
  .passthrough();

export const rehearsalView = z
  .object({
    id: ulidOf("rh"),
    harness: harnessId,
    state: rehearsalState,
    deployment: deploymentId,
    artifactDigest: z.string(),
    input: z.object({ kind: z.enum(["case", "text"]), ref: z.string().optional() }).passthrough(),
    effects: z.object({ captured: count, local: count }).passthrough(),
    asks: count,
    code: oneOf(REHEARSAL_CODE),
    cost: z.object({ usdMicros: count.nullable(), unpriced: z.boolean() }).passthrough(),
    reason: oneOf(REHEARSAL_REASONS).optional(),
    run: z.string().optional(),
    startedAt: timestamp,
    endedAt: timestamp.optional(),
  })
  .passthrough();
export const rehearsalList = listEnvelope.extend({
  items: z.array(rehearsalView),
  sandbox: z.boolean(),
});

const rehearsalCall = z
  .object({
    tool: z.string(),
    preview: z.string(),
    why: oneOf(REHEARSAL_HELD_BACK).optional(),
  })
  .passthrough();

export const rehearsalAnswer = z
  .object({
    rehearsal: rehearsalView,
    notes: z.array(z.string()),
    estimate: z
      .object({
        jobsPerWeek: count,
        from: z.enum(["given", "schedule", "default"]),
        usdMicrosPerWeek: count.nullable(),
      })
      .passthrough()
      .nullable(),
    shown: z
      .object({
        job: z.string().optional(),
        answer: z.string(),
        effects: z.array(rehearsalCall),
        asked: z.array(rehearsalCall),
        sources: z.array(z.object({ tool: z.string(), what: z.string() }).passthrough()),
        diff: z.string().nullable(),
      })
      .passthrough()
      .nullable(),
    note: z.string().nullable(),
    needs: z.string().optional(),
  })
  .passthrough();

export const creationCleanupRequest = z
  .object({
    dryRun: z.boolean().optional(),
    resources: z.array(z.string().regex(CREATION_RESOURCE_ID_RE)).max(1_000).optional(),
    confirmName: z.string().max(255).optional(),
  })
  .strict();

export const creationCommandAnswer = z
  .object({
    receipt: commandReceipt,
    session: ulidOf("crs").optional(),
    source: ulidOf("csrc").optional(),
    rev: count.optional(),
    harness: harnessId.optional(),
    decision: ulidOf("dec").optional(),
    retry: z.string().nullable().optional(),
    job: z.string().optional(),
    dryRun: z.boolean().optional(),
    blocked: z.boolean().optional(),
    removed: z.array(resourceView).optional(),
    kept: z.array(resourceView).optional(),
  })
  .passthrough();

export const specFileView = z
  .object({
    harness: harnessId,
    present: z.boolean(),
    specName: z.string(),
    target: z.string().nullable(),
    yaml: z.string(),
    rev: z.string(),
    readOnly: specReadOnly.nullable(),
    truncated: z.boolean(),
  })
  .passthrough();

const specEdit = z
  .object({
    path: z.array(z.string().min(1).max(200)).min(1).max(32),
    value: z.unknown(),
    rationale: z.string().max(2_000).optional(),
  })
  .strict();

export const specCommitRequest = z
  .object({
    expectedRev: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    edits: z.array(specEdit).min(1).max(500).optional(),
    replace: z
      .string()
      .max(200 * 1024)
      .optional(),
    confirmName: z.string().max(200).optional(),
    rationale: z.string().max(2_000).optional(),
  })
  .strict();

export const specCommitAnswer = z
  .object({
    receipt: commandReceipt,
    rev: z.string().optional(),
    version: z.string().optional(),
    changed: z.boolean().optional(),
  })
  .passthrough();

const draftFields = {
  id: z.string().regex(SPEC_DRAFT_ID_RE),
  at: z.string().nullable(),
  writer: z.string().nullable(),
  baseRev: z.string().nullable(),
};
export const specDraftRow = z.object(draftFields).passthrough();
export const specDraftList = listEnvelope.extend({ items: z.array(specDraftRow) });
export const specDraftAnswer = z
  .object({
    ...draftFields,
    harness: harnessId,
    currentRev: z.string(),
    yaml: z.string().nullable(),
    edits: z.unknown(),
    diff: z.string(),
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
  projectReportRef,
  projectReportSection,
  projectReportAnswer,
  projectUsageAnswer,
  projectUsageConnectRequest,
  projectCommandAnswer,
  creationCatalogAnswer,
  creationSummary,
  creationList,
  creationSessionView,
  creationSessionAnswer,
  creationStartRequest,
  creationSourceRequest,
  creationUploadRequest,
  creationIntentRequest,
  creationAnswerRequest,
  creationAgreementRequest,
  creationGenerateRequest,
  creationBuildRequest,
  creationRehearseRequest,
  creationActivateRequest,
  creationActivateAnswer,
  creationCorrectionRequest,
  creationCorrectionAnswer,
  rehearsalView,
  rehearsalList,
  rehearsalAnswer,
  rehearsalCreateRequest,
  creationCleanupRequest,
  creationCommandAnswer,
  specFileView,
  specCommitRequest,
  specCommitAnswer,
  specDraftRow,
  specDraftList,
  specDraftAnswer,
} as const;
