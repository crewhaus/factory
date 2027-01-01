/**
 * `@crewhaus/harness-supervisor` — the process layer.
 *
 * Everything about running a harness as a supervised process lives here and
 * nowhere else: the per-shape spawn contracts, the harness-local runfiles
 * and run ledger, pid-reuse-safe liveness and adoption, durable log capture
 * with the TraceEvent pump and the credential scrubber, exit classification
 * and the restart policy, the port ledger, the preflight gate, and the
 * mutating-job queue.
 *
 * It is a LIBRARY: no CLI, no HTTP, no process-global state. The manager
 * server and the `crewhaus daemon` verbs drive it, and every side-effecting
 * dependency (process ops, clock, plan builder, gate, scrubber, id minter)
 * is injected so the whole machine can be tested without spawning a
 * harness.
 */

export type {
  Clock,
  DaemonRunfile,
  EnvOverride,
  RetentionPolicy,
  RunClass,
  RunKind,
  RunLedgerEntry,
  RunLedgerPatch,
  StartLock,
  SupervisionState,
} from "./types";
export {
  CONTROL_TOKEN_NAME,
  DEFAULT_RETENTION,
  LOGS_DIR_NAME,
  RUN_DIR_SEGMENTS,
  RUN_LEDGER_NAME,
  RUNFILE_NAME,
  RUNFILE_VERSION,
  START_LOCK_NAME,
  START_TIME_TOLERANCE_MS,
  systemClock,
} from "./types";

export type {
  CommandRunner,
  PosixProcessOpsOptions,
  ProcessOps,
  SpawnRequest,
  ProcessMark,
  SpawnStdio,
  SpawnedProcess,
  WindowsProcessOpsOptions,
} from "./process-ops";
export {
  argvFingerprint,
  argvMatchesCommandLine,
  createPosixProcessOps,
  createProcessOps,
  createWindowsProcessOps,
  parseProcBtime,
  parseProcCmdline,
  parseProcStartTime,
  parsePsLstart,
  parseWindowsStartTime,
  processMark,
  startTimesMatch,
} from "./process-ops";

export type { PruneResult, RunLedgerView } from "./runfiles";
export {
  acquireStartLock,
  appendRunLedger,
  clearRunfile,
  controlTokenPath,
  ensureRunDir,
  logsDir,
  newRunId,
  patchRunLedger,
  prunedRunsPath,
  pruneRuns,
  readPrunedRuns,
  readRetentionPolicy,
  readRunLedger,
  readRunLedgerView,
  readRunfile,
  readStartLock,
  recentRuns,
  recentRunsView,
  releaseStartLock,
  RUN_ID_RE,
  RUN_LEDGER_READ_MAX_BYTES,
  runCursorPath,
  runDir,
  runEventsPath,
  runIndexPath,
  runfileExists,
  runfilePath,
  runLogPath,
  runPumpLockPath,
  START_LOCK_MAX_AGE_MS,
  startLockIsStale,
  startLockPath,
  writeRunfile,
} from "./runfiles";

export type {
  AdoptOptions,
  AdoptionResult,
  LivenessFailure,
  LivenessVerdict,
  RunfileObservation,
} from "./adoption";
export { adoptRunning, observeRunfile, verifyRunfile } from "./adoption";
export { type RebootReason, type RebootVerdict, rebootVerdict } from "./reboot";
export {
  HOST_PROBE_TIMEOUT_MS,
  type HostFacts,
  type HostProbeAnswer,
  type HostProbeExec,
  PMSET_ARGV,
  SUSPEND_ARGV,
  defaultHostProbeExec,
  lingerArgv,
  readHostFacts,
} from "./host-facts";
export {
  MACHINE_ID_TIMEOUT_MS,
  type MachineIdSources,
  machineDigest,
  machineId,
  readMachineId,
} from "./machine-id";

export type { EnvScrubberOptions, Scrubber } from "./scrub";
export {
  composeScrubbers,
  createEnvScrubber,
  MIN_SCRUBBED_VALUE_LENGTH,
  NON_SECRET_ENV_KEYS,
  noopScrubber,
  scrubDeep,
} from "./scrub";

export type {
  Drained,
  LeaseJudge,
  LeaseProbe,
  LeaseSighting,
  LeaseWatch,
  LogPump,
  LogPumpOptions,
  LogTailOptions,
  PumpCursor,
  PumpLease,
  PumpResult,
  RunIndexEntry,
} from "./trace-pump";
export {
  commandArgvOf,
  completeUtf8Length,
  CONTROL_ANNOUNCE_RE,
  createLogPump,
  DEFAULT_MAX_CHUNK_BYTES,
  drain,
  EPHEMERAL_EVENT_KINDS,
  LOG_TAIL_LINES,
  LOG_TAIL_MAX_CHARS,
  looksLikeEvent,
  parseAnnouncedControlPort,
  PUMP_HELD_REPORT_MS,
  PUMP_LEASE_PROBE,
  PUMP_LEASE_TTL_MS,
  ownCommandArgv,
  parseRunIndex,
  pumpLeaseUnproven,
  pumpLockPathFor,
  RUN_EVENTS_REPLAY_MAX_BYTES,
  RUN_INDEX_MAX_BYTES,
  runIndexPathFor,
  readCursor,
  readPumpLease,
  readLogTail,
  readLogTailLines,
  replayNewestRunEvents,
  replayRunEvents,
  RUNIDLESS_EVENT_KINDS,
  scanBalanced,
  tailLines,
  writeCursor,
} from "./trace-pump";

export type {
  ApiRunInput,
  BinResolverDeps,
  BundleLocation,
  EnvChain,
  EnvFileRef,
  EnvMode,
  LoadEnvChainOptions,
  RunOptions,
  SpawnEnv,
  SpawnEnvInput,
  SpawnPlan,
  SpawnPlanInput,
} from "./spawn-contracts";
export type {
  ManagerHook,
  ManagerHookName,
  ManagerHooks,
  ManagerSettings,
} from "./manager-settings";
export {
  DEFAULT_HOOK_TIMEOUT_MS,
  MANAGER_HOOK_NAMES,
  MANAGER_SETTINGS_SEGMENTS,
  parseManagerHook,
  readManagerBlock,
  readManagerSettings,
} from "./manager-settings";

export type { BundleFreshness } from "./bundle-freshness";
export {
  BUNDLE_MANIFEST_NAME,
  BUNDLE_STAMP_KEY,
  bundleFreshness,
  hashSpecSource,
  readBundleStamp,
} from "./bundle-freshness";

export type {
  CommandOutcome,
  CompileForecast,
  HookRunLog,
  HookRunRecord,
  PrepareDeps,
  PrepareOutcome,
  PrepareRefusal,
  PrepareRunner,
  PrepareRunnerOptions,
  PrepareStage,
  RestoreOutcome,
  RunCommandInput,
  CompileMode,
} from "./prepare";
export {
  bundleStaleness,
  compileActiveRevision,
  compileIfStale,
  SAVED_NOT_ACTIVE_NOTE,
  SPEC_UNREAD_NOTE,
  compileOutDir,
  createPrepareRunner,
  forecastCompile,
  formatPrepareRefusal,
  HOOK_OUTPUT_LINES,
  hookLogPath,
  installPackages,
  readHookRunLog,
  recordHookRun,
  resolveHookCommand,
  restoreActiveBuild,
  runManagerHook,
  runPrepareCommand,
} from "./prepare";
export {
  API_RUN_SHAPES,
  BRIEF_TARGETS,
  BUN_DOTENV_FILES,
  BUNDLE_DIR_CANDIDATES,
  dotenvAssignedNames,
  isLoaderEnvKey,
  loaderKeysInEnvFiles,
  LOADER_ENV_KEYS,
  LOADER_ENV_PREFIXES,
  SHARED_ENV_BYTES_MAX,
  SHARED_ENV_FILES_MAX,
  rootBundleCompiled,
  buildSpawnEnv,
  buildSpawnPlan,
  DEDUP_STORE_ENV,
  supervisedDedupStore,
  cliTwin,
  DAEMON_ENTRY_TARGETS,
  ENV_FILENAMES,
  envFilenamesFor,
  envModeOf,
  entryFileFor,
  findHarnessRoot,
  findSpecPath,
  GRAPH_RESUME_CHECKPOINT_ENV,
  homeCrewhausArgv,
  isInside,
  isSupervisedClass,
  loadEnvChain,
  OVERRIDE_ENV_KEYS,
  parseEnvText,
  unquoteEnvValue,
  readsBriefOnStdin,
  resolveBundle,
  resolveCrewhausBin,
  runClassFor,
  runKindFor,
  runOptionFlags,
  SESSION_ID_RE,
  shellQuote,
  SPEC_FILENAMES,
  SpawnPlanError,
  stampEnv,
} from "./spawn-contracts";

export type { AllocateRequest, PortClaim, PortLedger, PortProbe, PortRole } from "./ports";
export {
  createPortLedger,
  DEFAULT_PORT_SPAN,
  defaultPortProbe,
  PortCollisionError,
  runfilePortClaims,
} from "./ports";

export type {
  ClassifyExitInput,
  ExitClassification,
  ExitDisposition,
  RestartWindow,
  RestartWindowStore,
} from "./policy";
export {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  backoffDelayMs,
  classifyExit,
  createRestartWindow,
  MAX_RESTARTS_PER_WINDOW,
  PARKED_EXIT_CODE,
  RESTART_WINDOW_MS,
  STOP_GRACE_MS,
  TERMINAL_EXIT_CODES,
} from "./policy";

export type { GateDecision, GateOptions, RunGateOptions } from "./gate";
export {
  evaluateGate,
  formatGateRefusal,
  harnessHookDisclosures,
  isUnforceable,
  runPreflightGate,
  UNFORCEABLE_AREAS,
} from "./gate";

export type {
  CancellableChild,
  HarnessJob,
  HarnessMutex,
  HarnessSubmitInput,
  JobQueue,
  JobQueueOptions,
  JobRecord,
  JobRunContext,
  JobRunner,
  JobState,
  JobStore,
  SubmitInput,
  WorkspaceJob,
  WorkspaceSubmitInput,
} from "./queue";
export {
  createFileJobStore,
  createHarnessMutex,
  createJobQueue,
  createMemoryJobStore,
  DEFAULT_JOB_CONCURRENCY,
  DEFAULT_JOB_SHUTDOWN_DEADLINE_MS,
  DEFAULT_JOB_STOP_GRACE_MS,
  isReadOnlyJob,
  isWorkspaceJob,
  jobRowProblem,
  processOpsChild,
  READ_ONLY_JOB_KINDS,
} from "./queue";

export type {
  ChildFate,
  ShutdownJobs,
  ShutdownOptions,
  ShutdownReport,
  ShutdownSupervisor,
  StoppedChild,
  SupervisedChild,
} from "./shutdown";
export {
  runManagerShutdown,
  SHUTDOWN_DEADLINE_MS,
  SHUTDOWN_GRACE_MS,
  shutdownFate,
  shutdownReportLines,
} from "./shutdown";

export type {
  HarnessSupervisor,
  RunForensics,
  StartResult,
  StopResult,
  SupervisorEvent,
  SupervisorOptions,
  SupervisorSnapshot,
} from "./supervisor";
export type { AdmitAnswer } from "./supervisor";
export {
  createHarnessSupervisor,
  DEFAULT_PUMP_INTERVAL_MS,
  DEPLOYMENT_ID_ENV,
  INTAKE_PAUSE_IGNORED_ENV,
  SPEC_HASH_ENV,
} from "./supervisor";

export type { ActiveBuildCheck, ActiveDeployment } from "./active-build";
export {
  activeDeployment,
  artifactOf,
  BUILD_NOT_ACTIVE_MESSAGE,
  buildLinkMessage,
  buildLinkRefusal,
  launchedEntryOf,
  NO_ACTIVE_BUILD_ACTIVATE_MESSAGE,
  NO_ACTIVE_BUILD_MESSAGE,
  resolvedEntryOf,
  SPEC_NOT_ACTIVE_MESSAGE,
  verifyActiveBuild,
} from "./active-build";
export type { StartDecisionInput, StartRefusal } from "./start-decision";
export { automaticSpecRefusal, decideStart, operatorRefusal } from "./start-decision";
export type {
  BuildToKeep,
  KeepOptions,
  KeptManifest,
  KeptRead,
  MaterializeAnswer,
  RetainAnswer,
} from "./artifacts";
export {
  keepLockfile,
  ARTIFACTS_DIR,
  isKept,
  KEPT_OTHERS,
  KEPT_PREPARED,
  keptSpecText,
  materializeBuild,
  installCommand,
  needsInstall,
  runtimePackagesDiffer,
  previousDeployment,
  restorable,
  retainBuild,
  verifyKept,
} from "./artifacts";
export type { RootEnding, RootOf } from "./run-rows";
export { closeExecution, openRootRun, runLedgerOff } from "./run-rows";
export { bunInstallSettings } from "./bun-config";
export type { BuildArtifact, CollectOptions } from "./build-inputs";
export {
  isSecretName,
  bootInputsOf,
  buildDigest,
  bundleDirOf,
  collectBuildFiles,
  linkEntriesOf,
  parseJsonc,
  RESOLVER_FILES,
} from "./build-inputs";

// The manager-side helpers `@crewhaus/hangar-server` used to own, moved down
// so that `crewhaus daemon` and the other heads reach them without depending
// on the HTTP server (hangar-server re-exports them for one release). Run
// detail and the job vocabulary are the `./run-detail` and `./job-kinds`
// subpaths.
export type { RegularFileRead } from "./env-read";
export {
  ENV_FILE_MAX_BYTES,
  readEnvFileText,
  readRegularFile,
  readSpecText,
} from "./env-read";
export type { HarnessEnvFiles } from "./env-file";
export {
  envNameSource,
  harnessEnvFacts,
  mergedSpawnEnv,
  readHarnessEnvFiles,
} from "./env-file";
export type { EnvWriteResult } from "./env-writer";
export {
  ENV_ASSIGN_RE,
  ENV_KEY_RE,
  ENV_STUB_RE,
  EnvWriteError,
  unsetEnvVar,
  upsertEnvVar,
} from "./env-writer";
export { harnessScrubber, spawnEnvScrubber } from "./harness-scrub";
export {
  isSafePathSegment,
  namedFromInside,
  resolveContained,
  resolveInside,
} from "./containment";
export { type ApiRootHolder, openApiRoot, removeApiRunInput } from "./run-rows";
