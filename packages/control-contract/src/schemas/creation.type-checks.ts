/**
 * Holds each creation schema to its type in the main entry, at compile time, with the
 * helpers `type-checks.ts` defines and proves.
 */
import type { z } from "zod";
import type * as T from "../index.js";
import type * as S from "./creation.js";
import type { Expect, Same } from "./type-checks.js";

export type CreationSchemaTypeChecks = [
  Expect<Same<z.infer<typeof S.specSchemaView>, T.SpecSchemaView>>,
  Expect<Same<z.infer<typeof S.connectionView>, T.ConnectionView>>,
  Expect<Same<z.infer<typeof S.connectionList>, T.ListEnvelope<T.ConnectionView>>>,
  Expect<Same<z.infer<typeof S.connectionAnswer>, T.ConnectionAnswer>>,
  Expect<Same<z.infer<typeof S.connectionAddRequest>, T.ConnectionAddRequest>>,
  Expect<Same<z.infer<typeof S.connectionBindRequest>, T.ConnectionBindRequest>>,
  Expect<Same<z.infer<typeof S.repositoryBindingView>, T.RepositoryBindingView>>,
  Expect<Same<z.infer<typeof S.projectDiscoverRequest>, T.ProjectDiscoverRequest>>,
  Expect<Same<z.infer<typeof S.projectExcludeRequest>, T.ProjectExcludeRequest>>,
  Expect<Same<z.infer<typeof S.projectSourceView>, T.ProjectSourceView>>,
  Expect<Same<z.infer<typeof S.projectChunkView>, T.ProjectChunkView>>,
  Expect<Same<z.infer<typeof S.projectSourceList>, T.ProjectSourceList>>,
  Expect<Same<z.infer<typeof S.projectSourceAnswer>, T.ProjectSourceAnswer>>,
  Expect<Same<z.infer<typeof S.projectOutcomesAnswer>, T.ProjectOutcomesAnswer>>,
  Expect<Same<z.infer<typeof S.projectReportsAnswer>, T.ProjectReportsAnswer>>,
  Expect<Same<z.infer<typeof S.projectReportRef>, T.ProjectReportRef>>,
  Expect<Same<z.infer<typeof S.projectReportSection>, T.ProjectReportSection>>,
  Expect<Same<z.infer<typeof S.projectReportAnswer>, T.ProjectReportAnswer>>,
  Expect<Same<z.infer<typeof S.projectUsageAnswer>, T.ProjectUsageAnswer>>,
  Expect<Same<z.infer<typeof S.projectUsageConnectRequest>, T.ProjectUsageConnectRequest>>,
  Expect<Same<z.infer<typeof S.projectCommandAnswer>, T.ProjectCommandAnswer>>,
  Expect<Same<z.infer<typeof S.creationCatalogAnswer>, T.CreationCatalogAnswer>>,
  Expect<Same<z.infer<typeof S.creationSummary>, T.CreationSummary>>,
  Expect<Same<z.infer<typeof S.creationSessionView>, T.CreationSessionView>>,
  Expect<Same<z.infer<typeof S.creationSessionAnswer>, T.CreationSessionAnswer>>,
  Expect<Same<z.infer<typeof S.creationStartRequest>, T.CreationStartRequest>>,
  Expect<Same<z.infer<typeof S.creationSourceRequest>, T.CreationSourceRequest>>,
  Expect<Same<z.infer<typeof S.creationUploadRequest>, T.CreationUploadRequest>>,
  Expect<Same<z.infer<typeof S.creationIntentRequest>, T.CreationIntentRequest>>,
  Expect<Same<z.infer<typeof S.creationAnswerRequest>, T.CreationAnswerRequest>>,
  Expect<Same<z.infer<typeof S.creationAgreementRequest>, T.CreationAgreementRequest>>,
  Expect<Same<z.infer<typeof S.creationGenerateRequest>, T.CreationGenerateRequest>>,
  Expect<Same<z.infer<typeof S.creationCleanupRequest>, T.CreationCleanupRequest>>,
  Expect<Same<z.infer<typeof S.creationCommandAnswer>, T.CreationCommandAnswer>>,
  Expect<Same<z.infer<typeof S.specFileView>, T.SpecFileView>>,
  Expect<Same<z.infer<typeof S.specCommitRequest>, T.SpecCommitRequest>>,
  Expect<Same<z.infer<typeof S.specCommitAnswer>, T.SpecCommitAnswer>>,
  Expect<Same<z.infer<typeof S.specDraftRow>, T.SpecDraftRow>>,
  Expect<Same<z.infer<typeof S.specDraftAnswer>, T.SpecDraftAnswer>>,
  Expect<Same<z.infer<typeof S.creationList>, T.ListEnvelope<T.CreationSummary>>>,
  Expect<Same<z.infer<typeof S.specDraftList>, T.ListEnvelope<T.SpecDraftRow>>>,
];
