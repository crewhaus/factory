/**
 * Holds each quality schema to its type in the main entry, at
 * compile time, with the helpers `type-checks.ts` defines and proves.
 */
import type { z } from "zod";
import type * as T from "../index.js";
import type * as S from "./quality.js";
import type { Expect, Same } from "./type-checks.js";

export type QualitySchemaTypeChecks = [
  Expect<Same<z.infer<typeof S.qualityCriteriaSave>, T.QualityCriteriaSaveRequest>>,
  Expect<Same<z.infer<typeof S.qualityCriteriaPreviewRequest>, T.QualityCriteriaPreviewRequest>>,
  Expect<Same<z.infer<typeof S.qualityEvalsRun>, T.QualityEvalsRunRequest>>,
  Expect<Same<z.infer<typeof S.qualityBaselinePin>, T.QualityBaselinePinRequest>>,
  Expect<Same<z.infer<typeof S.qualityRebaseline>, T.QualityRebaselineRequest>>,
  Expect<Same<z.infer<typeof S.qualityHoldoutCreate>, T.QualityHoldoutCreateRequest>>,
  Expect<Same<z.infer<typeof S.qualityChangeCreate>, T.QualityChangeCreateRequest>>,
  Expect<Same<z.infer<typeof S.qualityChangeCheck>, T.QualityChangeCheckRequest>>,
  Expect<Same<z.infer<typeof S.qualityChangeAdopt>, T.QualityChangeAdoptRequest>>,
  Expect<Same<z.infer<typeof S.qualityChangeDecline>, T.QualityChangeDeclineRequest>>,
  Expect<Same<z.infer<typeof S.qualityChangeWithdraw>, T.QualityChangeWithdrawRequest>>,
  Expect<Same<z.infer<typeof S.qualityChangeRollback>, T.QualityChangeRollbackRequest>>,
  Expect<Same<z.infer<typeof S.qualityOverview>, T.QualityOverview>>,
  Expect<Same<z.infer<typeof S.qualityCriteria>, T.QualityCriteria>>,
  Expect<Same<z.infer<typeof S.qualityCriterion>, T.QualityCriterion>>,
  Expect<Same<z.infer<typeof S.qualityCriteriaPreview>, T.QualityCriteriaPreview>>,
  Expect<Same<z.infer<typeof S.qualityEvalRuns>, T.QualityEvalRuns>>,
  Expect<Same<z.infer<typeof S.qualityEvalRun>, T.QualityEvalRun>>,
  Expect<Same<z.infer<typeof S.qualityTrends>, T.QualityTrends>>,
  Expect<Same<z.infer<typeof S.qualityCases>, T.QualityCases>>,
  Expect<Same<z.infer<typeof S.qualityHoldoutUses>, T.QualityHoldoutUses>>,
  Expect<Same<z.infer<typeof S.qualityChanges>, T.QualityChanges>>,
  Expect<Same<z.infer<typeof S.qualityChange>, T.QualityChange>>,
  Expect<Same<z.infer<typeof S.qualityAgreement>, T.QualityAgreement>>,
  Expect<Same<z.infer<typeof S.qualityProof>, T.QualityProof>>,
];
