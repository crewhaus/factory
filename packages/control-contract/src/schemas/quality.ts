/**
 * The quality area's zod schemas. Requests are strict; responses pass unknown fields
 * through. `quality.type-checks.ts` holds the requests to their types.
 */
import { z } from "zod";
import {
  CHANGE_SOURCES,
  DATASET_NAME_RE,
  EVAL_RUN_ID_RE,
  PERSON_CHANGE_REASONS,
  QUALITY_FILE_RE,
  QUALITY_HEALTH,
  QUALITY_HOLDOUT_VERDICTS,
  REBASELINE_REASONS,
} from "../areas/quality.js";

function oneOf<const T extends readonly [string, ...string[]]>(list: T) {
  return z.enum(list as unknown as [T[number], ...T[number][]]);
}

const revision = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const evalRunId = z.string().regex(EVAL_RUN_ID_RE);
const harnessFile = z.string().regex(QUALITY_FILE_RE);
const count = z.number().int().min(0);
const verb = z.string().nullable();
const usd = z.union([z.number().min(0), z.literal("cost unknown")]);

/** One structured criteria edit, as `crewhaus criteria apply` reads it; checked by its writer. */
const criteriaEdit = z.object({ op: z.string().regex(/^[A-Za-z]{1,40}$/) }).passthrough();

const edits = z.array(criteriaEdit).min(1).max(100);

export const qualityCriteriaSave = z
  .object({ edits, expect: revision, confirmName: z.string().min(1).max(200).optional() })
  .strict();

export const qualityCriteriaPreviewRequest = z
  .object({ edits, against: evalRunId.optional() })
  .strict();

export const qualityEvalsRun = z
  .object({
    dataset: harnessFile.optional(),
    graders: harnessFile.optional(),
    gate: z.boolean().optional(),
    repeats: z.number().int().min(1).max(10).optional(),
    budgetUsd: z.number().positive().max(10_000).optional(),
  })
  .strict();

export const qualityBaselinePin = z
  .object({ evalrun: evalRunId, confirmName: z.string().min(1).max(200).optional() })
  .strict();

export const qualityRebaseline = z
  .object({
    dataset: harnessFile.optional(),
    graders: harnessFile.optional(),
    reason: oneOf(REBASELINE_REASONS),
    regrade: z.boolean().optional(),
  })
  .strict();

export const qualityHoldoutCreate = z
  .object({
    dataset: z.string().regex(DATASET_NAME_RE),
    fraction: z.number().gt(0).max(0.5),
    seed: z
      .number()
      .int()
      .min(0)
      .max(2 ** 31 - 1)
      .optional(),
  })
  .strict();

export const qualityChangeCreate = z
  .object({
    source: oneOf(CHANGE_SOURCES),
    // An optimizer run's id, or a proposal file inside the harness folder.
    from: z
      .string()
      .regex(
        /^(?:opt_[A-Za-z0-9_-]{1,64}|(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_][A-Za-z0-9_./-]{0,255})$/,
      ),
  })
  .strict();

export const qualityChangeCheck = z.object({ live: z.boolean().optional() }).strict();

export const qualityChangeAdopt = z
  .object({ expect: revision, withoutHoldout: z.boolean().optional() })
  .strict();

export const qualityChangeDecline = z.object({ reason: oneOf(PERSON_CHANGE_REASONS) }).strict();

export const qualityChangeWithdraw = z
  .object({ reason: oneOf(PERSON_CHANGE_REASONS).optional() })
  .strict();

export const qualityChangeRollback = z.object({ expect: revision }).strict();

const runLine = z
  .object({
    runId: z.string(),
    ts: z.string(),
    dataset: z.string(),
    passed: count.optional(),
    failed: count.optional(),
    notMeasured: count.optional(),
    total: count.optional(),
    partial: z.boolean().optional(),
    stale: z.boolean().optional(),
    purpose: z.string().optional(),
  })
  .passthrough();

const changeLine = z
  .object({
    id: z.string(),
    kind: z.string(),
    source: z.string(),
    state: z.string(),
    effective: z.string(),
    at: z.string(),
    regressedRun: z.string().optional(),
    holdout: oneOf(QUALITY_HOLDOUT_VERDICTS).optional(),
    cost: z.object({ agentUsd: usd, judgeUsd: usd }).strict().optional(),
    next: z.array(z.string()),
  })
  .passthrough();

const proofSummary = z
  .object({
    state: oneOf(["measured", "not-declared", "unwired", "rejected", "unreadable", "none"]),
    note: z.string(),
    runs: count.optional(),
    grounded: count.optional(),
  })
  .passthrough();

const readBase = { present: z.boolean(), note: z.string(), verb };

export const qualityOverview = z
  .object({
    ...readBase,
    harness: z.string(),
    health: oneOf(QUALITY_HEALTH),
    criteria: z
      .object({ total: count, protected: count, observing: count })
      .passthrough()
      .nullable(),
    latest: z.array(runLine),
    changes: z.array(changeLine),
    proof: proofSummary,
    freshness: z.literal("direct-fold"),
    asOf: z.string(),
  })
  .passthrough();

const criterionLine = z
  .object({
    id: z.string(),
    source: oneOf(["criteria", "grader", "in-loop"]),
    title: z.string(),
    mode: z.string(),
    protected: z.boolean(),
  })
  .passthrough();

export const qualityCriteria = z
  .object({
    ...readBase,
    criteria: z.array(criterionLine),
    revision: revision.nullable(),
  })
  .passthrough();

export const qualityCriterion = z
  .object({ ...readBase, criterion: criterionLine.nullable(), revision: revision.nullable() })
  .passthrough();

export const qualityCriteriaPreview = z
  .object({
    ...readBase,
    deterministic: z.boolean(),
    changes: z.array(z.object({ criterion: z.string() }).passthrough()),
  })
  .passthrough();

export const qualityEvalRuns = z
  .object({ ...readBase, runs: z.array(runLine), truncated: z.boolean() })
  .passthrough();

export const qualityEvalRun = z.object({ ...readBase, run: runLine.nullable() }).passthrough();

/** A run a baseline pin names: one safe segment, never a path or an actor. */
const pinnedRun = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

const baselineMove = z
  .object({
    ts: z.string(),
    lineage: z.string(),
    from: pinnedRun.nullable(),
    to: pinnedRun.nullable(),
    reason: z.string(),
    run: z.string().nullable(),
    session: z.string().nullable(),
    toolCall: z.string().nullable(),
    receipt: z.string().nullable(),
  })
  .passthrough();

export const qualityTrends = z
  .object({
    ...readBase,
    series: z.array(z.object({ dataset: z.string() }).passthrough()),
    moves: z.array(baselineMove),
  })
  .passthrough();

export const qualityCases = z
  .object({ ...readBase, datasets: z.array(z.object({ name: z.string() }).passthrough()) })
  .passthrough();

export const qualityHoldoutUses = z
  .object({ ...readBase, dataset: z.string(), uses: z.array(z.object({}).passthrough()) })
  .passthrough();

export const qualityChanges = z.object({ ...readBase, changes: z.array(changeLine) }).passthrough();

export const qualityChange = z.object({ ...readBase, change: changeLine.nullable() }).passthrough();

export const qualityAgreement = z
  .object({
    ...readBase,
    grader: z.string(),
    report: z.object({}).passthrough().nullable(),
  })
  .passthrough();

export const qualityProof = z
  .object({
    ...readBase,
    run: z.string(),
    session: z.string().nullable(),
    claims: z.array(z.object({}).passthrough()),
    proof: proofSummary,
  })
  .passthrough();

export const QUALITY_SCHEMAS = {
  qualityCriteriaSave,
  qualityCriteriaPreviewRequest,
  qualityEvalsRun,
  qualityBaselinePin,
  qualityRebaseline,
  qualityHoldoutCreate,
  qualityChangeCreate,
  qualityChangeCheck,
  qualityChangeAdopt,
  qualityChangeDecline,
  qualityChangeWithdraw,
  qualityChangeRollback,
  qualityOverview,
  qualityCriteria,
  qualityCriterion,
  qualityCriteriaPreview,
  qualityEvalRuns,
  qualityEvalRun,
  qualityTrends,
  qualityCases,
  qualityHoldoutUses,
  qualityChanges,
  qualityChange,
  qualityAgreement,
  qualityProof,
} as const;
