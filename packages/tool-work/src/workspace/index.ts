/**
 * `@crewhaus/tool-work/workspace`: an accepted work item as one checked pull request from an
 * isolated checkout (module brief 333). The engine ({@link createWorkspaceEngine}), the
 * bindings the active build declares, the acceptance check, what may leave, the one pull
 * request tracker, and the views Home and the CLI read.
 */
export {
  ACCEPTANCE_DOES_NOT_MEET,
  ACCEPTANCE_MEETS,
  type AcceptanceAnswer,
  type AcceptanceInput,
  type AcceptanceJudge,
  type AcceptanceJudgeAnswer,
  JUDGE_DIFF_MAX,
  acceptanceCheck,
  changeText,
} from "./acceptance";
export {
  type AcceptanceJudgeConfig,
  type ActiveBindingsRead,
  type BindingsFile,
  type DeclaredIntent,
  NOT_ACTIVE_BINDINGS,
  NO_BINDINGS,
  type RepositoryBinding,
  WORKSPACES_DIR,
  WorkspaceConfigError,
  _resetWorkspaceBindings,
  acceptanceIntent,
  acceptanceJudgeConfig,
  activeBindings,
  activeBindingsIfReadable,
  activeBindingsOrProblem,
  activeBuildBindings,
  assertHarnessCwd,
  bindWorkspaceRepositories,
  bindingDirOf,
  ensureBindingDir,
  bindingsFileOf,
  isBranch,
  noActiveBindings,
  parseWorkspaceConfig,
  processBindings,
  readActiveBindings,
  writeBindings,
} from "./bindings";
export {
  type CheckAnswer as CheckRunAnswer,
  type CheckInput,
  type CheckResult,
  type CheckRunner,
  type ChecksAnswer,
  NO_SANDBOX_REMEDY,
  checkImageFor,
  checkName,
  runDeclaredChecks,
  checkPlaceFor,
  checkRunnerFor,
  localCheckRunner,
  sandboxCheckRunner,
} from "./checks";
export {
  CODEHOST_EGRESS_POLICY,
  type EgressHit,
  credentialValues,
  scanLineage,
  scanSecrets,
  secretIn,
} from "./egress";
export {
  type BindingSyncAnswer,
  type CheckAnswer,
  type CheckAnswerView,
  type EngineActor,
  type EngineDeps,
  type LimitsPort,
  type OpenAnswer,
  type OverLimits,
  type PreviewAnswer,
  type PublishAnswer,
  type PublishInput,
  type SyncBinding,
  type WorkspaceEngine,
  WorkspaceError,
  type WorkspaceRefusal,
  createWorkspaceEngine,
  ownWordsOf,
} from "./engine";
export {
  type AddedLine,
  type DiffStat,
  type GitPort,
  SHA_RE,
  gitIsRecent,
  networkGitEnv,
  parseAddedLines,
  parseNumstat,
} from "./git";
export { ACCEPTANCE_RUBRIC, createAcceptanceJudge } from "./judge";
export {
  type ApplyAnswer,
  ENDED_WATCH_MS,
  type SyncAnswer,
  type SyncDeps,
  applyPullEvent,
  syncOutcomes,
} from "./outcomes";
export {
  OVER_LIMITS_TOOL,
  type OverLimitsApprovals,
  overLimitsInput,
  overLimitsPort,
  raiseOverLimits,
} from "./limits";
export {
  type PublishText,
  type RevertBodyInput,
  mergeComment,
  mergeCommitText,
  pullBody,
  pullTitle,
  revertBody,
  revertTitle,
} from "./pr-body";
export { publicHomeLink, publicHomeOrigin } from "./home-link";
export type {
  HeldOutAnswer,
  HeldOutResult,
  MergeActor,
  MergeAnswer,
  MergeChange,
  MergeFilesNote,
  MergeOps,
  MergeRefusal,
  RevertAnswer,
} from "./merge";
export {
  type BlobRead,
  type CloneReader,
  type CommitList,
  type CommitSubject,
  type CredentialPurpose,
  TREE_CAP,
  type TreeEntry,
  type TreeListing,
  cloneReader,
  bindingConnectionRemoved,
  type BuildBindings,
  connectionCredential,
  harnessHangarRoot,
  removedConnectionMessage,
  connectionCredentialEnvs,
  managedCloneProblem,
  parseTree,
} from "./reader";
export {
  type MergeJudge,
  checksDirOf,
  mergeJudgeDigest,
  readCheckFile,
  worktreeNameOf,
} from "./records";
export { attemptView, workspaceSummaries, workspaceView } from "./view";

// The code host's pull request reads a merge decides on, over the engine's own credential
// (`WorkspaceEngine.withHost`), so a caller reaches them through this package alone.
export {
  type BranchRule,
  type CommitCheck,
  type MergeMethod,
  type PullFile,
  type PullInfo,
  branchRules,
  branchTip,
  commitChecks,
  getPull,
  pullCommits,
  pullFiles,
  skipsChecks,
} from "@crewhaus/tool-codehost/pulls";
