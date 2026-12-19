/**
 * Holds each knowledge schema to its type, at compile time, with the helpers
 * `type-checks.ts` defines and proves.
 */
import type { z } from "zod";
import type * as T from "../index.js";
import type { KnowledgeItem } from "../knowledge.js";
import type { SearchPage } from "../search.js";
import type * as S from "./knowledge.js";
import type { Expect, Same } from "./type-checks.js";

export type KnowledgeSchemaTypeChecks = [
  Expect<Same<z.infer<typeof S.knowledgeItem>, KnowledgeItem>>,
  Expect<Same<z.infer<typeof S.knowledgeSummary>, T.KnowledgeSummary>>,
  Expect<Same<z.infer<typeof S.knowledgeItemsQuery>, T.KnowledgeItemsQuery>>,
  Expect<Same<z.infer<typeof S.knowledgeItemList>, T.KnowledgeItemList>>,
  Expect<Same<z.infer<typeof S.knowledgeItemDetail>, T.KnowledgeItemDetail>>,
  Expect<Same<z.infer<typeof S.knowledgeHistory>, T.KnowledgeHistory>>,
  Expect<Same<z.infer<typeof S.knowledgeWhy>, T.KnowledgeWhy>>,
  Expect<Same<z.infer<typeof S.knowledgeItemUsage>, T.KnowledgeItemUsage>>,
  Expect<Same<z.infer<typeof S.knowledgeThredzStatus>, T.KnowledgeThredzStatus>>,
  Expect<Same<z.infer<typeof S.searchQueryRequest>["q"], T.SearchQueryRequest["q"]>>,
  Expect<
    Same<z.infer<typeof S.searchAnswer>, SearchPage & { readonly truncated?: T.ListTruncated }>
  >,
  Expect<Same<z.infer<typeof S.knowledgeCorrectRequest>, T.KnowledgeCorrectRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeForgetRequest>, T.KnowledgeForgetRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeMarkRequest>, T.KnowledgeMarkRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeReviseRequest>, T.KnowledgeReviseRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeArchiveRequest>, T.KnowledgeArchiveRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeRollbackRequest>, T.KnowledgeRollbackRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeSignalsRequest>, T.KnowledgeSignalsRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeThredzSaveRequest>, T.KnowledgeThredzSaveRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeThredzIndexRequest>, T.KnowledgeThredzIndexRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeRecordReviseRequest>, T.KnowledgeRecordReviseRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeWorkingPlanRequest>, T.KnowledgeWorkingPlanRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeWorkingPlan>, T.KnowledgeWorkingPlan>>,
  Expect<Same<z.infer<typeof S.knowledgeWorkingClearRequest>, T.KnowledgeWorkingClearRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeWorkingRestoreRequest>, T.KnowledgeWorkingRestoreRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeRetireRequest>, T.KnowledgeRetireRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeErasePlanRequest>, T.KnowledgeErasePlanRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeErasePlan>, T.KnowledgeErasePlan>>,
  Expect<Same<z.infer<typeof S.knowledgeEraseRequest>, T.KnowledgeEraseRequest>>,
  Expect<Same<z.infer<typeof S.knowledgeChanged>, T.KnowledgeChanged>>,
];
