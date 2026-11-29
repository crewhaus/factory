/**
 * `@crewhaus/control-records`: the file layer under the shared control core (#507, #513).
 * Every primitive takes a containment root and record paths relative to it. Reads take no
 * lock and create nothing. It spawns no process and opens no socket, so a compiled daemon
 * can import it. Each export's docblock names its first consumer.
 */
export {
  type ControlPaths,
  type Ledger,
  type RecordSource,
  type RecordsAt,
  attentionActionsLedger,
  controlPaths,
  harnessLedger,
  runsLedger,
} from "./paths";
export {
  type AppendAnswer,
  type AppendClaimAnswer,
  type CasAnswer,
  type CasPrecondition,
  type ClaimContent,
  type ClaimList,
  type ExpireAnswer,
  type FoldAnomaly,
  type FoldAnswer,
  type FoldGap,
  type FoldedObject,
  type LedgerRecord,
  type LockedAppend,
  type PublishAnswer,
  append,
  appendClaim,
  casAppend,
  casAppendLocked,
  foldStates,
  publishClaim,
  readClaim,
  withLedgerLock,
  expireClaim,
  expireClaimHeldBy,
  listClaims,
} from "./ledger";
export { type DropAnswer, dropSegmentsBefore } from "./retention";
export {
  type TouchedLayout,
  type TouchedSessions,
  readTouchedSessions,
  touchedUndetermined,
} from "./people";
export { type IoTap, _setIoTapForTest } from "./io";
export { appendRecord, openRecordFd, readAt, readRecordFile } from "./io";
export { CHUNK_BYTES } from "./lines";
export {
  type RetainedSegments,
  _setRollBytesForTest,
  retainedSegments,
  segmentRel,
} from "./segments";
export {
  CACHE_INDEX_DIR,
  type FleetAppend,
  type FleetState,
  type FleetStateRead,
  type IndexRead,
  RESERVED_INDEX_NAMES,
  appendFleetChanges,
  fleetChangesLedger,
  isProjectionName,
  keepFleetSegments,
  projectionRel,
  readFleetState,
  readIndexRecord,
  takeNudgeMarkers,
  writeIndexRecord,
  writeNudgeMarker,
} from "./cache-index";
export {
  type LedgerPage,
  type PageGap,
  type PageItem,
  type TailGap,
  type TailOptions,
  type TailRead,
  readPage,
  readTail,
} from "./tail";
export {
  type GapEdge,
  type ResumeAnswer,
  type ResumeCaps,
  type ResumeItem,
  type ResumeSources,
  advanceVector,
  positionsAtEnd,
  resume,
  snapshotAt,
} from "./cursor";
export {
  CHANNEL_CONVERSATION_LABEL,
  CHANNEL_MESSAGE_LABEL,
  CHANNEL_SENDER_LABEL,
  CONSEQUENCES_LABEL,
  DELEGATION_HOST_LABEL,
  DELEGATION_TERMS_LABEL,
  type DigestKeyRead,
  ensureDigestKey,
  keyedDigest,
  readDigestKey,
  rotateDigestKey,
  LOCAL_ACTOR_LABEL,
  RUN_SUBJECT_LABEL,
  storedLocalActor,
  subjectRefOf,
} from "./digest";
export {
  type PreparingRun,
  RUN_ROW_PAGE_LINES,
  type RunHolder,
  type SettleAnswer,
  type UnstartedClose,
  appendPreparingRun,
  newestRunRows,
  settleUnstartedRun,
} from "./runs";
export {
  type OperatorDeployment,
  type OperatorIntake,
  type OperatorRead,
  type OperatorReader,
  type OperatorRecord,
  type OperatorVerdict,
  createOperatorReader,
  operatorVerdict,
  readOperatorRecord,
  refreshOperatorRecord,
} from "./operator";
export { type OperatorChange, type OperatorWrite, writeOperatorRecord } from "./operator-write";
export { type ApproverRead, createApproverReader, readApproverProjection } from "./approvers";
export { type IntakeReason, type IntakeVerdict, intakeVerdict } from "./intake";
export { intakeRoot, registerIntakeRoot, unregisterIntakeRoot } from "./intake-root";
export { type Heartbeat, type HeartbeatWrite, readHeartbeat, writeHeartbeat } from "./heartbeat";
export {
  type HeldLease,
  type LeaseHead,
  type LeaseHolder,
  type LeaseOptions,
  type LeaseProbe,
  type LeaseRead,
  type LeaseRecord,
  type LeaseRefused,
  type WithLeaseAnswer,
  acquireMutatingLease,
  readMutatingLease,
  withMutatingLease,
  defaultLeaseProbe,
  holderProvablyDead,
} from "./lease";
export {
  parseProcBtime,
  parseProcStartTime,
  parsePsLstart,
  systemLeaseProbe,
} from "./process-start";
export { type RunnableMode, type RunnableVerdict, assertRunnable } from "./runnable";
export {
  type DeploymentsRead,
  type HarnessIdentity,
  type HarnessIdentityRead,
  type IdentityWrite,
  deploymentsLedger,
  readDeployments,
  readHarnessIdentity,
  writeHarnessIdentity,
} from "./deployments";
export {
  type DelegationLogRead,
  type DelegationLogSection,
  type DelegationScopeChoice,
  type OpenClaim,
  appendDelegationLog,
  claimedLog,
  createDelegationReader,
  delegationLogLedger,
  delegationLogLineOf,
  delegationRuleOf,
  delegationsLedger,
  isDelegationTerms,
  openClaims,
  readDelegationLog,
  readDelegations,
  ruleUses,
  withDelegationLog,
} from "./delegations";
export type { CachedReader } from "./fail-closed";
export {
  ACTION_DECISION_TTL_MS,
  type ActionDecisionRow,
  type OpenActionDecision,
  actionDecisionOf,
  actionDecisionOverdue,
  actionDecisionState,
  openActionDecision,
  readActionDecisions,
  type ChangeAdoptionRow,
  type ChangeAdoptionSubjectRow,
  DEPLOY_QUORUM_TTL_MS,
  type DeployQuorumRow,
  type LedgerRead,
  PROPOSAL_TTL_MS,
  type ProposalRow,
  type StandingRuleReason,
  type StandingRuleRow,
  changeAdoptionOf,
  changeAdoptionState,
  createStandingRuleReader,
  decisionsLedger,
  deployQuorumOf,
  deployQuorumState,
  proposalOf,
  proposalState,
  readChangeAdoptions,
  readDeployQuorums,
  readProposals,
  readStandingRules,
  ruleIsLive,
  standingRuleOf,
  standingRulesLedger,
} from "./standing-rules";
