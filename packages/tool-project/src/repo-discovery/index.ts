/**
 * `@crewhaus/tool-project/repo-discovery`: the bounded, no-exec collector, its inclusion and
 * omission manifest, the project store, discovery for one harness and the usage file it
 * reads, the issue read an adoption takes, and the weekly report (module brief 336).
 *
 * Every excerpt it stores was classified at TrustOrigin `source` first. A package that
 * imports this entry hands that text on: it classifies again wherever the text reaches a
 * model, as the project tools do.
 */
export {
  type Classify,
  type CollectPolicy,
  type CollectTree,
  type Collected,
  type Excerpt,
  type IssueRead,
  type ManifestEntry,
  type ProjectMapData,
  type RepositoryCollected,
  type StoredChunk,
  chunksOf,
  collectDocuments,
  collectIssues,
  collectRepository,
  collectText,
  holdsSecret,
} from "./collect";
export {
  type BindingOutcome,
  type DiscoverAnswer,
  type DiscoverDeps,
  type DiscoverRefusal,
  GITHUB_SERVER,
  type HostDeps,
  type SyncResult,
  bindingForRepo,
  discoverProject,
  issueSource,
  syncBinding,
} from "./discover";
export { PROJECT_PARSERS } from "./parsers";
export {
  ABSENCE_LINES,
  HARNESS_SUMMARY_HEADING,
  type ReportBudget,
  type ReportOptions,
  buildReport,
  isoWeekOf,
  renderReport,
  reportSectionText,
  reportText,
  weekBounds,
} from "./report";
export { COMPARED_INSTRUMENT_FIELDS, type QualityTrend, qualityTrends } from "./quality";
export {
  DISCOVER_DEADLINE_MS,
  DOCUMENT_CAPS,
  type DocumentCaps,
  INCLUSION_RULES,
  OMISSION_WORDS,
  REPOSITORY_CAPS,
  type RepositoryCaps,
  USAGE_CAPS,
  inclusionOf,
} from "./rules";
export {
  type ManifestFile,
  type Picks,
  type ProjectActor,
  type ProjectStore,
  type ReportModel,
  type ReportSummary,
  type SourceBody,
  type SourceEntry,
  type SourceLine,
  type SourcesRead,
  projectStore,
} from "./store";
export { bindingNextStep, usageNextStep } from "./next-step";
export { usageLeftOut, usageNote } from "./usage";
