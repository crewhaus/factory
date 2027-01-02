/**
 * `startHangarServer` — the manager server: one `Bun.serve` on loopback over
 * the machine-wide harness registry.
 *
 * M1 was read-only over harness state (registry CRUD was the only write).
 * M2 makes it a DRIVER, and every new surface is a composition of a layer
 * that already exists rather than a second implementation of it:
 *
 *   - process control ⇒ `@crewhaus/harness-supervisor` through `process.ts`
 *     (one supervisor per harness; preflight gates every spawn);
 *   - wake/drain/status ⇒ `crewhaus.control.v1` through `control-client.ts`
 *     (the bearer is read server-side and NEVER returned to the client);
 *   - approvals ⇒ `@crewhaus/session-store`'s `PendingApprovalStore`;
 *   - review ⇒ `@crewhaus/feedback-distill`'s review queue + the same
 *     adjudicating `FeedbackRecord` path `crewhaus rate --adjudicate` uses;
 *   - baselines ⇒ `@crewhaus/eval-report`'s `setBaseline`.
 *
 * Safety model enforced here:
 *   - HOST: before anything but `/healthz`, a `Host` this Home does not know
 *     answers 421 (`host-allowlist.ts`), so a page that rebinds its own name
 *     to loopback is turned away before it can spend a boot link.
 *   - AUTH: every `/api` route passes `authenticate()` from
 *     `@crewhaus/access-control` at one place (`access.ts`), then matches exactly
 *     one route-table row (none answers 404, for everyone) and is authorized for
 *     that row's permission, on the harness its `:id` names, before any handler
 *     runs. A member, a service token, a scoped token and a tab-only session act
 *     within what they hold; fleet folds count and quote only the harnesses the
 *     caller may read. A browser holds
 *     a session sealed to it, signed in through a single-use boot link or its
 *     own device key (`sign-in-routes.ts`); Home's own key (the bootstrap,
 *     `<hangarRoot>/token`) is the owner only on `<hangarRoot>/home.sock` or
 *     from a direct loopback peer with no forwarding headers, and never
 *     reaches a browser. `/healthz`, the static UI shell and the sign-in
 *     routes are the only unauthenticated surfaces. No cookies anywhere ⇒ no
 *     CSRF surface. Every page carries a strict Content-Security-Policy
 *     (`csp.ts`). `noAuth` disables the check with a logged warning, for
 *     trusted localhost dev only.
 *   - PATH SAFETY: `:id` params must match their format regexes before any
 *     filesystem work, and every harness-relative read realpath-contains
 *     inside that harness's registered dir (the registry is the allowlist).
 *     Arbitrary absolute dirs enter ONLY via `POST /api/harnesses` bodies.
 *   - READS NEVER MUTATE: session browsing is raw dir scans + tolerant
 *     JSONL parsing (never `SessionStore.list()`, whose TTL eviction
 *     deletes transcripts); memory views are fold-only. The approvals inbox
 *     folds `approvals.jsonl` with the store's own fold, which writes
 *     nothing: a polled inbox must not rewrite a ledger.
 *   - CREDENTIALS NEVER RENDER: env routes return KEY presence booleans;
 *     spec/transcript routes pass the spec-patch maskers; captured daemon
 *     output is served only through the supervisor's scrubbed paths, never
 *     by reading `logs/<runId>.log` (raw, unscrubbed by construction).
 *
 * M3 is the detail surface — the spec's write side, the memory fabric's
 * write side, the eval/dataset/feedback loops, credentials + channels +
 * security, Thredz, and the raw inspectors. It is far too many routes to
 * hand-branch, so it dispatches from ONE table (`m3-routes.ts`) through one
 * function (`runM3` below) that applies every guard above uniformly; the
 * per-area handler modules receive an already-validated `M3Context` and can
 * only be about their own subject. Each handler's docblock carries the write
 * covenant it honours.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname as osHostname, uptime, userInfo } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  type AccessSnapshotRead,
  type Authenticated,
  type DomainChecker,
  type Peer,
  type SignInHandle,
  type TokenSetup,
  ensureToken,
  loadAccessSnapshot,
  localActorOf,
  noAuthRefusal,
  openAccess,
  openDeviceRequests,
  openSignIn,
  readIngressSettings,
  readOwnerSettings,
} from "@crewhaus/access-control";
import { defaultSenders } from "@crewhaus/attention/notifications";
import { DEPLOYMENT_ID_RE, PROTOCOL_ID, mintRunId } from "@crewhaus/control-contract";
import { refreshOperatorRecord } from "@crewhaus/control-records";
import {
  AREA_RUNTIMES,
  type HomeProjection,
  type RecoverCounts,
  type RunHome,
  activateDeployment,
  activationGates,
  applyOperatorControl,
  claimRetry,
  currentLocalIdentity,
  harnessesToSweep,
  homeAuthorizeActor,
  isHarnessOwner,
  isServiceActor,
  planRetry,
  retryActorOf,
  runRefOf,
  wireControl,
  withOwnStartTime,
} from "@crewhaus/control-service";
import { agreementCommitPort, registerAgreementRevisionsHook } from "@crewhaus/creation-engine";
import type { GithubPorts, GithubServer } from "@crewhaus/github-app";
import {
  type BuildInventoryDeps,
  buildHarnessHealth,
  buildHarnessInventory,
  countOpenIncidents,
  discoverHarnesses,
  readSpecHeader,
} from "@crewhaus/harness-inventory";
import {
  HARNESS_ID_RE,
  type HangarHarnessEntry,
  type HangarRegistry,
  HarnessHeldError,
  RegistryUnreadableError,
  openHangarRegistry,
  runsOwnCode,
} from "@crewhaus/harness-registry";
import {
  type ApiRunInput,
  type GateDecision,
  type HostFacts,
  type JobRecord,
  type RunfileObservation,
  SpawnPlanError,
  type StartResult,
  type StopResult,
  cliTwin,
  createProcessOps,
  isUnforceable,
  isWorkspaceJob,
  namedFromInside,
  observeRunfile,
  readHarnessEnvFiles,
  readHostFacts,
  readRunfile,
  resolveBundle,
  runClassFor,
  runfileExists,
  shellQuote,
} from "@crewhaus/harness-supervisor";
import { EXPORT_JOB_KIND } from "@crewhaus/harness-supervisor/job-kinds";
import { type PortChecker, runPreflight } from "@crewhaus/preflight";
import { sandboxAvailableFromEnv } from "@crewhaus/sandbox";
import { type HomeSecrets, type KeychainPort, createHomeSecrets } from "@crewhaus/secrets-manager";
import {
  type AccessView,
  type Caller,
  type HomeAccess,
  type RequestAccess,
  TAB_ONLY_MESSAGE,
  authorizeCaller,
  authorizeRequest,
  bootstrapKeyMismatch,
  callerOf,
  checkAccess,
  contentVisibleToRequest,
  currentRequestAccess,
  harnessTarget,
  isOwnerCaller,
  permissionRefusal,
  refusalOf,
  refusalResponse,
  registerHomeDomain,
  requestAccessFor,
  requestAllows,
  systemAccess,
  visibleToRequest,
  withRequestAccess,
  withholdPeople,
} from "./access";
import { currentBaselines, pinBaseline, pinSession, readPins } from "./actions";
import {
  type ActivityHarness,
  DEFAULT_ACTIVITY_WINDOW_MS,
  activityDigest,
  parseSince,
  recoveryItems,
} from "./activity";
import { advisorSweepItems } from "./advisor";
import {
  type ApprovalHarness,
  approvalsInbox,
  inputShown,
  isApprovalId,
  pendingApprovalsOf,
  refusedDecisionMessage,
  resolveApproval,
} from "./approvals";
import { type AssistantOptions, createAssistant } from "./assistant/service";
import { isPerson, mayMoveBars } from "./bars";
import { bundleFreshness } from "./bundle-freshness";
import { compileJobArgv } from "./compile-job";
import { connectionEventsProjection } from "./connection-events";
import {
  DEFAULT_HANGAR_PORT,
  HANGAR_SERVER_VERSION,
  PROTOCOL_V,
  SAFE_SEGMENT_RE,
  SSE_IDLE_TIMEOUT_SECONDS,
} from "./constants";
import {
  type ControlClient,
  type ControlRefusal,
  type ControlResult,
  createControlClient,
  isControlLane,
  knownControlPort,
} from "./control-client";
import { foldHarnessCosts } from "./costs";
import { SHELL_HEADERS } from "./csp";
import { deploymentsView } from "./deployments";
import { mergedSpawnEnv } from "./env-file";
import { readRunEntries } from "./eval-files";
import { evalJobOptions, launchOffers } from "./eval-inputs";
import {
  type EvalHealth,
  evalHealth,
  evalHealthyFlag,
  evalRunView,
  evalSampleView,
  evalsAnswerOf,
  evalsView,
  isRunId,
} from "./evals";
import { type GithubServing, flowResults, githubArea, githubCallback, githubPages } from "./github";
import {
  GROUP_VERBS,
  type GroupPlan,
  type GroupPlanMember,
  groupPlan,
  isGroupVerb,
  runGroup,
} from "./group-ops";
import { harnessPathOf, isWithin, realOr } from "./harness-paths";
import { createHarnessSignals } from "./harness-signals";
import {
  type HealthPreflightItem,
  type HealthResult,
  cadenceToMs,
  computeHealth,
  dreamOverdue,
} from "./health";
import { APPROVERS_UNSYNCED, homeApproverReader, homeListInPlace } from "./home-approvers";
import { allowedHosts, hostAllowed, misdirected } from "./host-allowlist";
import { HttpError, errResponse, json, refusalAnswer } from "./http";
import { createIngress } from "./ingress";
import { type IngressFetch, createAddressCheck, webhookAddressProblem } from "./ingress-health";
import {
  type IngressAddress,
  type IngressListener,
  createIngressListener,
} from "./ingress-listener";
import { readJsonCapped } from "./jsonl";
import { thredzArticlesIndexed } from "./knowledge-backends";
import { homeObserver } from "./knowledge-observe";
import { withSuccessor } from "./legacy-successors";
import {
  HOME_SOCKET,
  PROXY_SOCKET,
  bindSocket,
  isLoopbackHostname,
  isWildcardHostname,
  socketPath as socketPathOf,
  socketsSupported,
  unlinkSocket,
} from "./listeners";
import { type M3Context, type M3Harness, requireBoolean, requireString } from "./m3";
import { type M3Match, matchM3 } from "./m3-routes";
import { type TextScrubber, homeAnswer, maskDeep } from "./mask";
import {
  dreamView,
  factsView,
  isMemoryArea,
  stateView,
  watchmeView,
  wikiArticle,
  wikiView,
} from "./memory";
import { createHomeNotifications, holdsWebhook, mineOf } from "./notification-ports";
import { type NotificationSinks, sendersFromSinks } from "./notifications";
import { type OmniIndex, createOmniIndex, harnessOwnerLookup, searchHome } from "./omnibox";
import {
  DEMOS_DIR_ENV,
  REGISTRY_MANAGE,
  StarterInstallError,
  demoAvailability,
  gateOnboarding,
  gateScanRoots,
  installStarter,
  recordStarter,
  suggestScanRoots,
} from "./onboarding";
import {
  type PeopleRefusal,
  type PeopleWhy,
  conversationRefusal,
  detailShown,
  forensicsShown,
  liveExecutionShown,
  namesConversation,
  peopleMarksOf,
  proofRefusal,
  requestShownOf,
  runRowsShown,
  sessionsListed,
  sessionsShownOf,
} from "./people-marks";
import { pluginEventsProjection } from "./plugin-events";
import { readPluginGrants, servedPlugins, standingFrom, waitingOn } from "./plugin-grants";
import {
  defaultPluginsDir,
  panesForHarness,
  readPaneDocument,
  readPluginInventory,
  servesHarness,
  traceObservers,
} from "./plugins";
import {
  type HarnessProcess,
  JobArgumentError,
  JobRefusedError,
  type ProcessLayer,
  createProcessLayer,
  isJobKind,
  jobArgv,
} from "./process";
import { isProofRunId, proofTenants, proofView } from "./proofs";
import {
  type HomeMode,
  type RecoveryReport,
  isSameBoot,
  lastResidentBoot,
  readRecoveryReport,
  restartAfterReboot,
  writeRecoveryReport,
} from "./reboot-recovery";
import {
  changesKnowledge,
  commandFields,
  createReceipts,
  currentCommand,
  noteNeed,
} from "./receipts";
import {
  type ReviewHarness,
  adjudicateReview,
  entryFor,
  isReviewVerdict,
  reviewInbox,
} from "./review";
import { type HarnessRollup, openRollupCache } from "./rollups";
import { type RequestMatch, matchRequest } from "./route-match";
import { type RouteRow, legacyKindPermission, twinNotesOf } from "./route-table";
import {
  isLiveFeedState,
  isSupervisorRunId,
  runDetail,
  runEventStream,
  runsView,
  safeSpawnEnvScrubber,
} from "./runs";
import { resolveInside } from "./safety";
import { type SchedulerTimers, type TickReport, createSchedulerHost } from "./scheduler-host";
import { buildSchedulersView, declaredCadences, dreamStates, readSpecYaml } from "./schedulers";
import {
  isSessionId,
  listSessions,
  reachableSessionRoot,
  readTranscript,
  readTranscriptRaw,
  touchedOf,
} from "./sessions";
import {
  type SettingsStore,
  isReadOnlyRefused,
  notificationsProblem,
  openSettingsStore,
  readOnlyExempt,
  readOnlyRefusal,
  storedAssistant,
} from "./settings";
import { SIGN_IN_ROUTES, isSignInPath, serveSignIn } from "./sign-in-routes";
import { SPEC_SECURITY_PERMISSION, placeholderIssues } from "./spec-edit";
import { readSpecFile } from "./spec-read";
import {
  BADGE_KEYS,
  badgeSupport,
  bundleCompiledWith,
  capabilityBadges,
  detailBadges,
  specView,
} from "./spec-view";
import { assetResponse } from "./static-cache";
import { wikiAuthorityOf } from "./store-layout";
import type { HomePorts } from "./sweeps";
import { type SessionContext, readThredzTasks } from "./thredz";
import { type ThredzPort, createThredzNames } from "./thredz-index";
import {
  HOME_AREAS,
  type HomeAreaRuntime,
  V1_NOT_SERVED,
  homeCompositionProblems,
  projectionsOf,
  receiversOf,
  sweepsOf,
} from "./v1/areas";
import { harnessAttentionOf } from "./v1/attention";
import type { V1Deps } from "./v1/context";
import { sessionVisibleToRequest } from "./v1/creation-sessions";
import { scopedNamer } from "./v1/decided-by";
import { decisionView } from "./v1/decisions";
import { dropLeftInputs } from "./v1/harness-jobs";
import { indexedNow } from "./v1/knowledge-index-sweep";
import { QUEUE_EXPIRY_SWEEP } from "./v1/recovery";
import { createV1Router, daemonStateOf } from "./v1/router";
import type { StreamTimings } from "./v1/stream";
import { ensureStreamCursorKey } from "./v1/stream-cursor";

export type StaticAsset = {
  readonly body: string | Uint8Array;
  readonly contentType: string;
};

export type HangarServerOptions = {
  /** TCP port; default {@link DEFAULT_HANGAR_PORT}; 0 = OS-assigned. */
  readonly port?: number;
  /** Bind host; default `127.0.0.1` (loopback-only is the M1 posture). */
  readonly hostname?: string;
  /** Hangar root (token + rollup cache); default `~/.crewhaus/hangar`. */
  readonly root?: string;
  /** Registry root passed to `openHangarRegistry` (the DIRECTORY holding
   *  `harnesses.json`); default `CREWHAUS_REGISTRY_ROOT` or `~/.crewhaus`. */
  readonly registryRoot?: string;
  /** More names this Home answers to (`--allow-host`), beside the ones it always does. */
  readonly allowHosts?: readonly string[];
  /** Disable auth entirely (logged warning; trusted localhost dev only). */
  readonly noAuth?: boolean;
  /**
   * The address `--lan` bound: invites accepted on a page served over plain HTTP make a
   * tab-only session that counts only on this address. Absent, no tab-only session is made.
   */
  readonly lanHost?: string;
  /**
   * Domain checkers for Home's domain table, by domain name: a permission `<name>.…` goes
   * to its checker, with the route's object ref. Registered under the domain rules; a
   * broken one refuses boot.
   */
  readonly domains?: Readonly<Record<string, DomainChecker>>;
  /** How Home's assistant reaches the model the owner connected. Absent: it answers nothing. */
  readonly assistant?: AssistantOptions;
  /** Prebuilt UI assets served at `/` and exact asset paths. Absent → a
   *  minimal built-in index page listing the API routes. */
  readonly assets?: Readonly<Record<string, StaticAsset>>;
  /** Base environment; defaults to `process.env`. Harness `.env` files are
   *  layered ON TOP of this for preflight/env-presence evaluation. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock (epoch ms); injected so tests are deterministic. */
  readonly now?: () => number;
  /** Warning sink; defaults to `console.warn`. */
  readonly onWarn?: (message: string) => void;
  /** Version string for `/api/version`; default the package version. */
  readonly version?: string;
  /** The M2 process layer. Supply one (built with injected `ProcessOps` +
   *  clock) to drive supervision in tests without spawning anything;
   *  omitted, the server builds a real one. */
  readonly processLayer?: ProcessLayer;
  /** The argv that runs this Home's own `crewhaus`, for the process layer the server builds
   *  (`ProcessLayerOptions.homeCrewhaus`). */
  readonly homeCrewhaus?: readonly string[];
  /** control.v1 client; injected in tests to point at a stub daemon. */
  readonly controlClient?: ControlClient;
  /** Identity recorded on approvals/review decisions made through the API. */
  readonly operator?: string;
  /** Keep-alive cadence for live run streams; default
   *  {@link SSE_HEARTBEAT_MS}. Tests shorten it to prove the frame exists
   *  without waiting out the real interval. */
  readonly sseHeartbeatMs?: number;
  /** The versioned API's event streams' pacing: keep-alive, polling, caps and timers.
   *  Tests shorten it, and drive a stream with fake timers. */
  readonly streamTimings?: StreamTimings;
  /** M4 (HM-187): start in read-only mode. Persisted settings still apply —
   *  this only forces the mode ON at boot. */
  readonly readOnly?: boolean;
  /** M4 (HM-187): refuse the un-toggle too, so a screen-shared manager
   *  cannot be made writable over the wire. Implies `readOnly`. */
  readonly readOnlyLocked?: boolean;
  /** M4 (HM-12): the demos checkout demo mode copies starters from.
   *  Defaults to `CREWHAUS_DEMOS_DIR` in `env`. */
  readonly demosDir?: string;
  /** The folder a new harness goes in when nobody names one. Defaults to `~/harnesses`. */
  readonly harnessParent?: string;
  /**
   * The signed templates a new harness can start from. The CLI passes it, since it holds the
   * publisher keys and the registry's address. Absent: none is offered.
   */
  readonly signedTemplates?: NonNullable<V1Deps["creationPlaces"]>["templates"];
  /** M4 (HM-12): the directory shown as "where you started the manager" in
   *  the scan-root picker. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** M4 (HM-179): installed-plugin root; default `~/.crewhaus/plugins`. */
  readonly pluginsDir?: string;
  /** M4 (HM-183): notification sinks. Defaults to the REAL ones
   *  ({@link defaultNotificationSinks}: an argv-vector OS notifier and a
   *  `fetch` webhook POST); overridden in tests so the suite neither spawns
   *  `osascript` nor opens a socket. */
  readonly notificationSinks?: NotificationSinks;
  /**
   * Home in a window (`foreground`, the default) or as the installed service
   * (`resident`, `crewhaus hangar serve --resident`). Only the service starts again,
   * after the machine starts, the harnesses a person last started.
   */
  readonly mode?: HomeMode;
  /** Whether the service is installed on this computer; the CLI knows, the server asks. */
  readonly residentUnit?: () => "absent" | "installed";
  /**
   * The port of the second loopback listener, for the receivers the composition holds
   * (`/hooks/…`), instead of the one in the owner's settings. The shipped composition
   * listens only while those settings name a public address.
   */
  readonly ingress?: { readonly port: number };
  /** How Home asks its own public address whether it is reached; injected in tests. */
  readonly ingressFetch?: IngressFetch;
  /**
   * This computer's keychain, for Home's own secrets (a GitHub App's key). Absent, they are
   * kept in 0600 files under Home's directory.
   */
  readonly keychain?: KeychainPort;
  /** How Home reaches GitHub; injected in tests, which point it at a fake. */
  readonly github?: {
    readonly ports?: GithubPorts & { readonly serverFor?: (host: string) => GithubServer };
  };
  /** The areas Home composes: its sweeps and receivers. Defaults to the shipped ones. */
  readonly areas?: readonly HomeAreaRuntime[];
  /** The timers Home's tick arms; injected in tests, which drive `scheduler.tick()`. */
  readonly schedulerTimers?: SchedulerTimers;
  /** This computer's facts, probed (`readHostFacts` by default); injected in tests. */
  readonly hostFacts?: () => HostFacts;
  /** Gathers one harness's Advisor findings for the attention sweep; injected in tests. */
  readonly advisorItems?: HomePorts["advisorItems"];
  /** How an Advisor read a person opened looks at a port; injected in tests. */
  readonly checkPort?: PortChecker;
  /** When the machine last booted, epoch ms; injected in tests. */
  readonly hostBootedAt?: () => number;
};

export type HangarServer = {
  readonly url: string;
  /** `http://127.0.0.1:<port>` when Home is bound beyond loopback and also answers there:
   *  the address a browser on this computer signs in from. */
  readonly loopbackUrl?: string;
  /** `<hangarRoot>/home.sock`, when Home listens on it (never on Windows). */
  readonly socketPath?: string;
  readonly port: number;
  readonly hostname: string;
  readonly hangarRoot: string;
  readonly registryPath: string;
  /** Home's own key, as read at boot; undefined when `noAuth` is set. It
   *  stays in this process and its file: no route ever sends it. */
  readonly token?: string;
  /** Where Home's own key lives (`<hangarRoot>/token`). */
  readonly tokenPath?: string;
  /** A single-use `/boot/<nonce>` path that redirects to a one-time sign-in
   *  code. The launcher opens THIS, so nothing secret enters a command line.
   *  Undefined when `noAuth` is set (there is nothing to hand over). */
  readonly bootPath?: string;
  readonly noAuth: boolean;
  /** The socket idle timeout this server bound with, in seconds. Exposed
   *  because it is a CORRECTNESS setting for the live run console, not a
   *  tuning knob: Bun's 10 s default severs any SSE stream whose daemon has
   *  been quiet for that long. */
  readonly idleTimeoutSeconds: number;
  /** The process layer this server drives — exposed so `crewhaus hangar`
   *  can shut supervision down cleanly and so tests can assert on it. */
  readonly processes: ProcessLayer;
  /** True while read-only mode refuses mutating requests (HM-187). */
  readOnly(): boolean;
  /** Run the session check now: every live run stream whose session has
   *  expired or ended closes with `auth.expired` or `auth.revoked`, and, when
   *  the access records have moved, every stream whose caller has lost
   *  access to it closes with `revoked`. Home runs it every 30 seconds on its own. */
  checkSessions(): void;
  /** How many open run streams each session check authorizes again. A stream's check
   *  ends with the stream, whatever closed it. */
  openStreamChecks(): number;
  /**
   * Resolves once the boot sequence has run: port ledger open → `adopt()`
   * per registered harness → `jobQueue.restore()` → command recovery → (the
   * installed service only) the restarts after a reboot. It resolves with the
   * report Home writes to `service/recovery.json`. `Bun.serve` binds
   * synchronously, so the socket is live before this settles; awaiting it
   * is how a caller knows the process picture is accurate. Home's tick starts
   * once it settles.
   */
  readonly ready: Promise<RecoveryReport>;
  /** The control service this server writes command receipts through. */
  readonly controlService: ReturnType<typeof wireControl>;
  /** Home's tick: `tick()` runs every sweep that is due now, as the timer does; `idle()`
   *  resolves once no sweep is running. */
  readonly scheduler: { tick(): Promise<TickReport>; idle(): Promise<void> };
  /** Where the ingress listener is bound now, loopback only; `undefined` while it is not. */
  readonly ingress?: IngressAddress | undefined;
  stop(): Promise<void>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asStringArray = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : undefined;

/** A plugin pane's single-use address lives this long, and at most this many at once. */
const PANE_LINK_TTL_MS = 60_000;
const PANE_LINK_CAP = 256;

/**
 * Why a harness may not move to `newDir`, or null when it may: never onto, into or around
 * Home's own records, and never onto or around another registered harness.
 *
 * First consumer: `POST /api/h/:id/relocate`.
 */
export function relocationRefusal(
  newDir: string,
  hangarRoot: string,
  otherDirs: readonly string[],
): string | null {
  const target = realOr(newDir);
  const home = realOr(hangarRoot);
  if (isWithin(home, target) || isWithin(target, home)) {
    return "newDir holds Home's own records; choose the directory the harness's files are in";
  }
  for (const dir of otherDirs) {
    if (isWithin(target, realOr(dir))) {
      return "newDir holds another registered harness; choose the directory this harness's files are in";
    }
  }
  return null;
}

/** The notification settings: one block of Home's settings, shared by everyone. */
const HOME_NOTIFICATION_FIELDS = ["rules", "quietHours", "mutedGroups", "webhookUrl"] as const;
/** How often live run streams check that their session still holds. */
const SESSION_CHECK_MS = 30_000;

/** The permission each job kind needs: the one its own route needs. */
const JOB_KIND_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  doctor: "h.eval.run",
  compile: "h.deploy",
  eval: "h.eval.run",
  "dream-run": "h.memory.write",
});

/** The OS user running Home, for the access records' local actor. */
function osIdentity(env: Readonly<Record<string, string | undefined>>): {
  username: string;
  hostname: string;
} {
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    username = env["USER"] ?? env["USERNAME"] ?? "";
  }
  let host = "";
  try {
    host = osHostname();
  } catch {
    host = "";
  }
  return { username, hostname: host };
}

/** Start the manager server. Synchronous — `Bun.serve` binds immediately. */
export function startHangarServer(opts: HangarServerOptions = {}): HangarServer {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const onWarn = opts.onWarn ?? ((m: string) => console.warn(m));
  const hangarRoot =
    opts.root !== undefined ? resolve(opts.root) : join(homedir(), ".crewhaus", "hangar");
  const noAuth = opts.noAuth === true;
  // Turning sign-in off makes every local process the owner: never while Home answers to
  // anyone else. Decided before anything is read, written or bound.
  const noAuthRefused = noAuth ? noAuthRefusal(hangarRoot) : undefined;
  if (noAuthRefused !== undefined) throw new Error(`hangar-server: ${noAuthRefused}`);
  // Every change to what a harness may do leaves a row of which settings moved, never of what
  // they say.
  registerAgreementRevisionsHook();
  const hostname = opts.hostname ?? "127.0.0.1";
  // Sign-in off answers on this computer only: never on another address, nor beside a LAN one.
  if (noAuth && (!isLoopbackHostname(hostname) || opts.lanHost !== undefined)) {
    throw new Error(
      `hangar-server: sign-in off (--no-auth) answers on this computer only, and listening on ${opts.lanHost ?? hostname} exposes the console beyond loopback and REQUIRES auth — bind a loopback address, or start with sign-in on`,
    );
  }

  // The installed service is always signed in, whatever a caller passes.
  const homeMode: HomeMode = opts.mode === "resident" ? "resident" : "foreground";
  if (homeMode === "resident" && noAuth) {
    throw new Error("hangar-server: the installed service always runs with sign-in on");
  }
  const hostBootedAt = opts.hostBootedAt ?? (() => Date.now() - uptime() * 1000);

  // ---- signing in: the owner's settings, the sign-in handle, the Host allowlist ----
  // The owner's `access` and `links` blocks are read once, here; a block that is not
  // right refuses boot, because guessing at who Home may trust is worse than not starting.
  const ownerRead = readOwnerSettings(hangarRoot);
  if (!ownerRead.ok) throw new Error(`hangar-server: ${ownerRead.reason}`);
  for (const warning of ownerRead.warnings) onWarn(`hangar-server: ${warning}`);
  const ownerSettings = ownerRead.settings;
  /** Home's public address for webhooks and its port, as the owner's settings say now. */
  const ownerIngress = () => {
    const read = readIngressSettings(hangarRoot);
    return read.state === "set" ? read.ingress : undefined;
  };
  // ---- GitHub: Home's own app, its browser pages and its leases ----------------------
  let homeSecrets: Promise<HomeSecrets> | undefined;
  let ingressListener: IngressListener | undefined;
  const stopping = new AbortController();
  const addressCheck = createAddressCheck({
    hangarRoot,
    now,
    fetch: opts.ingressFetch ?? ((url, init) => fetch(url, init)),
    listening: () => {
      ingressListener?.follow();
      return ingressListener?.current() !== undefined;
    },
    stopping: stopping.signal,
  });
  const githubServing: GithubServing = {
    hangarRoot,
    secrets: () => {
      homeSecrets ??= createHomeSecrets(
        hangarRoot,
        opts.keychain !== undefined ? { keychain: opts.keychain } : {},
      );
      return homeSecrets;
    },
    submit: (request, effect) => controlService.commands.submit(request, effect),
    ports: { ...opts.github?.ports, onWarn },
    now,
    registered: () => registry.list().map((e) => ({ id: e.id, dir: e.dir })),
    publicUrl: () => ownerIngress()?.publicUrl,
    lastCheck: addressCheck.last,
    linkSelf: async (principal, subject, login) => {
      const done = await openAccess(hangarRoot, { now }).linkSelf({ principal }, subject, {
        verifiedVia: "github",
        login,
      });
      return done.ok
        ? { ok: true }
        : {
            ok: false,
            reason: done.reason,
            ...(done.holder !== undefined ? { holder: done.holder } : {}),
          };
    },
  };
  const githubDocs = githubPages(githubServing);
  const githubResults = flowResults(now);
  const ingressArea: HomeAreaRuntime = {
    area: "integrations",
    sweeps: [
      { name: "ingress-listener", everyMs: 5_000, run: () => ingressListener?.follow() },
      addressCheck.sweep,
    ],
  };
  // Everything Home runs, GitHub's pieces and its public address included in the shipped
  // composition, checked before anything is written or bound.
  const areas =
    opts.areas === undefined ? [...HOME_AREAS, githubArea(githubServing), ingressArea] : opts.areas;
  const compositionRefused = homeCompositionProblems(areas);
  if (compositionRefused.length > 0) {
    throw new Error(
      `hangar-server: Home's composition is refused:\n  ${compositionRefused.join("\n  ")}`,
    );
  }
  const trustedProxy = ownerSettings.trustedProxy;
  if (trustedProxy !== undefined) {
    if (!isLoopbackHostname(hostname)) {
      throw new Error(
        `hangar-server: a trusted proxy is set in ${join(hangarRoot, "settings.json")}, so Home listens on this computer only — drop --lan and --host, or remove the proxy with \`crewhaus access proxy --off\``,
      );
    }
    if (trustedProxy.socket === true && !socketsSupported()) {
      throw new Error(
        "hangar-server: access.trustedProxy.socket needs a unix socket, which Home does not create on Windows — use a proxy secret instead (`crewhaus access proxy` without --socket)",
      );
    }
  }
  if (!noAuth && !socketsSupported()) {
    const access = loadAccessSnapshot(hangarRoot);
    const socketOnly =
      access.state === "present" &&
      access.snapshot.tokens.some(
        (row) => row.kind === "bootstrap" && row.state === "active" && row.socketOnly === true,
      );
    if (socketOnly) {
      throw new Error(
        "hangar-server: Home's own key is socket-only, and Home does not create its socket on Windows — run `crewhaus hangar rotate-token --tcp`",
      );
    }
  }
  let tokenSetup: TokenSetup | undefined;
  if (noAuth) {
    onWarn(
      "hangar-server: AUTH DISABLED (noAuth) — every local process can read this fleet's state",
    );
  } else {
    tokenSetup = ensureToken(hangarRoot);
    const mismatch = bootstrapKeyMismatch(hangarRoot, tokenSetup.token);
    if (mismatch !== undefined) throw new Error(mismatch);
  }
  const registry: HangarRegistry = openHangarRegistry({
    ...(opts.registryRoot !== undefined ? { root: opts.registryRoot } : {}),
    hangarRoot,
    env,
    now,
    onWarn,
  });
  // The list remembers this Home, so what it records holds a row for every reader of the list.
  registry.noteHome(hangarRoot);
  const signIn: SignInHandle = openSignIn(hangarRoot, {
    now,
    localActor: localActorOf(osIdentity(env)),
    // A grant an invite gives reaches the registered harnesses' approver lists at once.
    harnesses: () => registry.list().map((e) => ({ id: e.id, dir: e.dir, groups: e.groups })),
  });
  const homeAccess: HomeAccess = {
    signIn,
    config: {
      ...(trustedProxy !== undefined ? { trustedProxy } : {}),
      ...(opts.lanHost !== undefined ? { lanHost: opts.lanHost } : {}),
    },
    bootToken: tokenSetup?.token,
    now,
    domains: new Map(),
    onWarn,
  };
  for (const [name, checker] of Object.entries(opts.domains ?? {})) {
    registerHomeDomain(homeAccess, name, checker);
  }
  const cache = openRollupCache(hangarRoot);
  const version = opts.version ?? HANGAR_SERVER_VERSION;
  const operator = opts.operator ?? "hangar";

  // Who may decide on a harness Home governs comes from Home's own access records.
  const approvers = homeApproverReader({
    hangarRoot,
    snapshot: () => signIn.snapshot(),
    harnesses: () => registry.list().map((e) => ({ id: e.id, dir: e.dir, groups: e.groups })),
    now,
  });
  // Every command is persisted before it is acknowledged. The supervisor and the drain
  // call are lent lazily, so the job store below can be wrapped without a cycle.
  // Who may still do what a stored actor asked for: the commands Home dispatches from a
  // receipt, and the runs it retries on someone's behalf.
  const authorizeActor = homeAuthorizeActor({
    hangarRoot,
    groupsOf: (hrn) => {
      try {
        return registry.get(hrn, { unreadable: "throw" })?.groups ?? [];
      } catch {
        return undefined;
      }
    },
    now,
    domains: homeAccess.domains,
  });
  const liveDirOfHarness = (hrn: string): string | undefined => {
    const entry = registry.get(hrn);
    return entry !== undefined && entry.missingSince === null && existsSync(entry.dir)
      ? entry.dir
      : undefined;
  };
  /** What a harness's Thredz keys are resolved from: the harness's own files. */
  const thredzContextOf = ({ dir }: { readonly dir: string }): SessionContext => ({
    contain: (segments) => {
      const found = harnessPathOf(dir, hangarRoot, segments);
      if (found.ok) return found.path;
      throw new HttpError(400, "path escapes the harness directory");
    },
  });
  const thredzIndexed = (): boolean => settings.get().knowledge?.thredzIndex !== false;
  const thredzNames = createThredzNames({
    enabled: thredzIndexed,
    contextOf: thredzContextOf,
    now,
  });
  const thredz: ThredzPort = {
    contextOf: thredzContextOf,
    names: thredzNames,
    indexed: thredzIndexed,
    setIndexed: (on) => {
      settings.update({ knowledge: { thredzIndex: on } });
    },
  };
  /** After a change to what a harness knows: what its receipt says of search. */
  const knowledgeIndexed = (entry: { readonly id: string; readonly dir: string }) =>
    indexedNow({
      hangarRoot,
      harness: { id: entry.id, dir: entry.dir },
      retired: registry.get(entry.id)?.archived !== undefined,
      now: now(),
      warn: onWarn,
      thredzOf: thredzNames.of,
    });
  const settings: SettingsStore = openSettingsStore(hangarRoot, { onWarn });
  // Made before what may start a command: one confirmed for it runs only while it may act.
  const assistant = createAssistant({
    hangarRoot,
    now,
    onWarn,
    settings: {
      get: () => storedAssistant(settings.path),
      set: (next) => settings.setAssistant(next),
    },
    ...(opts.assistant !== undefined ? { options: opts.assistant } : {}),
  });
  const controlService = wireControl(
    {
      hangarRoot,
      ...(ownerSettings.baseUrl !== undefined ? { homeUrl: ownerSettings.baseUrl } : {}),
      approvers,
      harnessDirOf: liveDirOfHarness,
      observeExternal: homeObserver({
        hangarRoot,
        harnessDirOf: liveDirOfHarness,
        slugOf: (hrn) => registry.get(hrn)?.slug,
        thredz,
        assistant: () => storedAssistant(settings.path),
        now,
      }),
      jobEffects: async (receipt, dir) => {
        const entry = changesKnowledge(receipt.kind)
          ? registry.list().find((e) => e.dir === dir)
          : undefined;
        return entry === undefined ? [] : [await knowledgeIndexed(entry)];
      },
      harnessDirs: () => liveHarnesses().map((h) => h.dir),
      supervisorFor: (dir) => {
        const entry = registry.list().find((e) => e.dir === dir);
        return entry === undefined ? undefined : processes.get(entry).supervisor;
      },
      drainRequest: (dir) => async () => {
        const outcome = await control.drain({
          harnessDir: dir,
          controlPort: processes.peek(dir)?.controlPort(),
        });
        if (!outcome.ok) throw new Error(outcome.reason);
      },
      identity: currentLocalIdentity(),
      now,
      probe: withOwnStartTime(createProcessOps()),
      hostBootedAt,
      onWarn,
      // A command dispatched from its receipt, when it is submitted, recovered or started as
      // a job, runs only while the credential or session that submitted it, or for a receipt
      // with neither its actor, may still do it. A receipt that names a credential or a
      // session runs only on a yes: one this check cannot decide is refused at submit, and
      // recovery leaves it for a later pass.
      authorizeActor,
      // A job's command is checked against its route's permission before the job starts.
      permissionOf: legacyKindPermission,
      assistantMayAct: () => assistant.actsReleased && assistant.now().state === "on",
      // What a revocation sweeps: every registered harness, with its groups and shape.
      registeredHarnesses: () => harnessesToSweep(registry.list({ unreadable: "throw" })),
      domains: homeAccess.domains,
      // An owner's approval of a creator's settings is one commit to the harness's spec.
      agreements: agreementCommitPort({
        hangarRoot,
        writer: "home.creation",
        check: placeholderIssues,
      }),
    },
    { mode: homeMode === "resident" ? "resident" : "server" },
  );

  /** Who each `/api` request authenticated as, for the routes that care which credential. */
  const callers = new WeakMap<Request, Authenticated>();
  /** What each `/api` request was authorized on, for its stream's re-check to decide alike. */
  const authorized = new WeakMap<
    Request,
    RequestMatch & {
      readonly caller: Caller;
      readonly targetHarness?: string | null;
      readonly selfScope?: true;
      readonly runBy?: string;
      readonly runProofHarness?: string | null;
    }
  >();
  /** Every open run stream's re-check: whether its caller may still read it. */
  const streamChecks = new Set<() => void>();
  let streamEpoch: string | undefined;
  /** Single-use pane documents (`/pane/<nonce>`), minted inside the authenticated pane read. */
  const paneDocs = new Map<
    string,
    { readonly doc: string; readonly csp: string; readonly expiry: number }
  >();
  /**
   * What ends a request's own standing, whether or not its client still listens: the session
   * it came in through ending, or the access records no longer allowing it. The reason names
   * the closing event. `dispose` ends the re-check and the session listener; calling it again
   * does nothing. `check`, present when the request was authorized, decides the request again
   * on the access records as they stand now: `undefined` while it is allowed, else the event a
   * stream closes with. `undefined`: nothing about this request can end.
   */
  const standingOf = (
    req: Request,
  ):
    | {
        readonly ended: AbortSignal;
        readonly dispose: () => void;
        readonly check?: () => "auth.revoked" | "auth.expired" | undefined;
      }
    | undefined => {
    const who = callers.get(req);
    const sessionRef = who?.kind === "principal" ? who.sessionRef : undefined;
    const decided = authorized.get(req);
    if (sessionRef === undefined && decided === undefined) return undefined;
    const ended = new AbortController();
    const stops: Array<() => void> = [];
    if (sessionRef !== undefined) {
      stops.push(
        signIn.onEnd(sessionRef, (end) =>
          ended.abort(end === "expired" ? "auth.expired" : "auth.revoked"),
        ),
      );
    }
    if (decided !== undefined) {
      // Whoever opened it, a session, a token or Home's own key: when the access records
      // move, the stream is authorized again, and closes with `revoked` once it is not.
      const recheck = (): void => {
        if (ended.signal.aborted) return;
        const verdict = authorizeRequest({
          ...decided,
          view: accessView(signIn.snapshot()),
        });
        if (!verdict.allow) ended.abort("revoked");
      };
      streamChecks.add(recheck);
      stops.push(() => streamChecks.delete(recheck));
    }
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      for (const s of stops) s();
    };
    ended.signal.addEventListener("abort", dispose, { once: true });
    const check =
      decided === undefined
        ? undefined
        : (): "auth.revoked" | "auth.expired" | undefined => {
            const view = accessView(signIn.snapshot());
            if (authorizeRequest({ ...decided, view }).allow) return undefined;
            const scoped = decided.caller.scoped;
            return scoped !== undefined && view.now >= scoped.exp ? "auth.expired" : "auth.revoked";
          };
    return { ended: ended.signal, dispose, ...(check !== undefined ? { check } : {}) };
  };

  /**
   * The abort signal for a live run stream: the client going away, or what ends the
   * request's own standing ({@link standingOf}). The stream calls `dispose` when it finishes,
   * for every reason.
   */
  const streamSignal = (
    req: Request,
  ): {
    readonly signal: AbortSignal | undefined;
    readonly dispose: () => void;
    readonly check?: () => "auth.revoked" | "auth.expired" | undefined;
  } => {
    const standing = standingOf(req);
    if (standing === undefined) return { signal: req.signal, dispose: () => undefined };
    const { ended, ...rest } = standing;
    req.signal?.addEventListener("abort", rest.dispose, { once: true });
    return {
      signal: req.signal === undefined ? ended : AbortSignal.any([req.signal, ended]),
      ...rest,
    };
  };

  /** For work that goes on whether or not its client listens: whether the way in still holds. */
  const requestStands = (
    req: Request,
  ): { readonly stands: () => boolean; readonly dispose: () => void } => {
    const standing = standingOf(req);
    if (standing === undefined) return { stands: () => true, dispose: () => undefined };
    return {
      stands: () => {
        // Now, not at the next periodic check: a session's end is heard as it is asked.
        signIn.checkSessions();
        return !standing.ended.aborted && standing.check?.() === undefined;
      },
      dispose: standing.dispose,
    };
  };

  /**
   * The periodic check: sessions that ended close their streams, and every open stream is
   * authorized again, whether or not the access records moved: a scoped token's end, a
   * grant's and a service token's expiry pass with the clock alone.
   */
  const checkStreams = (): void => {
    signIn.checkSessions();
    const read = signIn.snapshot();
    streamEpoch = read.state === "present" ? String(read.snapshot.epoch) : read.state;
    for (const recheck of [...streamChecks]) recheck();
  };

  /** Authorize every open stream again, once per move of the access revision. */
  const recheckStreams = (read: AccessSnapshotRead): void => {
    if (streamChecks.size === 0) return;
    const epoch = read.state === "present" ? String(read.snapshot.epoch) : read.state;
    if (epoch === streamEpoch) return;
    streamEpoch = epoch;
    for (const recheck of [...streamChecks]) recheck();
  };

  const processes: ProcessLayer =
    opts.processLayer ??
    createProcessLayer({
      registry,
      env,
      now,
      onWarn,
      hangarRoot,
      managerVersion: version,
      wrapJobStore: controlService.jobs.wrapStore,
      wrapJobRun: controlService.jobs.wrapRun,
      ...(opts.homeCrewhaus !== undefined ? { homeCrewhaus: opts.homeCrewhaus } : {}),
    });
  const control: ControlClient = opts.controlClient ?? createControlClient();

  // ---- M4: settings, notifications, the lazy omnibox index, plugins -------
  const readOnlyLocked = opts.readOnlyLocked === true;
  /**
   * The mode for THIS process, when a boot flag set it. Deliberately NOT
   * persisted: `--read-only` is a posture for one demo, and an operator who
   * restarts normally afterwards must get a writable console back rather
   * than a mystery. The PERSISTED setting is what a flagless boot uses, and
   * an explicit toggle through the API writes both.
   */
  let sessionReadOnly: boolean | undefined =
    opts.readOnly === true || readOnlyLocked ? true : undefined;
  const readOnlyNow = (): boolean => sessionReadOnly ?? settings.get().readOnly;
  // Allocated, not built: the first ⌘K query pays for the harnesses it
  // needs, so boot does no indexing work at all (HM-189).
  const omni: OmniIndex = createOmniIndex();
  const pluginsDir = opts.pluginsDir ?? defaultPluginsDir(homedir());
  /**
   * The installed plugins with where each stands with its owner, and what Home serves
   * each: the live grant intersected with what its manifest asks now. A grants ledger
   * that cannot be read serves nothing, and says so once per read.
   */
  const pluginsNow = () => {
    const read = readPluginGrants(hangarRoot);
    if (!read.ok)
      onWarn(`hangar-server: plugin grants are unreadable, so no plugin is served: ${read.reason}`);
    const grants = read.ok ? read.grants : new Map();
    const inventory = readPluginInventory(pluginsDir, standingFrom(grants));
    return { inventory, served: read.ok ? servedPlugins(inventory, grants) : [] };
  };
  const demosDir = opts.demosDir ?? env[DEMOS_DIR_ENV];
  const cwd = opts.cwd ?? process.cwd();

  // ---- authorization -------------------------------------------------------

  /** The access records and the registry, as one request's authorization sees them. */
  const accessView = (read: AccessSnapshotRead): AccessView => ({
    read,
    now: now(),
    domains: homeAccess.domains,
    groupsOf: (id) => (HARNESS_ID_RE.test(id) ? registry.get(id)?.groups : undefined),
    harnessIds: () => registry.list().map((entry) => entry.id),
  });

  /** The registry rows this request may read: every enumeration a fleet fold makes. */
  const visibleEntries = (): HangarHarnessEntry[] =>
    registry.list().filter((entry) => visibleToRequest(entry.id));

  /** This request's caller, for the handlers that record who acted. */
  const requestCaller = (): Caller =>
    currentRequestAccess()?.caller ?? {
      principal: loadOwnerOr(operator),
      actor: null,
      via: noAuth ? "no-auth" : "bootstrap",
    };
  /**
   * This request's caller as a harness's own records store one; `undefined` outside a
   * harness, and where its digest key cannot be read.
   */
  const storedCaller = async (dir: string | null): Promise<string | undefined> => {
    if (dir === null) return undefined;
    const { principal, via } = requestCaller();
    return controlService.decisions
      .storedActorOf(dir, {
        kind: "principal",
        principal,
        ...(via === "service" ? { service: true as const } : {}),
      })
      .catch(() => undefined);
  };
  const loadOwnerOr = (label: string): string => {
    const read = signIn.snapshot();
    return read.state === "present" ? (read.snapshot.owner ?? label) : label;
  };

  /** The registry groups this request may see: those with a member it may read; none
   *  outside a request. */
  const visibleGroups = (): ReturnType<HangarRegistry["listGroups"]> => {
    const access = currentRequestAccess();
    if (access === undefined) return [];
    const groups = registry.listGroups();
    if (isOwnerCaller(access.caller, signIn.snapshot())) return groups;
    return groups.filter((group) =>
      registry.groupMembers(group.name).some((entry) => visibleToRequest(entry.id)),
    );
  };

  /**
   * A group walk narrowed to this request: members it may not read are left out, and a
   * member it may read but not control is skipped as `forbidden`, never acted on.
   */
  const narrowPlan = (plan: GroupPlan, _acting: boolean): GroupPlan => {
    const members = plan.members
      .filter((member) => visibleToRequest(member.id))
      .map((member, index): GroupPlanMember => {
        const position = index + 1;
        if (requestAllows("h.control", member.id)) return { ...member, position };
        return {
          ...member,
          position,
          skip: "forbidden — ask the owner for operator access to this harness",
          skipCode: "forbidden",
        };
      });
    return {
      ...plan,
      members,
      actionable: members.filter((m) => m.skip === null).length,
      skipped: members.filter((m) => m.skip !== null).length,
    };
  };

  /** A refusal of the people check, in its own words. */
  const withheldError = ({ message, body }: PeopleRefusal): HttpError =>
    new HttpError(403, message, body);

  /** A refusal for a permission this request's caller does not hold on one harness. */
  const forbiddenOn = (permission: string, harness?: string): HttpError => {
    const access = currentRequestAccess();
    const verdict = access?.authorize(permission, harness !== undefined ? { harness } : undefined);
    if (verdict !== undefined && !verdict.allow && "reason" in verdict) {
      return new HttpError(403, TAB_ONLY_MESSAGE, {
        code: "forbidden",
        reason: verdict.reason,
        needs: permission,
        role: null,
      });
    }
    const refusal = permissionRefusal(
      access?.caller ?? requestCaller(),
      permission,
      verdict !== undefined && !verdict.allow ? verdict.role : null,
      harness !== undefined ? "harness" : "home",
    );
    return new HttpError(403, refusal.message, {
      code: refusal.code,
      reason: refusal.reason,
      needs: permission,
      role: refusal.role ?? null,
    });
  };

  // ---- shared lookups -----------------------------------------------------

  const entryOr404 = (id: string): HangarHarnessEntry => {
    if (!HARNESS_ID_RE.test(id)) throw new HttpError(400, "invalid harness id");
    const entry = registry.get(id);
    if (entry === undefined) throw new HttpError(404, "no such harness");
    return entry;
  };

  const liveDirOr404 = (entry: HangarHarnessEntry): string => {
    if (entry.missingSince !== null || !existsSync(entry.dir)) {
      throw new HttpError(404, "harness dir missing — relocate or remove the entry");
    }
    return entry.dir;
  };

  /**
   * The THIRD masking layer, for one harness: its `.env` chain under the
   * manager's own environment — the same record the supervisor's pump scrubs
   * live output with.
   *
   * `maskDeep` redacts by key NAME and by value SHAPE. A credential whose
   * value this manager demonstrably holds, but which has neither — an opaque
   * string under `body`, `note`, `tags[]`, `justification`, `patch`, or in
   * prose — survives both, and did: twenty routes echoed one back verbatim.
   * The scrubber is the only layer that can catch it, so it is applied at the
   * seams where payloads are serialized rather than remembered per handler.
   */
  const harnessScrub = (dir: string): TextScrubber => safeSpawnEnvScrubber(dir, env);

  /**
   * The same, folded over every live harness — for the FLEET payloads
   * (`/api/approvals`, `/api/review`, `/api/activity`, the M3 fleet routes),
   * which quote content from harnesses the request never names. A value from
   * harness A rendered on a fleet screen is the same leak wherever it came
   * from.
   */
  const fleetScrub = (): TextScrubber => {
    // Every live harness's values, not only the ones this request may read: a value from a
    // harness the caller cannot see is still one this manager holds.
    const scrubbers = registry
      .list()
      .filter((e) => e.missingSince === null && existsSync(e.dir))
      .map((e) => harnessScrub(e.dir));
    if (scrubbers.length === 0) return (text) => text;
    if (scrubbers.length === 1) return scrubbers[0] as TextScrubber;
    return (text) => scrubbers.reduce((acc, s) => s(acc), text);
  };

  const readYamlSafe = (dir: string): string => {
    return readSpecFile(join(dir, "crewhaus.yaml")) ?? "";
  };

  const readHeaderSafe = (dir: string): { name?: string; target?: string; model?: string } => {
    try {
      return readSpecHeader(readYamlSafe(dir));
    } catch {
      return {};
    }
  };

  const inventoryDeps: BuildInventoryDeps = {
    readManifest: (specName, registryRoot) => {
      if (!SAFE_SEGMENT_RE.test(specName)) return Promise.resolve(undefined);
      const parsed = readJsonCapped(join(registryRoot, specName, "manifest.json"));
      if (isRecord(parsed) && Array.isArray(parsed["versions"]) && isRecord(parsed["pins"])) {
        return Promise.resolve(parsed as { versions: string[]; pins: Record<string, string> });
      }
      // unregistered spec — absence, not error
      return Promise.resolve(undefined);
    },
    readEvalIndex: (evalsDir) => {
      try {
        return readRunEntries(evalsDir);
      } catch {
        return [];
      }
    },
  };

  // ---- route bodies -------------------------------------------------------

  /**
   * A fleet row's parked-approval count. A missing folder has none; a harness whose
   * sessions folder lies outside it has an unknown count, said as such, never 0.
   */
  const approvalsOfRow = (
    missing: boolean,
    dir: string,
  ): { pendingApprovals: number | null; approvalsUnreachable?: true } => {
    if (missing) return { pendingApprovals: 0 };
    const pending = pendingApprovalsOf(dir);
    return pending === undefined
      ? { pendingApprovals: null, approvalsUnreachable: true }
      : { pendingApprovals: pending };
  };

  const harnessRows = (hydrate: boolean): unknown => {
    const rows = visibleEntries().map((entry) => {
      const missing = entry.missingSince !== null;
      const yamlText = missing ? "" : readYamlSafe(entry.dir);
      let header: { name?: string; target?: string; model?: string } = {};
      try {
        header = readSpecHeader(yamlText);
      } catch {
        header = {};
      }
      let rollup: HarnessRollup | null = null;
      let rollupStaleCachedAt: string | undefined;
      if (!missing) {
        if (hydrate) {
          rollup = cache.get(entry.id, entry.dir, now());
        } else {
          const peeked = cache.peek(entry.id, entry.dir);
          rollup = peeked.rollup;
          rollupStaleCachedAt = peeked.staleCachedAt;
        }
      }
      // Flattened alongside the nested rollup: the row-level fields the
      // Library table cannot derive client-side — capability badges (lenient
      // spec scan), eval health vs the pinned baseline, and the honest
      // as-of time for whichever rollup figures (fresh or stale) exist.
      const badges = capabilityBadges(yamlText);
      const capabilities = BADGE_KEYS.filter((k) => badges[k]);
      const rowTarget = header.target ?? entry.target;
      const support = badgeSupport(
        badges,
        rowTarget,
        missing ? undefined : bundleCompiledWith(entry.dir, rowTarget),
      );
      const evalHealthy = missing
        ? null
        : evalHealthyFlag(
            evalHealth(join(entry.dir, ".crewhaus", "evals"), header.name ?? entry.specName),
          );
      return {
        id: entry.id,
        dir: entry.dir,
        specName: header.name ?? entry.specName,
        target: header.target ?? entry.target,
        model: header.model ?? null,
        origin: entry.origin,
        groups: entry.groups,
        tags: entry.tags,
        pinned: entry.pinned,
        // Curation, not removal: the Library folds hidden rows out of the
        // default view; everything else about the entry keeps flowing.
        hidden: entry.hidden === true,
        notes: entry.notes,
        kind: entry.kind,
        registeredAt: entry.registeredAt,
        lastSeen: entry.lastSeen,
        missingSince: entry.missingSince,
        capabilities,
        ...support,
        evalHealthy,
        // M2 fleet columns: is it supervised right now, and is anything
        // parked on a human? Both are cheap (a runfile stat, a folded
        // approvals log) — no transcript is opened for a fleet row.
        supervision: missing ? null : (processes.peek(entry.dir)?.snapshot().state ?? null),
        ...approvalsOfRow(missing, entry.dir),
        cachedAt: rollup?.cachedAt ?? rollupStaleCachedAt ?? null,
        rollup,
        ...(rollupStaleCachedAt !== undefined ? { rollupStaleCachedAt } : {}),
      };
    });
    return { harnesses: rows };
  };

  const detailView = async (entry: HangarHarnessEntry): Promise<unknown> => {
    if (entry.missingSince !== null || !existsSync(entry.dir)) {
      return { entry, missing: true };
    }
    const dir = entry.dir;
    const inventory = await buildHarnessInventory(
      { dir, specPath: join(dir, "crewhaus.yaml") },
      inventoryDeps,
    );
    const health = await buildHarnessHealth(inventory, (evalsDir, specName) => {
      const { state, note } = evalHealth(evalsDir, specName);
      return { healthy: state !== "regressed", note, state };
    });
    const merged = mergedSpawnEnv(env, dir, entry.target);
    const report = await runPreflight({
      harnessDir: dir,
      env: merged.env,
      envFiles: merged.envFileRefs,
    });
    const counts = { blocking: 0, warn: 0, info: 0 };
    for (const item of report.items) counts[item.level] += 1;
    const yamlText = readSpecFile(join(dir, "crewhaus.yaml")) ?? "";
    // Small memory-fabric counts for the Overview mini-cards: live facts +
    // wiki articles on disk. Counts only — the full views stay on their own
    // /memory/* routes.
    // A file too large to read has an unknown count, and a sum over it would
    // be a floor printed as a total.
    const factFiles = factsView(dir, now()).files;
    const facts = factFiles.some((f) => f.live === null)
      ? null
      : factFiles.reduce((n, f) => n + (f.live ?? 0), 0);
    // Where the wiki is in Thredz, its articles are counted from the index, or not at all.
    const articles =
      wikiAuthorityOf(dir) === "thredz"
        ? thredzArticlesIndexed(hangarRoot, entry.id, dir)
        : wikiView(dir).articles.length;
    return {
      entry,
      missing: false,
      inventory,
      health,
      preflight: { ok: report.ok, ...counts },
      ...detailBadges(yamlText, dir, entry.target),
      envFiles: merged.envFiles,
      memory: { facts, articles },
      rollup: cache.get(entry.id, dir, now()),
    };
  };

  /**
   * Discovery WITHOUT registration: walk the scan roots and report the
   * harnesses that are NOT yet registered, each one an add away. This is the
   * "find harnesses on this machine" flow — the operator picks which to add,
   * so a big checkout does not flood the Library the way a blanket scan
   * (which registers everything it finds) would.
   */
  const discoverView = (): unknown => {
    const registered = new Set(registry.list().map((e) => e.dir));
    const roots = registry.listScanRoots();
    const errors: string[] = [];
    const seen = new Set<string>();
    const candidates: Array<{ dir: string; specName: string; target: string }> = [];
    let alreadyRegistered = 0;
    for (const scanRoot of roots) {
      let found: ReturnType<typeof discoverHarnesses>;
      try {
        found = discoverHarnesses(scanRoot.dir);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        continue;
      }
      for (const h of found) {
        if (seen.has(h.dir)) continue;
        seen.add(h.dir);
        if (registered.has(h.dir)) {
          alreadyRegistered += 1;
          continue;
        }
        const header = readHeaderSafe(h.dir);
        candidates.push({
          dir: h.dir,
          specName: header.name ?? basename(h.dir),
          target: header.target ?? "unknown",
        });
      }
    }
    candidates.sort((a, b) => a.dir.localeCompare(b.dir));
    return {
      roots: roots.length,
      candidates,
      alreadyRegistered,
      errors,
      note:
        roots.length === 0
          ? "no scan roots configured — add one and discovery can search this machine"
          : candidates.length === 0
            ? "every harness under the scan roots is already registered"
            : null,
    };
  };

  const scanAll = (): unknown => {
    const errors: string[] = [];
    let roots = 0;
    let discovered = 0;
    let added = 0;
    let refreshed = 0;
    for (const scanRoot of registry.listScanRoots()) {
      roots += 1;
      let found: ReturnType<typeof discoverHarnesses>;
      try {
        found = discoverHarnesses(scanRoot.dir);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        continue;
      }
      for (const h of found) {
        discovered += 1;
        const header = readHeaderSafe(h.dir);
        const existing = registry.get(h.dir);
        registry.upsert({
          dir: h.dir,
          ...(header.name !== undefined ? { specName: header.name } : {}),
          ...(header.target !== undefined ? { target: header.target } : {}),
          origin: "scan",
          originDetail: "scan",
        });
        if (existing === undefined) added += 1;
        else refreshed += 1;
      }
      registry.updateScanRoot(scanRoot.dir, { lastScanAt: new Date(now()).toISOString() });
    }
    return { roots, discovered, added, refreshed, errors };
  };

  const fleetCosts = (): unknown => {
    const rows: unknown[] = [];
    let totalUsdMicros = 0;
    let spend7dUsdMicros = 0;
    let calls = 0;
    for (const entry of visibleEntries()) {
      if (entry.missingSince !== null) continue;
      const rollup = cache.get(entry.id, entry.dir, now());
      const costs = rollup.costBreakdown;
      totalUsdMicros += costs.totalUsdMicros;
      spend7dUsdMicros += costs.spend7dUsdMicros;
      calls += costs.calls;
      rows.push({ id: entry.id, specName: entry.specName, costs });
    }
    return { harnesses: rows, fleet: { totalUsdMicros, spend7dUsdMicros, calls } };
  };

  // ---- M4: health, signals, onboarding, search, plugins -------------------

  /**
   * One harness's health score (HM-11).
   *
   * Every input is a panel that already exists — preflight (the Start
   * gate), eval health (the Library column), incidents and the spec lint
   * (Security and Spec), supervision state (Runs), the capability badges
   * (the fleet row) and the dream states (Schedulers). The score is folded
   * from them here so the number and the screens can never disagree.
   */
  const healthFor = async (entry: HangarHarnessEntry): Promise<HealthResult> => {
    const dir = liveDirOr404(entry);
    const yamlText = readYamlSafe(dir);
    const view = specView(dir, env);
    let preflight: { items: readonly HealthPreflightItem[] } | null = null;
    try {
      const merged = mergedSpawnEnv(env, dir, entry.target);
      const report = await runPreflight({
        harnessDir: dir,
        env: merged.env,
        envFiles: merged.envFileRefs,
      });
      preflight = { items: report.items };
    } catch (err) {
      onWarn(
        `hangar-server: preflight failed for ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let evals: EvalHealth | null = null;
    try {
      evals = evalHealth(join(dir, ".crewhaus", "evals"), view.specName);
    } catch {
      evals = null;
    }
    const cadence = cadenceToMs(declaredCadences(yamlText).dream ?? null);
    const dreams = dreamStates(dir).map((row) => ({
      specName: row.specName,
      ...dreamOverdue(
        cadence,
        (row.state ?? null) as { lastRunAt?: unknown; lastOutcome?: unknown } | null,
        now(),
      ),
    }));
    // NOTE the inputs that are NOT here: `view.envRefs` and the budget
    // badge. Both are spec-TEXT derivations, and the score is the one place
    // they must not be used — `envRefs` counts `$VAR` tokens found in
    // comments and prompt prose, and cannot see an either-or credential
    // group at all. Every credential and spend signal comes from the
    // preflight report above, which is the same gate Start runs.
    return computeHealth({
      preflight,
      evalHealth: evals,
      openIncidents: countOpenIncidents(dir),
      procState: processes.peek(dir)?.snapshot().state ?? null,
      specIssues: view.issues,
      specUnreadable: view.specUnreadable,
      dreams,
    });
  };

  /** The fleet's conditions for a notifications tick, one harness that cannot be read included. */
  const signalsOf = createHarnessSignals({
    env,
    now,
    procStateOf: (dir) => processes.peek(dir)?.snapshot().state ?? null,
    onWarn,
  });

  /** Home's address, for the link a notice carries; known once Home listens. */
  let notifyOrigin = "http://127.0.0.1";
  /**
   * Home's notifications: who is told what, where and when, deduplicated on a ledger a
   * restart keeps. The sinks the operator ticks in Settings are the sinks that fire: real
   * by default, and `opts.notificationSinks` for tests.
   */
  const notifications = createHomeNotifications({
    hangarRoot,
    now,
    onWarn,
    settings: () => settings.get().notifications,
    harnesses: () => {
      // A notice names a harness by its registry slug, never its spec's free-text name.
      const slugs = new Map(visibleEntries().map((e) => [e.id, e.slug]));
      return liveHarnesses().map((h) => {
        const slug = slugs.get(h.id);
        return { ...h, groups: h.groups ?? [], ...(slug !== undefined ? { slug } : {}) };
      });
    },
    signals: () => signalsOf(visibleEntries()),
    attentionOf: (harness, at) => harnessAttentionOf(hangarRoot, harness, harness.dir, at, false),
    access: () => signIn.snapshot(),
    domains: homeAccess.domains,
    approvers,
    actorOf: (dir, principal) =>
      controlService.decisions.readActorOf(dir, { kind: "principal", principal }),
    ownerLabel: operator,
    senders:
      opts.notificationSinks !== undefined
        ? sendersFromSinks(opts.notificationSinks)
        : defaultSenders(),
    link: () => `${ownerSettings.baseUrl ?? notifyOrigin}/#/home/needs-you`,
    service: () => serviceView(),
    updateSettings: (patch) => {
      settings.update({ notifications: patch });
    },
  });

  /** Whether Home keeps delivering with this window closed: the installed service's state. */
  const serviceView = (): {
    readonly present: boolean;
    readonly state: "running" | "installed" | "absent";
    readonly note: string;
    readonly verb: string | null;
  } => {
    if (homeMode === "resident") {
      return {
        present: true,
        state: "running",
        note: "Home is running as a service: notifications arrive while this window is closed",
        verb: null,
      };
    }
    let unit: "absent" | "installed" = "absent";
    try {
      unit = opts.residentUnit?.() ?? "absent";
    } catch {
      unit = "absent";
    }
    return unit === "installed"
      ? {
          present: true,
          state: "installed",
          note: "The service is installed but not running here: notifications stop when this window closes",
          verb: "crewhaus hangar status",
        }
      : {
          present: false,
          state: "absent",
          note: "Install the service to get notifications while this window is closed",
          verb: "crewhaus hangar install",
        };
  };

  /** GET /api/notifications — the rules, the caller's own list and what reached them. A read. */
  const notificationsView = (): unknown => {
    const current = settings.get().notifications;
    const access = currentRequestAccess();
    const caller = access?.caller ?? requestCaller();
    const manages = requestAllows("home.settings.manage");
    const person = notifications.personOf(caller, manages);
    const reader = {
      canRead: (harness: string): boolean => visibleToRequest(harness),
      seesPeople: (ref: string): boolean => access?.peopleAllowed({ ref }) ?? false,
    };
    const list = notifications.inApp(person, reader);
    const inApp = list.entries;
    return {
      rules: current.rules,
      quietHours: current.quietHours,
      mutedGroups: current.mutedGroups,
      /** Only whoever manages Home's settings sees where the webhook posts. */
      webhookUrl: manages ? current.webhookUrl : null,
      webhookSet: holdsWebhook(current),
      /** Where a notice can reach this caller now, and why not. */
      sinkAvailability: notifications.sinkRows(person),
      /** What reached the caller in the last minute, newest first: the toast list. */
      delivered: notifications.recent(person, reader, manages),
      /** What the last tick held or did not send to the caller, with the reason. */
      suppressed: notifications.suppressed(person, reader, manages),
      /** The caller's own list, newest first, with their preferences as they stand now. */
      inApp,
      badge: inApp.length,
      /** Older entries of the caller's list were left out. */
      inAppTruncated: list.truncated,
      /** The caller's own preferences: shown to them alone. */
      mine: mineOf(notifications.recordOf(person)),
      /** What the caller may change here: Home's block, or only their own. */
      you: { manage: manages, owner: person.owner },
      /** Whether delivery goes on with this window closed. */
      service: serviceView(),
      cliTwin: "crewhaus notify status",
    };
  };

  /** The registry rows the omnibox indexes over. */
  const indexHarnesses = (): ReadonlyArray<{
    id: string;
    specName: string;
    dir: string;
    groups: readonly string[];
    tags: readonly string[];
  }> =>
    visibleEntries()
      .filter((e) => e.missingSince === null && existsSync(e.dir))
      .map((e) => ({
        id: e.id,
        specName: e.specName,
        dir: e.dir,
        groups: e.groups,
        tags: e.tags,
      }));

  // ---- M2: process, control, and the fleet inboxes -------------------------

  /** Every live registered harness, as the inbox folders want it. */
  const liveHarnesses = (): Array<ApprovalHarness & ReviewHarness & ActivityHarness> =>
    visibleEntries()
      .filter((e) => e.missingSince === null && existsSync(e.dir))
      .map((e) => ({ id: e.id, dir: e.dir, specName: e.specName, groups: e.groups }));

  /**
   * The supervision handle for a harness, RE-ATTACHED to a daemon this
   * manager did not spawn: adopt-before-act, for every path that changes a
   * process. A daemon started from a terminal, by a launchd unit, or for a
   * harness registered after boot is attached here before Home signals it,
   * exactly as `crewhaus daemon stop` does. `adoptIfRunfile()` returns at once
   * unless a runfile exists AND this supervisor holds no pid. Reads use
   * {@link observedFor}; Home's tick attaches what reads only observe.
   */
  const processFor = async (entry: HangarHarnessEntry): Promise<HarnessProcess> => {
    liveDirOr404(entry);
    const handle = processes.get(entry);
    try {
      await handle.supervisor.adoptIfRunfile();
    } catch (err) {
      // A failed adoption must not fail the read: the honest answer is the
      // un-adopted picture plus a warning, never a 500.
      onWarn(
        `hangar-server: adopt failed for ${handle.harnessDir}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return handle;
  };

  /**
   * The supervision handle for a read: never adopts, clears or patches anything. What
   * the runfile says is observed (`observeRunfile`, the check adoption makes) and shown
   * beside the supervisor's own picture; the next tick attaches a live one.
   */
  const observedFor = (
    entry: HangarHarnessEntry,
  ): { readonly handle: HarnessProcess; readonly observed: RunfileObservation } => {
    liveDirOr404(entry);
    const handle = processes.get(entry);
    let observed: RunfileObservation = { state: "none" };
    try {
      observed = observeRunfile(handle.harnessDir, processes.ops);
    } catch {
      observed = { state: "none" };
    }
    return { handle, observed };
  };

  /**
   * The typed preflight refusal, with the acknowledgeable/unforceable split
   * kept explicit. An operator often knows better than an offline check —
   * except about missing channel secrets, which the compiled daemon's own
   * boot gate exits 2 on, so "start anyway" there would spawn a process
   * guaranteed to die.
   */
  const gateRefusalBody = (gate: GateDecision): Record<string, unknown> => ({
    ok: false,
    reason: "preflight-blocked",
    refused: gate.refused.map((item) => ({
      id: item.id,
      area: item.area,
      level: item.level,
      message: item.message,
      remediation: item.remediation ?? null,
      // The distinction the Start-anyway button must respect.
      acknowledgeable: !isUnforceable(item),
    })),
    unforceable: gate.unforceable.map((item) => item.id),
    acknowledged: gate.acknowledged.map((item) => item.id),
    report: { ok: gate.report.ok },
  });

  /** A job refused before it was enqueued, in the same shape: acknowledging the item, for
   *  this one job, lets it through. */
  const jobRefusalBody = (err: JobRefusedError): Record<string, unknown> => ({
    ok: false,
    reason: "preflight-blocked",
    refused: [
      {
        id: err.item.id,
        area: err.item.area,
        level: err.item.level,
        message: err.item.message,
        remediation: err.item.remediation ?? null,
        acknowledgeable: !isUnforceable(err.item),
      },
    ],
    unforceable: isUnforceable(err.item) ? [err.item.id] : [],
    acknowledged: [],
    report: { ok: false },
  });

  /** control.v1 answers are ALWAYS a 200 envelope: the UI needs the reason
   *  text in the disabled/refused cases just as much as in the happy one,
   *  and a non-2xx would make the client's `api.js` throw instead of
   *  rendering it. */
  const controlEnvelope = (result: ControlResult<unknown>): Record<string, unknown> => {
    if (result.ok) return { ok: true, upstreamStatus: result.status, ...(result.body as object) };
    const refusal: ControlRefusal = result;
    return {
      ok: false,
      code: refusal.code,
      reason: refusal.reason,
      upstreamStatus: refusal.status,
      retryable: refusal.retryable,
      // True ⇒ a fact about this bundle, not a fault: render the control
      // disabled-with-reason rather than an error.
      expected: refusal.expected,
      ...(refusal.lane !== undefined ? { lane: refusal.lane } : {}),
    };
  };

  const procView = (
    entry: HangarHarnessEntry,
    handle: HarnessProcess,
    observed?: RunfileObservation,
  ): Record<string, unknown> => {
    const dir = handle.harnessDir;
    const snapshot = handle.snapshot();
    const runfile = readRunfile(dir) ?? null;
    // Whether this Home holds the process. A live runfile it does not hold yet is shown
    // running, from the runfile, until the next tick attaches it.
    const attached = snapshot.pid !== undefined;
    const seen = !attached && observed?.state === "live" ? observed.runfile : undefined;
    const bundle = resolveBundle(dir, handle.target);
    const controlPort = handle.controlPort() ?? null;
    // Plan-building is a filesystem probe, not a spawn. `cliTwin` is the
    // command an operator could paste — deliberately WITHOUT the env, which
    // carries the control token.
    const preview = handle.planPreview();
    const launch =
      "plan" in preview
        ? {
            mode: preview.plan.launchMode,
            canResume: preview.plan.canResume,
            cliTwin: cliTwin(preview.plan),
            detached: preview.plan.detached,
            supervised: preview.plan.supervised,
            envFiles: preview.plan.envFiles,
            overrides: preview.plan.overrides,
            error: null,
          }
        : {
            mode: null,
            canResume: false,
            cliTwin: null,
            detached: false,
            supervised: false,
            envFiles: [],
            overrides: [],
            error: {
              message: preview.error.message,
              remedy: preview.error instanceof SpawnPlanError ? preview.error.remedy : null,
            },
          };
    const specYaml = readSpecYaml(dir);
    const access = currentRequestAccess();
    const marks = peopleMarksOf({ hangarRoot, now }, access, entry.id, dir);
    const named =
      snapshot.sessionId !== undefined &&
      namesConversation(marks, snapshot.runId, snapshot.sessionId);
    return {
      id: entry.id,
      target: handle.target,
      runClass: runClassFor(handle.target),
      state: seen !== undefined ? "running" : snapshot.state,
      runId: seen?.runId ?? snapshot.runId ?? null,
      pid: seen?.pid ?? snapshot.pid ?? null,
      startedAt: seen?.startedAt ?? snapshot.startedAt ?? null,
      sessionId: (named ? snapshot.sessionId : undefined) ?? null,
      adopted: snapshot.adopted === true,
      attached,
      note: seen !== undefined ? "running (not attached): Home attaches on its next check" : null,
      draining: handle.isDraining(),
      restartsInWindow: snapshot.restartsInWindow,
      nextRestartAtMs: snapshot.nextRestartAtMs ?? null,
      lastExit: snapshot.lastExit ?? null,
      forensics:
        snapshot.forensics === undefined
          ? null
          : forensicsShown(snapshot.forensics, marks, access?.canReadContent(entry.id) === true),
      runfile,
      control: {
        port: controlPort,
        available: controlPort !== null,
        reason:
          controlPort !== null
            ? null
            : "no control port recorded — the daemon is not running, or its bundle predates crewhaus.control.v1",
      },
      bundle: {
        present: bundle !== undefined,
        dir: bundle?.bundleDir ?? null,
        entry: bundle?.entry ?? null,
        freshness: bundleFreshness({
          specYaml,
          specPath: join(dir, "crewhaus.yaml"),
          outDir: bundle?.bundleDir ?? join(dir, "dist"),
          entryPath: bundle?.entryPath ?? join(dir, "dist", "agent.ts"),
        }),
      },
      launch,
      recentRuns: runRowsShown(runsView(dir, 10).runs, marks),
    };
  };

  /** Whether the current request's caller is the owner of the harness in `dir`. */
  const ownsHarness = (dir: string): boolean => {
    const caller = currentRequestAccess()?.caller;
    if (caller === undefined) return false;
    const service = caller.via === "service" ? { service: true as const } : {};
    const actor = { kind: "principal" as const, principal: caller.principal, ...service };
    return isHarnessOwner(dir, actor, { hangarRoot, now: opts.now ?? (() => Date.now()) });
  };

  /**
   * Activate a prepared build: the activation gates, then the records. A failed gate
   * answers 409 with the deployment as it stands.
   */
  const activateRoute = async (
    entry: HangarHarnessEntry,
    dep: string,
    body: Record<string, unknown>,
  ): Promise<{ readonly body: unknown; readonly status: number }> => {
    if (!DEPLOYMENT_ID_RE.test(dep)) throw new HttpError(400, "not a deployment id");
    const environment = body["environment"];
    if (environment !== undefined && typeof environment !== "string") {
      throw new HttpError(400, '"environment" must be a string');
    }
    const command = currentCommand();
    const actor = command?.by ?? "sys:executor";
    const answer = await activateDeployment({
      harnessDir: liveDirOr404(entry),
      dep,
      actor,
      actorIsService: isServiceActor(hangarRoot, actor),
      actorIsOwner: ownsHarness(liveDirOr404(entry)),
      hangarRoot,
      cmd: command?.commandId ?? dep,
      gates: activationGates(AREA_RUNTIMES),
      ...(typeof environment === "string" && environment !== "" ? { environment } : {}),
      ...(body["autostart"] === false ? { autostart: false } : {}),
      registryId: entry.id,
      now: opts.now ?? (() => Date.now()),
    });
    if (answer.ok) {
      return {
        status: 200,
        body: { ok: true, deployment: answer.record, superseded: answer.superseded },
      };
    }
    const status =
      answer.code === "not_found"
        ? 404
        : answer.code === "forbidden"
          ? 403
          : answer.code === "unavailable"
            ? 503
            : 409;
    return {
      status,
      body: {
        ok: false,
        code: answer.code,
        message: answer.message,
        current: answer.current ?? null,
        verb: answer.verb ?? null,
        gates: answer.gates ?? [],
      },
    };
  };

  /** One member's refusal, as one line — the same vocabulary the per-harness
   *  routes use, flattened so a sweep's summary reads as a list. */
  function groupRefusalMessage(dir: string, result: StartResult & { readonly ok: false }): string {
    switch (result.reason) {
      case "disabled":
        return result.message;
      case "already-running":
        return "already running (the runfile is the lock)";
      case "preflight-blocked":
        return `preflight refused: ${result.gate.refused.map((i) => i.message).join("; ")}`;
      case "prepare-refused":
        return result.refusal.message;
      case "build-not-active":
        return result.message;
      case "plan-failed":
        return namedFromInside(dir, result.error.message);
    }
  }

  /** A start or a restart, and what it answers: the caller masks it, a refusal like a success. */
  const startProc = async (
    entry: HangarHarnessEntry,
    body: Record<string, unknown>,
    restart: boolean,
  ): Promise<{ readonly body: Record<string, unknown>; readonly status: number }> => {
    const handle = await processFor(entry);
    const acknowledge = asStringArray(body["acknowledge"]);
    const gateOptions = {
      ...(body["force"] === true ? { force: true } : {}),
      ...(acknowledge !== undefined ? { acknowledge } : {}),
    };
    const result = restart
      ? await handle.supervisor.restart(gateOptions)
      : await handle.supervisor.start(gateOptions);
    if (result.ok) {
      // A daemon that just started is not draining, whatever a previous
      // drain left latched — the supervisor clears its own operator-stop
      // latch on a successful start, and the display flag must follow.
      handle.clearDraining();
      return {
        status: 200,
        body: {
          ok: true,
          runId: result.runId,
          pid: result.pid ?? null,
          state: handle.snapshot().state,
          // "recompiled dist/", "postCompile hook ok" — the console says what
          // it did on the way in rather than leaving a recompile invisible.
          prepared: result.prepared ?? [],
        },
      };
    }
    // A refusal is a 409. A restart refused before it stopped anything says the daemon keeps
    // running.
    const kept = result.kept === true ? { running: true } : {};
    const refused = (body: Record<string, unknown>) => ({
      status: 409,
      body: { ...body, ...kept },
    });
    switch (result.reason) {
      case "disabled":
        // The operator disabled this harness (or its operator record cannot be read);
        // enabling it clears it.
        return refused({
          ok: false,
          reason: "disabled",
          message: result.message,
          verb: "crewhaus daemon enable",
        });
      case "prepare-refused":
        // Like the gate: well-formed request, refused by a fact about
        // the harness. The step's own output is what makes it actionable.
        return refused({
          ok: false,
          reason: "prepare-refused",
          stage: result.refusal.stage,
          message: result.refusal.message,
          exitCode: result.refusal.exitCode ?? null,
          // Already scrubbed at the capture (`runPrepareCommand`).
          output: result.refusal.output,
        });
      case "already-running":
        return refused({
          ok: false,
          reason: "already-running",
          message: "a daemon is already running for this harness (the runfile is the lock)",
          runfile: result.runfile ?? null,
        });
      case "preflight-blocked":
        // 409, not 400: the request was well-formed and the refusal is a
        // fact about the harness that `force`/`acknowledge` may clear.
        return refused(gateRefusalBody(result.gate));
      case "build-not-active":
        // The build on disk is not the active deployment's. Activating it, or
        // restoring the active build, clears it.
        return refused({
          ok: false,
          reason: "build-not-active",
          message: result.message,
          verb: "crewhaus deploy activate",
        });
      case "plan-failed":
        return refused({
          ok: false,
          reason: "plan-failed",
          message: namedFromInside(entry.dir, result.error.message),
          // The UI turns a remedy into a button, not an error toast.
          remedy: result.error instanceof SpawnPlanError ? result.error.remedy : null,
        });
    }
  };

  /**
   * A stop/drain that held no pid while a live runfile says a daemon IS
   * running. The supervisor reports this rather than claiming `stopped`,
   * because "I signalled nothing and the daemon is still there" and "the
   * daemon is gone" are opposite facts that the console renders identically.
   */
  const notAdopted = (result: StopResult): boolean =>
    !result.stopped && result.reason === "not-adopted";

  const notAdoptedBody = (verb: string, result: StopResult): Record<string, unknown> => ({
    ok: false,
    reason: "not-adopted",
    message: `${verb} reached no daemon: a runfile says one is running, but this manager could not adopt it (a foreign pid, a runfile from another machine, or a process it may not signal). Nothing was signalled.`,
    runfile: result.runfile ?? null,
  });

  /** True while the supervisor is on its way out — the states in which a
   *  `draining` flag is still telling the truth. */
  const isGoingAway = (handle: HarnessProcess): boolean => {
    const state = handle.snapshot().state;
    return state === "running" || state === "draining";
  };

  /**
   * Where a control call reaches the daemon: the port this Home holds for it, or, for a
   * read of a daemon it has not attached yet, the port its live runfile records.
   */
  const controlTarget = (
    handle: HarnessProcess,
    observed?: RunfileObservation,
  ): {
    harnessDir: string;
    controlPort: number | undefined;
  } => {
    const seen =
      observed?.state === "live" && handle.snapshot().pid === undefined
        ? knownControlPort(observed.runfile.controlPort)
        : undefined;
    return { harnessDir: handle.harnessDir, controlPort: seen ?? handle.controlPort() };
  };

  const schedulersFor = async (
    handle: HarnessProcess,
    observed?: RunfileObservation,
  ): Promise<unknown> => {
    const status = await control.status(controlTarget(handle, observed));
    return buildSchedulersView({
      harnessDir: handle.harnessDir,
      specYaml: readSpecYaml(handle.harnessDir),
      target: handle.target,
      // Cadence is offline-knowable; PHASE is only knowable inside the
      // process that armed the timer, so it appears only when control does.
      ...(status.ok ? { control: status.body } : { controlReason: status.reason }),
    });
  };

  // ---- dispatch -----------------------------------------------------------

  const readBody = async (req: Request): Promise<Record<string, unknown>> => {
    let parsed: unknown;
    try {
      parsed = await req.json();
    } catch {
      throw new HttpError(400, "invalid JSON body");
    }
    if (!isRecord(parsed)) throw new HttpError(400, "body must be a JSON object");
    return parsed;
  };

  const requireAbsoluteDir = (value: unknown, field: string): string => {
    if (typeof value !== "string" || value.length === 0) {
      throw new HttpError(400, `missing "${field}"`);
    }
    if (!isAbsolute(value)) throw new HttpError(400, `"${field}" must be an absolute path`);
    return resolve(value);
  };

  /**
   * The M3 detail surface — ~180 routes across eleven groups — dispatched
   * from one place.
   *
   * Every guard the M1/M2 branches apply by hand is applied HERE, once, for
   * every M3 route: the `:id` is shape-checked and resolved against the
   * registry (the allowlist), a vanished directory 404s before any handler
   * runs, remaining params were guarded during matching, POST/PUT bodies are
   * proven to be JSON objects, harness-relative reads go through a
   * containment closure, and whatever comes back is masked on the way out.
   *
   * That uniformity is the point: six people are filling these handlers in
   * parallel, and not one of them should be re-deriving path safety.
   */
  const runM3 = async (req: Request, url: URL, match: M3Match): Promise<Response> => {
    const { route, params } = match;
    const perHarness = params["id"] !== undefined;
    let entry: HangarHarnessEntry | null = null;
    let harnessDir: string | null = null;
    if (perHarness) {
      entry = entryOr404(params["id"] as string);
      harnessDir = liveDirOr404(entry);
    }
    const body =
      route.method === "POST" || route.method === "PUT" ? await readBody(req) : ({} as const);
    const dir = harnessDir;
    const spawnEnv = dir === null ? undefined : mergedSpawnEnv(env, dir);
    /** The registered harnesses inside this one, real dirs resolved once per request. */
    let nested: Array<{ readonly id: string; readonly real: string }> | undefined;
    const context: M3Context = {
      entry,
      harnessDir,
      // Only a harness adopted here with `crewhaus harness adopt` (its row carries `home`) has its own code check its spec.
      adopted: entry !== null && runsOwnCode(entry),
      params,
      query: url.searchParams,
      body,
      // Harness `.env` layered over the manager's env — the same picture
      // preflight and spawns see. Values, because a handler may need to sign
      // a synthetic inbound server-side; never serialize one.
      env: spawnEnv?.env ?? env,
      envFileRefs: spawnEnv?.envFileRefs ?? [],
      now,
      operator,
      principal: requestCaller().principal,
      storedActor: async () => storedCaller(dir),
      ...(opts.checkPort !== undefined ? { checkPort: opts.checkPort } : {}),
      authorize: (permission, target) => {
        const access = currentRequestAccess();
        const at = target ?? (entry !== null ? { harness: entry.id } : undefined);
        if (access !== undefined) return access.authorize(permission, at);
        // Outside a request nothing is authorized.
        return { allow: false, needs: permission, role: null };
      },
      contain: (segments) => {
        if (dir === null) throw new HttpError(400, "not a per-harness route");
        // Per FILE, never per directory: a listed name can be a symlink. Home's own
        // records are never read or written through a harness, wherever it is.
        const found = harnessPathOf(dir, hangarRoot, segments);
        if (found.ok) return found.path;
        throw found.reason === "escapes"
          ? new HttpError(400, "path escapes the harness directory")
          : new HttpError(403, "this path holds Home's own records and is not served here");
      },
      harnesses: (): readonly M3Harness[] => liveHarnesses(),
      // Every registered row, not only those this request may read: a harness the caller
      // cannot see is still never read through the one that holds it.
      nestedHarnessAt: (real) => {
        if (dir === null) return undefined;
        nested ??= (() => {
          const own = realOr(dir);
          return registry
            .list()
            .map((row) => ({ id: row.id, real: realOr(row.dir) }))
            .filter((row) => row.real !== own && isWithin(own, row.real));
        })();
        const hit = nested.find((row) => isWithin(row.real, real));
        if (hit === undefined) return undefined;
        return { id: hit.id, visible: context.authorize("h.read", { harness: hit.id }).allow };
      },
      process: async () => {
        if (entry === null) throw new HttpError(400, "not a per-harness route");
        // A read never attaches: only a route that acts adopts before it acts.
        if (req.method === "GET" || req.method === "HEAD") return observedFor(entry).handle;
        return await processFor(entry);
      },
      control,
      jobs: processes.jobs,
      // Each job is checked where it runs (a fleet route's job runs in the server's own
      // directory); `acknowledge` in the request covers this one job and is not kept.
      submitJob: (kind, argv) => {
        const acknowledge = asStringArray(body["acknowledge"]);
        return processes.jobs.submit({
          harnessDir: dir ?? "",
          ...(entry !== null ? { harnessId: entry.id } : {}),
          kind,
          argv,
          ...(acknowledge !== undefined ? { acknowledge } : {}),
          ...commandFields(),
        });
      },
      checkJob: () => {
        const acknowledge = asStringArray(body["acknowledge"]);
        processes.jobs.check({
          harnessDir: dir ?? "",
          ...(acknowledge !== undefined ? { acknowledge } : {}),
        });
      },
      warn: onWarn,
      hangarRoot,
      pluginsDir,
      registry,
    };
    let result: unknown;
    try {
      result = await route.handler(context);
    } catch (err) {
      // A job refused before it was enqueued answers like `/proc/start`'s gate.
      if (err instanceof JobRefusedError) {
        return json(
          homeAnswer(
            { error: err.message, ...jobRefusalBody(err) },
            dir === null ? fleetScrub() : harnessScrub(dir),
          ),
          409,
        );
      }
      // A refusal is masked and scrubbed like any answer, its message too.
      if (err instanceof HttpError) {
        return refusalAnswer(err, dir === null ? fleetScrub() : harnessScrub(dir));
      }
      throw err;
    }
    if (result instanceof Response) return result;
    // Masked AND SCRUBBED unconditionally, in one place, so a handler written
    // next month inherits both layers without knowing they exist. Defense in
    // depth, not permission: a handler that reads free text still masks it
    // itself, because key-based redaction cannot see into prose — and the
    // scrubber is the only layer that catches a credential with no shape
    // under an innocent key, which is what leaked from twenty routes.
    return json(homeAnswer(result, dir === null ? fleetScrub() : harnessScrub(dir)));
  };

  const handleHarnessSub = async (
    req: Request,
    url: URL,
    entry: HangarHarnessEntry,
    rest: readonly string[],
  ): Promise<Response> => {
    const method = req.method;
    const [head, ...tail] = rest;

    /**
     * ONE EXIT for every M1/M2 per-harness payload — the same guarantee
     * `runM3` gives the detail surface.
     *
     * These branches each called `json()` directly, some with `maskDeep` and
     * some without, which is how the transcript, session-list, spec, eval and
     * run routes ended up echoing an opaque `.env`-held credential while the
     * routes beside them did not. Masking is idempotent, so wrapping a
     * payload a handler already masked costs nothing and the wrapper cannot
     * be forgotten.
     *
     * Built lazily and once per request: a harness whose directory has
     * vanished 404s in the branch, and only then, rather than here.
     */
    let scrubMemo: TextScrubber | undefined;
    const scrubOf = (): TextScrubber => {
      if (scrubMemo === undefined) {
        scrubMemo =
          entry.missingSince === null && existsSync(entry.dir)
            ? harnessScrub(entry.dir)
            : (text) => text;
      }
      return scrubMemo;
    };
    const jsonMasked = (value: unknown, status?: number): Response =>
      json(homeAnswer(value, scrubOf()), status);

    if (head === "relocate" && method === "POST" && tail.length === 0) {
      // Moving a harness decides which directory every route on it reads and writes: a
      // person who manages the whole Home's registry does it, never a token.
      const via = requestCaller().via;
      if (via === "service" || via === "scoped" || !requestAllows("home.registry.manage")) {
        throw forbiddenOn("home.registry.manage");
      }
      const body = await readBody(req);
      const newDir = requireAbsoluteDir(body["newDir"], "newDir");
      if (!existsSync(newDir) || !statSync(newDir).isDirectory()) {
        throw new HttpError(400, "newDir does not exist");
      }
      const refused = relocationRefusal(
        newDir,
        hangarRoot,
        registry
          .list()
          .filter((other) => other.id !== entry.id)
          .map((other) => other.dir),
      );
      if (refused !== null) throw new HttpError(409, refused);
      try {
        return jsonMasked({ entry: registry.relocate(entry.id, newDir) });
      } catch (err) {
        throw new HttpError(409, err instanceof Error ? err.message : String(err));
      }
    }

    if (method === "PUT" && tail.length === 0) {
      const body = await readBody(req);
      if (head === "groups") {
        // `{group, order}` sets this member's BOOT position inside one
        // group — distinct from `{groups}`, which sets membership. Both on
        // one route because they are the same field's two halves, and a
        // caller that sends neither gets told which it meant to send.
        const groupName = body["group"];
        if (typeof groupName === "string" && groupName !== "") {
          const raw = body["order"];
          if (raw !== null && (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1)) {
            throw new HttpError(400, '"order" must be a positive integer, or null to clear it');
          }
          return jsonMasked({
            entry: registry.setGroupOrder(entry.id, groupName, raw === null ? undefined : raw),
          });
        }
        const groups = asStringArray(body["groups"]);
        if (groups === undefined) {
          throw new HttpError(400, 'missing "groups" string array (or {group, order})');
        }
        return jsonMasked({ entry: registry.setGroups(entry.id, groups) });
      }
      if (head === "tags") {
        const tags = asStringArray(body["tags"]);
        if (tags === undefined) throw new HttpError(400, 'missing "tags" string array');
        return jsonMasked({ entry: registry.setTags(entry.id, tags) });
      }
      if (head === "pin") {
        if (typeof body["pinned"] !== "boolean")
          throw new HttpError(400, 'missing "pinned" boolean');
        return jsonMasked({ entry: registry.setPinned(entry.id, body["pinned"]) });
      }
      if (head === "visibility") {
        // Hide from (or return to) the Library's default view. The entry
        // stays registered with all its state — "don't show all harnesses
        // unless added" is curation, and curation must be reversible.
        if (typeof body["hidden"] !== "boolean")
          throw new HttpError(400, 'missing "hidden" boolean');
        return jsonMasked({ entry: registry.setHidden(entry.id, body["hidden"]) });
      }
      if (head === "notes") {
        if (typeof body["notes"] !== "string") throw new HttpError(400, 'missing "notes" string');
        return jsonMasked({ entry: registry.setNotes(entry.id, body["notes"]) });
      }
      throw new HttpError(404, "not found");
    }

    // ---- M2 writes: process control, control.v1, inboxes, action faces ----
    if (method === "POST") {
      if (head === "deployments" && tail.length === 2 && tail[1] === "activate") {
        const answer = await activateRoute(entry, tail[0] as string, await readBody(req));
        return jsonMasked(answer.body, answer.status);
      }
      if (head === "proc" && tail.length === 1) {
        const verb = tail[0];
        const handle = await processFor(entry);
        if (verb === "start" || verb === "restart") {
          const answer = await startProc(entry, await readBody(req), verb === "restart");
          return jsonMasked(answer.body, answer.status);
        }
        if (verb === "stop") {
          const result = await handle.supervisor.stop();
          if (notAdopted(result)) return jsonMasked(notAdoptedBody("stop", result), 409);
          return jsonMasked({ ok: true, stopped: result.stopped, forced: result.forced });
        }
        if (verb === "drain") {
          // The supervisor drives the state and awaits the exit; the control
          // call itself is ours. `markDraining` is what makes the imminent
          // exit-0 read as an OPERATOR STOP instead of "exited cleanly
          // (unexpected)" — which would restart what we just shut down.
          // Only when there is a pid to drain, though: with none the drain
          // is either a no-op or a `not-adopted` refusal, and marking either
          // would latch an operator stop no daemon was ever told about.
          if (handle.snapshot().pid !== undefined) handle.markDraining();
          let outcome: ControlResult<unknown> | undefined;
          try {
            const result = await handle.supervisor.drain(async () => {
              outcome = await control.drain(controlTarget(handle));
              if (!outcome.ok) throw new Error(outcome.reason);
            });
            if (notAdopted(result)) return jsonMasked(notAdoptedBody("drain", result), 409);
            return jsonMasked({
              ok: true,
              stopped: result.stopped,
              // True when control.v1 was unavailable and the supervisor fell
              // back to SIGTERM — an honest degradation, not a failure.
              viaSignal: outcome === undefined || !outcome.ok,
              control: outcome === undefined ? null : controlEnvelope(outcome),
            });
          } finally {
            // A drain that did not actually take the daemon away must not
            // leave the flag latched: nothing else ever clears it (only an
            // `exit` event does) and every process verb in the console reads
            // it. A real drain has already cleared it via that exit.
            if (!isGoingAway(handle)) handle.clearDraining();
          }
        }
        throw new HttpError(404, "not found");
      }

      if (head === "control" && tail.length === 1) {
        const handle = await processFor(entry);
        if (tail[0] === "wake") {
          const body = await readBody(req);
          const lane = body["lane"];
          if (typeof lane !== "string" || !isControlLane(lane)) {
            throw new HttpError(400, 'missing "lane": heartbeat, schedule or schedule:<name>');
          }
          const reason = typeof body["reason"] === "string" ? body["reason"] : undefined;
          return jsonMasked(
            controlEnvelope(
              await control.wake(controlTarget(handle), {
                lane,
                ...(reason !== undefined ? { reason } : {}),
                by: requestCaller().principal,
              }),
            ),
          );
        }
        if (tail[0] === "drain") {
          // Through the supervisor, as `/proc/drain` is: the control call is ours, and
          // when it is refused the supervisor stops the daemon by signal, so a drain from
          // Home always ends with the daemon stopped. The answer stays the control call's
          // envelope, plus `stopped`, and `viaSignal` when the signal stopped it.
          if (handle.snapshot().pid !== undefined) handle.markDraining();
          let outcome: ControlResult<unknown> | undefined;
          try {
            const result = await handle.supervisor.drain(async () => {
              outcome = await control.drain(controlTarget(handle));
              if (!outcome.ok) throw new Error(outcome.reason);
            });
            if (notAdopted(result)) return jsonMasked(notAdoptedBody("drain", result), 409);
            const envelope =
              outcome !== undefined
                ? controlEnvelope(outcome)
                : controlEnvelope({
                    ok: false,
                    code: "no_control_port",
                    status: 0,
                    reason: "the daemon is not running",
                    retryable: false,
                    expected: true,
                  });
            const viaSignal = outcome !== undefined && !outcome.ok && result.stopped;
            return jsonMasked({
              ...envelope,
              stopped: result.stopped,
              ...(viaSignal ? { viaSignal: true } : {}),
            });
          } finally {
            // As `/proc/drain`: a drain that did not take the daemon away must not leave
            // the display flag latched.
            if (!isGoingAway(handle)) handle.clearDraining();
          }
        }
        throw new HttpError(404, "not found");
      }

      if (head === "approvals" && tail.length === 2) {
        const apprId = tail[0] as string;
        const verb = tail[1];
        if (!isApprovalId(apprId)) throw new HttpError(400, "invalid approval id");
        if (verb !== "grant" && verb !== "deny") throw new HttpError(404, "not found");
        await readBody(req);
        // The decision counts as the signed-in principal, decided by their class, and names
        // them; Home's own key and a Home with sign-in off are shown with Home's label. A
        // `by` in the body is not who decided.
        const caller = requestCaller();
        const actor: Parameters<typeof resolveApproval>[0]["actor"] = {
          kind: "principal",
          principal: caller.principal,
          ...(caller.via === "service" ? { service: true as const } : {}),
          display: caller.actor === null ? operator : caller.principal,
        };
        const harnessDir = liveDirOr404(entry);
        // On a harness Home governs, nothing is decided while its own list is not in place.
        if (!homeListInPlace({ hangarRoot, home: homeAccess, now }, entry, harnessDir)) {
          throw new HttpError(409, APPROVERS_UNSYNCED.message, {
            reason: APPROVERS_UNSYNCED.reason,
            remedy: APPROVERS_UNSYNCED.remedy,
          });
        }
        const result = await resolveApproval({
          decisions: controlService.decisions,
          harnessDir,
          approvalId: apprId,
          decision: verb === "grant" ? "grant" : "deny",
          actor,
        });
        if (result.outcome === "not-found") throw new HttpError(404, "no such approval");
        if (result.outcome === "unreachable") throw new HttpError(409, result.reason);
        if (result.outcome === "forbidden") throw new HttpError(403, result.reason);
        if (result.outcome === "invalid") throw new HttpError(400, result.reason);
        if (result.outcome !== "resolved") {
          // The first decision stands: say what state it left, never who made it.
          throw new HttpError(409, refusedDecisionMessage(result.outcome, result.approval));
        }
        // The decision as the v1 API serves it: who decided is never free text, and a
        // principal id only for a caller who may look people up. Whether its input may be
        // read is asked now, after the decision.
        const { approval } = result;
        const requestShown = requestShownOf({ hangarRoot, now }, currentRequestAccess());
        return jsonMasked({
          ok: true,
          approval: decisionView(
            approval,
            entry.id,
            inputShown(approval, contentVisibleToRequest(entry.id), () =>
              requestShown({ id: entry.id, dir: harnessDir }, approval),
            ),
            now(),
            requestAllows("home.access.manage"),
          ),
        });
      }

      if (head === "review" && tail.length === 1) {
        const itemId = tail[0] as string;
        if (!SAFE_SEGMENT_RE.test(itemId)) throw new HttpError(400, "invalid review item id");
        const body = await readBody(req);
        const verdict = body["verdict"];
        if (typeof verdict !== "string" || !isReviewVerdict(verdict)) {
          throw new HttpError(400, 'missing "verdict" — one of: up, down, pass, fail');
        }
        const note = typeof body["note"] === "string" ? body["note"] : undefined;
        const reviewDir = liveDirOr404(entry);
        const principal = requestCaller().principal;
        // A harness whose digest key cannot be read records no one; the verdict stands.
        const by = await storedCaller(reviewDir);
        const result = await adjudicateReview({
          harnessDir: reviewDir,
          itemId,
          verdict,
          ...(note !== undefined ? { note } : {}),
          by: principal,
          ...(by !== undefined ? { actor: { by, via: "home" } } : {}),
          nowIso: new Date(now()).toISOString(),
        });
        if (result.outcome === "not-found") throw new HttpError(404, "no such review item");
        if (result.outcome === "rejected") throw new HttpError(409, result.reason);
        // The entry goes back as the queue serves it, without a text this caller may not read.
        const shown = sessionsShownOf({ hangarRoot, now }, currentRequestAccess());
        const answered = entryFor(result.entry, {
          content: contentVisibleToRequest(entry.id),
          sessionShown: (session) => shown({ id: entry.id, dir: reviewDir }, session),
        });
        if (result.outcome === "already-resolved") {
          return jsonMasked({ ok: true, alreadyResolved: true, entry: answered });
        }
        return jsonMasked({
          ok: true,
          alreadyResolved: false,
          entry: answered,
          adjudicated: result.adjudicated,
        });
      }

      if (head === "jobs" && tail.length === 0) {
        const dir = liveDirOr404(entry);
        const body = await readBody(req);
        const kind = body["kind"];
        if (typeof kind !== "string" || !isJobKind(kind)) {
          throw new HttpError(400, 'missing "kind" — one of: doctor, compile, eval, dream-run');
        }
        // Each kind needs the permission its own route needs.
        const needed = JOB_KIND_PERMISSIONS[kind] ?? "h.job.run";
        if (!requestAllows(needed, entry.id)) throw forbiddenOn(needed, entry.id);
        // The job starts only while its kind's permission still holds.
        noteNeed(needed);
        let argv: readonly string[];
        try {
          argv =
            kind === "compile"
              ? compileJobArgv(dir)
              : jobArgv(
                  kind,
                  kind === "eval"
                    ? evalJobOptions(body, launchOffers(dir, entry.target))
                    : {
                        ...(typeof body["dataset"] === "string"
                          ? { dataset: body["dataset"] }
                          : {}),
                        ...(typeof body["graders"] === "string"
                          ? { graders: body["graders"] }
                          : {}),
                      },
                );
        } catch (err) {
          if (err instanceof JobArgumentError) throw new HttpError(400, err.message);
          throw err;
        }
        // Acknowledged for this one job: the record carries no trace of it.
        const acknowledge = asStringArray(body["acknowledge"]);
        let record: ReturnType<ProcessLayer["jobs"]["submit"]>;
        try {
          record = processes.jobs.submit({
            harnessDir: dir,
            harnessId: entry.id,
            kind,
            argv,
            ...(acknowledge !== undefined ? { acknowledge } : {}),
            ...commandFields(),
          });
        } catch (err) {
          if (err instanceof JobRefusedError) return jsonMasked(jobRefusalBody(err), 409);
          throw err;
        }
        return jsonMasked({ ok: true, job: record }, 202);
      }

      if (head === "sessions" && tail.length === 2 && tail[1] === "pin") {
        const sess = tail[0] as string;
        if (!isSessionId(sess)) throw new HttpError(400, "invalid session id");
        const body = await readBody(req);
        if (typeof body["pinned"] !== "boolean")
          throw new HttpError(400, 'missing "pinned" boolean');
        const result = await pinSession({
          harnessDir: liveDirOr404(entry),
          sessionId: sess,
          pinned: body["pinned"],
          now,
        });
        if (result.outcome === "rejected") throw new HttpError(409, result.reason);
        return jsonMasked({
          ok: true,
          pinned: result.pinned,
          pins: result.pins,
          changed: result.changed,
        });
      }

      if (head === "evals" && tail.length === 1 && tail[0] === "baseline") {
        const body = await readBody(req);
        const runId = body["runId"];
        if (typeof runId !== "string" || !isRunId(runId)) {
          throw new HttpError(400, 'missing "runId" (run_<16 hex>)');
        }
        const confirmName = body["confirmName"];
        const result = pinBaseline({
          harnessDir: liveDirOr404(entry),
          runId,
          nowIso: new Date(now()).toISOString(),
          ...(typeof confirmName === "string" ? { confirmName } : {}),
          person: isPerson(currentRequestAccess()),
          // A pin that changes a protected criterion is the owner's move: a person holding
          // the security edit permission on this harness, never a token; outside a request
          // nothing is allowed.
          authorize: () =>
            mayMoveBars(currentRequestAccess(), entry.id)
              ? { allow: true, principal: requestCaller().principal }
              : { allow: false },
        });
        if (result.outcome === "rejected") throw new HttpError(409, result.reason);
        if (result.outcome === "forbidden") throw forbiddenOn(SPEC_SECURITY_PERMISSION, entry.id);
        if (result.outcome === "needs_owner") {
          // The owner's escalation, as a protected criterion's loosening asks:
          // answered, not thrown, so its fields reach the caller.
          return jsonMasked(
            {
              error: result.reason,
              needs: SPEC_SECURITY_PERMISSION,
              confirmName: result.confirmName,
            },
            409,
          );
        }
        return jsonMasked({ ok: true, baseline: result.baseline });
      }

      throw new HttpError(404, "not found");
    }

    if (method !== "GET") throw new HttpError(405, "method not allowed");

    if (head === "proc" && tail.length === 0) {
      // A read: it observes the runfile and attaches nothing.
      const { handle, observed } = observedFor(entry);
      // maskDeep on the way out: the runfile and the plan preview carry
      // operator-supplied strings (env overrides, a bundle path, a control
      // token PATH) that no route should be trusted to have pre-filtered.
      return jsonMasked(procView(entry, handle, observed));
    }
    if (head === "runs" && tail.length === 0) {
      const dir = liveDirOr404(entry);
      const view = runsView(dir);
      const marks = peopleMarksOf({ hangarRoot, now }, currentRequestAccess(), entry.id, dir);
      return jsonMasked({ ...view, runs: runRowsShown(view.runs, marks) });
    }
    if (head === "runs" && tail.length >= 1 && tail.length <= 2) {
      const runId = tail[0] as string;
      if (!isSupervisorRunId(runId)) throw new HttpError(400, "invalid run id");
      const dir = liveDirOr404(entry);
      const { handle } = observedFor(entry);
      const snapshot = handle.snapshot();
      // Every state the pump still serves, not just `running`: a drain can
      // take ~30 s, and "watch the live run" is what the operator clicks the
      // moment they start one.
      const live = snapshot.runId === runId && isLiveFeedState(snapshot.state);
      const found = runDetail(dir, runId, { live, env });
      if (found === undefined) throw new HttpError(404, "no such run");
      // What a run that read a person's records wrote reaches only whom it is released to.
      const access = currentRequestAccess();
      const detail = detailShown(found, peopleMarksOf({ hangarRoot, now }, access, entry.id, dir));
      // maskDeep: `proseTail` is built from the RAW capture file, so the env
      // scrubber is only half the story — a credential with no env entry at
      // all is caught by shape or not at all.
      if (tail.length === 1) return jsonMasked(detail);
      if (tail[1] !== "events") throw new HttpError(404, "not found");
      // SSE. `replay` first (durable history), `done` always last — a
      // terminal frame is what lets a client tell "finished" from "the
      // connection dropped", and it is what makes this testable with no
      // live process.
      const stream = streamSignal(req);
      return runEventStream({
        harnessDir: dir,
        runId,
        replay: detail,
        live,
        // A stream is given the scrubber and masks each frame as `jsonMasked` does
        // an answer.
        scrub: harnessScrub(dir),
        ...(live
          ? {
              subscribe: handle.supervisor.subscribe,
              shown: liveExecutionShown({ hangarRoot, now }, access, entry.id, dir, runId),
            }
          : {}),
        ...(opts.sseHeartbeatMs !== undefined ? { heartbeatMs: opts.sseHeartbeatMs } : {}),
        ...(stream.signal !== undefined ? { signal: stream.signal } : {}),
        dispose: stream.dispose,
      });
    }
    if (head === "control" && tail.length === 1 && tail[0] === "status") {
      const { handle, observed } = observedFor(entry);
      return jsonMasked(controlEnvelope(await control.status(controlTarget(handle, observed))));
    }
    if (head === "schedulers" && tail.length === 0) {
      const { handle, observed } = observedFor(entry);
      return jsonMasked(await schedulersFor(handle, observed));
    }
    if (head === "deployments" && tail.length === 0) {
      return jsonMasked(deploymentsView(liveDirOr404(entry)));
    }

    if (head === "spec" && tail.length === 0) {
      const view = specView(liveDirOr404(entry), env);
      // A SCOPED ALLOWLIST, which is the pattern `mask.ts` prescribes for a
      // field that must keep a credential-shaped name. `envRefs[].key` is an
      // env variable NAME and `key` is an exact credential-key match, so the
      // generic masker redacts the one thing the env panel exists to show —
      // while no VALUE is in that field at all (`set` is a boolean, and the
      // whole point of `envRefs` is that values never leave the server). The
      // names ride around the masker; the spec TEXT still goes through it,
      // which is where an inline credential would actually be.
      const masked = homeAnswer({ ...view, envRefs: [] }, scrubOf()) as Record<string, unknown>;
      return json({ ...masked, envRefs: view.envRefs });
    }
    if (head === "preflight" && tail.length === 0) {
      const dir = liveDirOr404(entry);
      const merged = mergedSpawnEnv(env, dir);
      const report = await runPreflight({
        harnessDir: dir,
        env: merged.env,
        envFiles: merged.envFileRefs,
      });
      // maskDeep: a preflight lint may quote a literal it found in the spec
      // (e.g. the pasted-credential MCP lint) — mask before serializing.
      return jsonMasked({ report, envFiles: merged.envFiles });
    }
    if (head === "sessions" && tail.length === 0) {
      const dir = liveDirOr404(entry);
      // `pins` rides along so the list can badge protected transcripts and
      // the pin action face has a visible effect on re-read. Each row is what this
      // caller may read of its conversation.
      const listing = sessionsListed(
        { hangarRoot, now },
        currentRequestAccess(),
        entry.id,
        dir,
        listSessions(dir, now()),
        { content: requestAllows("h.read.content", entry.id) },
      );
      return jsonMasked({ ...listing, pins: readPins(dir) });
    }
    if (head === "sessions" && tail.length === 1) {
      const sess = tail[0] as string;
      if (!isSessionId(sess)) throw new HttpError(400, "invalid session id");
      const dir = liveDirOr404(entry);
      const reach = reachableSessionRoot(dir);
      if (!reach.reachable) throw new HttpError(409, reach.note);
      const rootInfo = reach.info;
      // The one people check, for its view, its raw lines and its summary alike.
      const access = currentRequestAccess();
      const why = peopleMarksOf({ hangarRoot, now }, access, entry.id, dir).sessionWithheld(sess);
      if (why !== undefined) throw withheldError(conversationRefusal(why));
      if (url.searchParams.get("raw") !== null) {
        // The raw lines are the run's record as written: its owner's to read.
        if (!requestAllows("h.files.raw", entry.id)) throw forbiddenOn("h.files.raw", entry.id);
        const raw = readTranscriptRaw(rootInfo.root, sess, scrubOf());
        if (raw === undefined) throw new HttpError(404, "no transcript recorded yet");
        return jsonMasked(raw);
      }
      const view = readTranscript(rootInfo.root, sess, scrubOf());
      if (view !== undefined) return jsonMasked(view);
      // Fall through to the durable index for evicted sessions. Resolved
      // from the HARNESS dir (an overridden session root's parent is not
      // ours), containment-checked, and masked like every other payload.
      const indexPath = resolveInside(dir, [".crewhaus", "sessions-index", `${sess}.json`]);
      if (indexPath === undefined) throw new HttpError(404, "no session recorded yet");
      const summary = readJsonCapped(indexPath);
      if (summary === undefined) throw new HttpError(404, "no session recorded yet");
      return jsonMasked({ id: sess, evicted: true, summary });
    }
    if (head === "evals" && tail.length === 0) {
      return jsonMasked(evalsAnswerOf(evalsView(liveDirOr404(entry))));
    }
    if (head === "evals" && tail.length >= 1 && tail.length <= 2) {
      const runId = tail[0] as string;
      if (!isRunId(runId)) throw new HttpError(400, "invalid run id");
      const dir = liveDirOr404(entry);
      if (tail.length === 1) {
        const view = evalRunView(dir, runId, {
          content: requestAllows("h.read.content", entry.id),
        });
        if (view === undefined) throw new HttpError(404, "no such eval run");
        // maskDeep: eval artifacts embed agent transcripts — mask token
        // shapes before serializing (defense in depth).
        return jsonMasked(view);
      }
      const sampleId = tail[1] as string;
      if (!SAFE_SEGMENT_RE.test(sampleId)) throw new HttpError(400, "invalid sample id");
      const view = evalSampleView(dir, runId, sampleId, {
        mayEditCriteria: requestAllows("h.quality.edit", entry.id),
      });
      if (view === undefined) throw new HttpError(404, "no such sample");
      return jsonMasked(view);
    }
    if (head === "memory" && tail.length >= 1 && tail.length <= 2) {
      const area = tail[0] as string;
      const dir = liveDirOr404(entry);
      if (tail.length === 2) {
        if (area !== "wiki") throw new HttpError(404, "not found");
        const article = wikiArticle(dir, tail[1] as string);
        if (article === undefined) throw new HttpError(404, "no such article");
        return jsonMasked(article);
      }
      if (!isMemoryArea(area)) throw new HttpError(404, "not found");
      switch (area) {
        case "facts":
          return jsonMasked(factsView(dir, now()));
        case "wiki":
          return jsonMasked(wikiView(dir));
        case "state":
          return jsonMasked(stateView(dir));
        case "dream":
          return jsonMasked(dreamView(dir));
        case "watchme":
          return jsonMasked(watchmeView(dir));
      }
    }
    if (head === "costs" && tail.length === 0) {
      return jsonMasked({ id: entry.id, costs: foldHarnessCosts(liveDirOr404(entry), now()) });
    }
    // ---- M4 -------------------------------------------------------------
    if (head === "health" && tail.length === 0 && method === "GET") {
      return jsonMasked({ id: entry.id, health: await healthFor(entry) });
    }
    if (head === "panes" && tail.length === 0 && method === "GET") {
      liveDirOr404(entry);
      const { inventory, served } = pluginsNow();
      // The plugins that would add a tab or an observer here once the owner allows it on
      // this harness. Only a caller who can read Settings › Plugins learns their names;
      // every caller gets the count, so the tab strip can say why it is empty.
      const waiting = waitingOn(inventory, served, { id: entry.id, dir: entry.dir });
      return jsonMasked({
        id: entry.id,
        // Both extension points serve only what the plugin's owner granted on
        // this harness: its granted panes, and `run.trace` for an observer.
        panes: panesForHarness(served, entry.id).map((row) => ({
          plugin: row.plugin,
          id: row.pane.id,
          title: row.pane.title,
          sandbox: row.sandbox,
        })),
        traceObservers: traceObservers(served, entry.id),
        waiting: requestAllows("home.read") ? waiting : [],
        waitingCount: waiting.length,
        deferred: inventory.deferred,
      });
    }
    throw new HttpError(404, "not found");
  };

  const api = async (req: Request, url: URL, segs: readonly string[]): Promise<Response> => {
    const method = req.method;
    const [head, ...rest] = segs;

    // M3 first, and literal-first inside it: a template whose segments are
    // all literals beats one with a param, so `GET …/evals/matrix` matches
    // the M3 route while `GET …/evals/run_…` falls through to the M2 branch
    // below untouched. A param that fails its shape guard does not match at
    // all, so a malformed id still meets the M1/M2 chain's own 400.
    if (head === "v1") return await v1Router.handle(req, url, segs);

    const m3 = matchM3(method, ["api", ...segs]);
    if (m3 !== undefined) return await runM3(req, url, m3);

    if (head === "version" && rest.length === 0 && method === "GET") {
      return json({ hangar: version, protocolV: PROTOCOL_V, api: [PROTOCOL_ID] });
    }

    // The command-line equivalent of each write without a core command kind.
    if (head === "twin-notes" && rest.length === 0 && method === "GET") {
      return json({ notes: twinNotesOf() });
    }

    // Mint a fresh single-use browser handoff. `crewhaus hangar open` reads
    // Home's own key from disk (it already has filesystem access to it) and
    // trades it, over `home.sock`, for a path safe to put on a command line.
    if (head === "boot-ticket" && rest.length === 0 && method === "POST") {
      if (tokenSetup === undefined) throw new HttpError(409, "auth is disabled; open / directly");
      // Home's own key only: a browser session, even the owner's, cannot mint sign-in
      // links for other browsers.
      const caller = callers.get(req);
      if (caller?.kind !== "principal" || caller.via !== "bootstrap") {
        return json(
          {
            error: "Only Home's own key, on this computer, can make a sign-in link.",
            code: "authorization_unavailable",
            reason: "owner_only",
          },
          403,
        );
      }
      return json({ bootPath: signIn.mintBootTicket() });
    }

    if (head === "harnesses" && rest.length === 0) {
      if (method === "GET") {
        return json(maskDeep(harnessRows(url.searchParams.get("hydrate") !== null), fleetScrub()));
      }
      if (method === "POST") {
        const body = await readBody(req);
        const dir = requireAbsoluteDir(body["dir"], "dir");
        if (!existsSync(dir) || !statSync(dir).isDirectory()) {
          throw new HttpError(400, "dir does not exist");
        }
        const warnings: string[] = [];
        const specPath = join(dir, "crewhaus.yaml");
        let header: { name?: string; target?: string } = {};
        if (!existsSync(specPath)) {
          warnings.push("no crewhaus.yaml in dir — registered anyway (spec unreadable)");
        } else {
          header = readHeaderSafe(dir);
          if (header.name === undefined && header.target === undefined) {
            warnings.push("crewhaus.yaml present but no name/target could be read");
          }
        }
        const entry = registry.upsert({
          dir,
          ...(header.name !== undefined ? { specName: header.name } : {}),
          ...(header.target !== undefined ? { target: header.target } : {}),
          origin: "manual",
          originDetail: "api",
        });
        return json(homeAnswer({ entry, warnings }, fleetScrub()), 201);
      }
      throw new HttpError(405, "method not allowed");
    }

    if (head === "registry" && rest[0] === "groups" && rest.length === 1) {
      if (method === "GET") return json({ groups: visibleGroups() });
      if (method === "POST") {
        const body = await readBody(req);
        const name = body["name"];
        if (typeof name !== "string" || name.length === 0) {
          throw new HttpError(400, 'missing "name"');
        }
        const color = typeof body["color"] === "string" ? body["color"] : undefined;
        return json(
          { group: registry.addGroup({ name, ...(color !== undefined ? { color } : {}) }) },
          201,
        );
      }
      if (method === "PUT") {
        const body = await readBody(req);
        const order = asStringArray(body["order"]);
        if (order !== undefined) return json({ groups: registry.reorderGroups(order) });
        const name = body["name"];
        if (typeof name !== "string" || name.length === 0) {
          throw new HttpError(400, 'missing "name" (or "order" array)');
        }
        const rename = typeof body["rename"] === "string" ? body["rename"] : undefined;
        const color = typeof body["color"] === "string" ? body["color"] : undefined;
        try {
          const group = registry.updateGroup(name, {
            ...(rename !== undefined ? { name: rename } : {}),
            ...(color !== undefined ? { color } : {}),
          });
          if (group === undefined) throw new HttpError(404, "no such group");
          return json({ group });
        } catch (err) {
          if (err instanceof HttpError || err instanceof RegistryUnreadableError) throw err;
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
      }
      if (method === "DELETE") {
        const body = await readBody(req);
        const name = body["name"];
        if (typeof name !== "string" || name.length === 0) {
          throw new HttpError(400, 'missing "name"');
        }
        return json({ removed: registry.removeGroup(name) });
      }
      throw new HttpError(405, "method not allowed");
    }

    // GET  /api/registry/groups/:name/proc/:verb  — the PLAN, in walk order
    // POST /api/registry/groups/:name/proc/:verb  — do it
    //
    // Plan-then-act on purpose: a fleet sweep is the one lifecycle action an
    // operator should be able to READ before authorizing, and the plan is
    // the same object the walk consumes, so what is shown is what runs.
    if (head === "registry" && rest[0] === "groups" && rest[2] === "proc" && rest.length === 4) {
      const groupName = rest[1] as string;
      const verb = rest[3] as string;
      if (!isGroupVerb(verb)) {
        throw new HttpError(
          400,
          `unknown group verb "${verb}" (expected: ${GROUP_VERBS.join(" | ")})`,
        );
      }
      if (visibleGroups().every((g) => g.name !== groupName)) {
        throw new HttpError(404, `no group "${groupName}"`);
      }
      const plan = narrowPlan(
        groupPlan(registry, groupName, verb, { live: (dir) => existsSync(dir) }),
        method === "POST",
      );
      if (method === "GET") return json(homeAnswer({ plan }, fleetScrub()));
      if (method !== "POST") throw new HttpError(405, "method not allowed");
      if (plan.members.length === 0) {
        throw new HttpError(409, `group "${groupName}" has no members`);
      }
      const body = await readBody(req);
      const acknowledge = asStringArray(body["acknowledge"]);
      const gateOptions = {
        ...(body["force"] === true ? { force: true } : {}),
        ...(acknowledge !== undefined ? { acknowledge } : {}),
      };
      const result = await runGroup(
        plan,
        async (member) => {
          const entry = registry.get(member.id);
          if (entry === undefined) return { ok: false, message: "no longer registered" };
          const handle = await processFor(entry);
          if (verb === "stop") {
            const stopped = await handle.supervisor.stop();
            handle.clearDraining();
            return stopped.stopped
              ? { ok: true, message: `stopped${stopped.forced ? " (SIGKILL)" : ""}` }
              : {
                  ok: false,
                  message:
                    "NOT stopped — a live daemon holds the runfile but was not adopted; nothing was signalled",
                  reason: "not-adopted",
                };
          }
          const started =
            verb === "restart"
              ? await handle.supervisor.restart(gateOptions)
              : await handle.supervisor.start(gateOptions);
          if (started.ok) {
            handle.clearDraining();
            return { ok: true, message: `${verb}ed ${started.runId}`, runId: started.runId };
          }
          return {
            ok: false,
            message: groupRefusalMessage(entry.dir, started),
            reason: started.reason,
            // A restart refused before it stopped anything: the member keeps running.
            ...(started.kept === true ? { running: true } : {}),
          };
        },
        { parallel: body["parallel"] === true },
      );
      // 207: some members succeeded and some did not, which is the normal
      // outcome of a sweep and must not read as a total failure. A member's refusal is
      // masked as its own harness's route masks it.
      return json(homeAnswer({ result }, fleetScrub()), result.failed === 0 ? 200 : 207);
    }

    if (head === "registry" && rest[0] === "scan-roots" && rest.length === 1) {
      if (method === "GET") {
        return json(gateScanRoots(() => registry.listScanRoots(), requestAllows(REGISTRY_MANAGE)));
      }
      if (method === "POST") {
        const body = await readBody(req);
        const dir = requireAbsoluteDir(body["dir"], "dir");
        const fields = {
          dir,
          ...(typeof body["depth"] === "number" ? { depth: body["depth"] } : {}),
          ...(typeof body["auto"] === "boolean" ? { auto: body["auto"] } : {}),
          ...(typeof body["rescanIntervalMin"] === "number"
            ? { rescanIntervalMin: body["rescanIntervalMin"] }
            : {}),
        };
        return json({ scanRoot: registry.addScanRoot(fields) }, 201);
      }
      if (method === "DELETE") {
        const body = await readBody(req);
        const dir = requireAbsoluteDir(body["dir"], "dir");
        return json({ removed: registry.removeScanRoot(dir) });
      }
      throw new HttpError(405, "method not allowed");
    }

    if (head === "registry" && rest[0] === "discover" && rest.length === 1) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      return json(discoverView());
    }

    if (head === "scan" && rest.length === 0) {
      if (method !== "POST") throw new HttpError(405, "method not allowed");
      return json(scanAll());
    }

    if (head === "costs" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      return json(homeAnswer(fleetCosts(), fleetScrub()));
    }

    // ---- M4: the fleet health board, onboarding, ⌘K, notifications ------
    // `/api/health` runs a preflight per harness, so it is the "needs
    // attention" board an operator opens — never the first paint. The
    // Library's own row keeps using the cached rollup.
    if (head === "health" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      const rows: unknown[] = [];
      for (const entry of visibleEntries()) {
        if (entry.missingSince !== null || !existsSync(entry.dir)) continue;
        rows.push({ id: entry.id, specName: entry.specName, health: await healthFor(entry) });
      }
      return json(maskDeep({ harnesses: rows }, fleetScrub()));
    }

    if (head === "onboarding" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      return json(
        gateOnboarding(
          {
            harnessCount: visibleEntries().length,
            completedAt: settings.get().onboarding.completedAt,
            scanRootCount: () => registry.listScanRoots().length,
            suggestions: () => suggestScanRoots(env, homedir(), cwd),
            demo: () => demoAvailability(env, demosDir),
          },
          requestAllows(REGISTRY_MANAGE),
        ),
      );
    }

    if (head === "onboarding" && rest[0] === "demo" && rest.length === 1) {
      if (method !== "POST") throw new HttpError(405, "method not allowed");
      const body = await readBody(req);
      const availability = demoAvailability(env, demosDir);
      if (!availability.available || availability.source === null) {
        // 409, not 500: nothing is broken — a checkout is missing, and the
        // answer names the repo, the variable and the CLI verb.
        return json(
          {
            ok: false,
            reason: "no-demos-checkout",
            message: availability.reason,
            remedy: availability.remedy,
          },
          409,
        );
      }
      const starter = requireString(body, "starter");
      const destDir = requireAbsoluteDir(body["dir"], "dir");
      const madeDir = !existsSync(destDir);
      let install: ReturnType<typeof installStarter>;
      try {
        install = installStarter({ demosDir: availability.source, starter, destDir });
      } catch (err) {
        if (err instanceof StarterInstallError) {
          return json(
            { ok: false, reason: "refused", message: err.message, remedy: err.remedy },
            409,
          );
        }
        throw err;
      }
      const header = readHeaderSafe(install.dir);
      // A folder can be registered while it is empty: that entry is not this install's. A new
      // one names the real folder, as a generated harness's does, so a cleanup finds it.
      const real = realpathSync(install.dir);
      const known = registry.get(install.dir) ?? registry.get(real);
      const entry = registry.upsert({
        dir: known?.dir ?? real,
        ...(header.name !== undefined ? { specName: header.name } : {}),
        ...(header.target !== undefined ? { target: header.target } : {}),
        origin: "manual",
        originDetail: "demo",
      });
      settings.update({ onboarding: { completedAt: new Date(now()).toISOString() } });
      let crs: string | undefined;
      try {
        const command = currentCommand();
        crs = recordStarter(hangarRoot, install, {
          id: entry.id,
          newEntry: known === undefined,
          madeDir,
          createdBy: command?.by ?? null,
          ...(command !== undefined ? { cmd: command.commandId } : {}),
          now: () => new Date(now()),
        });
      } catch (err) {
        onWarn(
          `hangar-server: the demo install was not recorded: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const made = { ok: true, entry, install, ...(crs !== undefined ? { crs } : {}) };
      return json(homeAnswer(made, fleetScrub()), 201);
    }

    if (head === "search" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      const harnesses = indexHarnesses();
      const answer = await searchHome(omni, {
        query: url.searchParams,
        harnesses,
        hangarRoot,
        now,
        access: currentRequestAccess(),
        // An owner chip names only a person a live grant on that harness covers.
        ownerOf: harnessOwnerLookup(
          harnesses,
          controlService.approvers,
          scopedNamer(signIn.snapshot(), now()),
        ),
        assistantAnswers: assistant.now().state === "on",
      });
      return json(maskDeep(answer, fleetScrub()));
    }

    if (head === "notifications" && rest.length === 0) {
      if (method === "GET") return json(maskDeep(notificationsView(), fleetScrub()));
      if (method === "PUT") {
        const body = await readBody(req);
        // The top-level fields are Home's, one block shared by everyone (the rules, quiet
        // hours, muted groups and the webhook): naming any of them, whatever its value, is
        // managing Home's settings. `mine` is the caller's own preferences, and writes only
        // their file.
        const homeFields = HOME_NOTIFICATION_FIELDS.filter((field) => Object.hasOwn(body, field));
        if (homeFields.length > 0 && !requestAllows("home.settings.manage")) {
          throw forbiddenOn("home.settings.manage");
        }
        const person = notifications.personOf(
          requestCaller(),
          requestAllows("home.settings.manage"),
        );
        const mine = body["mine"];
        // Everything is checked, and what can still be refused is written first, so that a
        // refused write changes nothing of Home's block.
        const block = Object.fromEntries(homeFields.map((field) => [field, body[field]]));
        const refusal = notificationsProblem(block);
        if (refusal !== undefined) throw new HttpError(400, refusal);
        if (mine !== undefined) {
          const refused = notifications.personRefusal(requestCaller());
          if (refused !== undefined) throw new HttpError(refused.status, refused.message);
          const problem = notifications.mineProblem(person, mine);
          if (problem !== undefined) throw new HttpError(400, problem);
        }
        if (mine !== undefined) {
          const written = notifications.writeMine(person, mine as Record<string, unknown>);
          if (!written.ok) throw new HttpError(written.status ?? 500, written.reason);
        }
        if (homeFields.length > 0) settings.update({ notifications: block });
        // A write to the rules: one notifications tick runs before the answer, so the
        // screen shows what the rules just saved deliver.
        await scheduler.runNow("notifications");
        return json(maskDeep(notificationsView(), fleetScrub()));
      }
      throw new HttpError(405, "method not allowed");
    }

    if (head === "notifications" && rest[0] === "clear" && rest.length === 1) {
      if (method !== "POST") throw new HttpError(405, "method not allowed");
      // Each person's list is their own: a caller clears theirs, and nobody else's.
      const refused = notifications.personRefusal(requestCaller());
      if (refused !== undefined) throw new HttpError(refused.status, refused.message);
      const cleared = notifications.clear(
        notifications.personOf(requestCaller(), requestAllows("home.settings.manage")),
      );
      if (!cleared.ok) throw new HttpError(cleared.status ?? 500, cleared.reason);
      return json({ ok: true, badge: 0 });
    }

    if (head === "read-only" && rest.length === 0) {
      if (method === "GET") {
        return json({
          enabled: readOnlyNow(),
          locked: readOnlyLocked,
          exempt: readOnlyExempt(),
          note: "read-only mode prevents accidents during a demo or screen-share; who may do what is decided per route, not by this toggle",
        });
      }
      if (method === "PUT") {
        const body = await readBody(req);
        const enabled = requireBoolean(body, "enabled");
        if (readOnlyLocked && !enabled) {
          return json(
            {
              ok: false,
              reason: "locked",
              message:
                "this manager was started with read-only LOCKED — the mode cannot be lifted over the wire",
              remedy: "restart the manager without --read-only",
            },
            409,
          );
        }
        // Both, so the change takes effect now AND is what the next boot
        // starts from — an explicit toggle is a preference, unlike a flag.
        sessionReadOnly = enabled;
        settings.update({ readOnly: enabled });
        return json({ ok: true, enabled: readOnlyNow(), locked: readOnlyLocked });
      }
      throw new HttpError(405, "method not allowed");
    }

    if (head === "plugins" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      return json(maskDeep(pluginsNow().inventory, fleetScrub()));
    }

    if (head === "plugins" && rest.length === 3 && rest[1] === "panes") {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      const name = rest[0] as string;
      const paneId = rest[2] as string;
      if (!SAFE_SEGMENT_RE.test(name) || !SAFE_SEGMENT_RE.test(paneId)) {
        throw new HttpError(400, "invalid plugin or pane id");
      }
      // Served only when a live grant covers this pane on a harness the caller can see;
      // anything else is the same 404, so the answer says nothing about what is installed.
      const one = pluginsNow().served.find((p) => p.plugin.name === name);
      const covered =
        one !== undefined && visibleEntries().some((entry) => servesHarness(one.served, entry.id));
      const doc = covered ? readPaneDocument(one.plugin, paneId, one.served) : undefined;
      if (doc === undefined) throw new HttpError(404, "no such pane");
      // NOT masked: the pane document is the plugin's own markup, and
      // maskDeep would rewrite its text. It is contained by the sandbox and
      // the CSP that travel with it, which is the containment that matters.
      // The frame loads it from a single-use address that serves it with that
      // CSP and sandbox as headers: a `srcdoc` frame would inherit the
      // console's own policy, which runs no inline script.
      const at = now();
      for (const [key, entry] of paneDocs) if (entry.expiry <= at) paneDocs.delete(key);
      while (paneDocs.size >= PANE_LINK_CAP) {
        const oldest = paneDocs.keys().next();
        if (oldest.done === true) break;
        paneDocs.delete(oldest.value);
      }
      const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
      paneDocs.set(nonce, { doc: doc.doc, csp: doc.csp, expiry: at + PANE_LINK_TTL_MS });
      return json({ ...doc, src: `/pane/${nonce}` });
    }

    // ---- M2 fleet inboxes ---------------------------------------------
    // Every fleet fold quotes free text out of harnesses this request never
    // names — a tool input a policy parked for approval, a quarantined
    // sample, an activity label — so all three carry the fleet scrubber as
    // well as the masker.
    if (head === "approvals" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      return json(
        maskDeep(
          approvalsInbox(liveHarnesses(), {
            includeSettled: url.searchParams.get("all") !== null,
            showsContent: contentVisibleToRequest,
            requestShown: requestShownOf({ hangarRoot, now }, currentRequestAccess()),
            labelOf: scopedNamer(signIn.snapshot(), now()),
          }),
          fleetScrub(),
        ),
      );
    }

    if (head === "review" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      return json(
        maskDeep(
          reviewInbox(liveHarnesses(), {
            includeResolved: url.searchParams.get("all") !== null,
            showsContent: contentVisibleToRequest,
            sessionShown: sessionsShownOf({ hangarRoot, now }, currentRequestAccess()),
          }),
          fleetScrub(),
        ),
      );
    }

    if (head === "activity" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      const since = parseSince(url.searchParams.get("since"), now(), DEFAULT_ACTIVITY_WINDOW_MS);
      const harnesses = liveHarnesses();
      const recovered = recoveryItems(readRecoveryReport(hangarRoot), harnesses, since);
      return json(maskDeep(activityDigest(harnesses, since, recovered), fleetScrub()));
    }

    if (head === "jobs" && rest.length === 0) {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      // `recent` folds terminal jobs from the persisted ledger. Without it a
      // job vanishes the instant it finishes and `interrupted` — the state
      // restore() assigns to work a dead manager abandoned — is never
      // visible to the operator it exists to inform.
      const limitRaw = url.searchParams.get("recent");
      const limit = limitRaw === null ? undefined : Number.parseInt(limitRaw, 10);
      // Only the jobs of harnesses this caller may read, and a creation session's jobs only
      // for who may see that session.
      const mine = (jobs: readonly JobRecord[]): JobRecord[] =>
        jobs.filter((job) =>
          isWorkspaceJob(job)
            ? sessionVisibleToRequest(hangarRoot, job.crs, signIn.snapshot())
            : job.harnessId === undefined || visibleToRequest(job.harnessId),
        );
      const pending = mine(processes.jobs.pending());
      const running = mine(processes.jobs.running());
      const recent = mine(
        processes.jobs.recent(limit !== undefined && Number.isFinite(limit) ? limit : undefined),
      );
      // Why a job failed is what its command said.
      return json(homeAnswer({ pending, running, recent }, fleetScrub()));
    }

    // 0.8.0 (design §12 item 5) — the proof bundles a run's provability gate
    // persisted, keyed by the session id a gateway run answers with (or, for
    // a research run, its run id: the report bundle beside report.md). Fleet-
    // wide (a session id names its harness only implicitly); `?harness=`
    // narrows it to one registry row. Each harness's bundles are masked with
    // that harness's OWN scrubber — claim text is model prose and an excerpt
    // is a fetched body's words — and the whole payload once more on the way
    // out. 404 when the run persisted none.
    if (head === "runs" && rest.length === 2 && rest[1] === "proof") {
      if (method !== "GET") throw new HttpError(405, "method not allowed");
      const runId = rest[0] as string;
      if (!isProofRunId(runId)) {
        throw new HttpError(
          400,
          "invalid run id — expected the run's session id (sess_<16 hex>) or a research run's id (run_<16 hex>)",
        );
      }
      const scope = url.searchParams.get("harness");
      // The one people check, asked of a harness before any bundle of its is opened.
      const access = currentRequestAccess();
      const kept: PeopleWhy[] = [];
      const withheld = ({ id, dir }: { readonly id: string; readonly dir: string }): boolean => {
        const why = peopleMarksOf({ hangarRoot, now }, access, id, dir).proof(runId);
        if (why !== undefined) kept.push(why);
        return why !== undefined;
      };
      const refuseKept = (): void => {
        if (kept[0] !== undefined) throw withheldError(proofRefusal(runId, kept[0]));
      };
      const entries =
        scope === null
          ? visibleEntries().filter(
              (e) => e.missingSince === null && existsSync(e.dir) && contentVisibleToRequest(e.id),
            )
          : (() => {
              const entry = entryOr404(scope);
              withheld({ id: entry.id, dir: liveDirOr404(entry) });
              refuseKept();
              return [entry];
            })();
      // A managed harness's turns run under a tenant, and its gate files
      // bundles under that tenant's root, not `.crewhaus/proofs`.
      const harnesses = entries.map((e) => {
        const tenants = proofTenants(e.dir, e.target);
        return {
          id: e.id,
          dir: e.dir,
          specName: e.specName,
          ...(tenants !== undefined ? { tenants } : {}),
        };
      });
      const view = proofView(harnesses, runId, scope === null ? withheld : undefined);
      if (view.bundles.length === 0 && view.skipped.length === 0) {
        refuseKept();
        const roots = [...new Set((view.tenantRootsNotRead ?? []).map((o) => o.root))];
        const [onlyRoot] = roots;
        const rootFlag =
          onlyRoot !== undefined && roots.length === 1 ? shellQuote(onlyRoot) : "<root>";
        throw new HttpError(
          404,
          roots.length === 0
            ? `no proof bundle persisted for ${runId}`
            : `no proof bundle persisted for ${runId} under a harness directory — a managed harness files its bundles under its tenants root (${roots.join(
                ", ",
              )}), outside the harness directory, which Hangar does not read: run \`crewhaus provability show --session ${shellQuote(runId)} --tenants-root ${rootFlag}\` from the harness directory`,
        );
      }
      // One scrubber per harness (each reads that harness's `.env` chain),
      // not one per bundle row.
      const scrubs = new Map<string, TextScrubber>();
      const scrubFor = (id: string): TextScrubber => {
        let scrub = scrubs.get(id);
        if (scrub === undefined) {
          const dir = harnesses.find((h) => h.id === id)?.dir;
          scrub = dir !== undefined ? harnessScrub(dir) : (text: string): string => text;
          scrubs.set(id, scrub);
        }
        return scrub;
      };
      const masked = {
        ...view,
        ...(kept.length > 0 ? { hidden: ["people"] } : {}),
        bundles: view.bundles.map((row) => homeAnswer(row, scrubFor(row.harnessId))),
      };
      return json(maskDeep(masked, fleetScrub()));
    }

    if (head === "h" && rest.length >= 1) {
      const entry = entryOr404(rest[0] as string);
      if (rest.length === 1) {
        if (method === "GET") {
          return json(
            homeAnswer(
              await detailView(entry),
              entry.missingSince === null && existsSync(entry.dir)
                ? harnessScrub(entry.dir)
                : undefined,
            ),
          );
        }
        if (method === "DELETE") {
          try {
            return json({ removed: registry.remove(entry.id) });
          } catch (err) {
            if (err instanceof HarnessHeldError) {
              // Another Home's folder is said only to someone who manages this one.
              const manages = requestAllows("home.registry.manage");
              throw new HttpError(409, manages ? err.message : err.forAnyone);
            }
            throw err;
          }
        }
        throw new HttpError(405, "method not allowed");
      }
      try {
        return await handleHarnessSub(req, url, entry, rest.slice(1));
      } catch (err) {
        // A refusal about one harness is masked with what that harness hides.
        if (!(err instanceof HttpError)) throw err;
        const isThere = entry.missingSince === null && existsSync(entry.dir);
        return refusalAnswer(err, isThere ? harnessScrub(entry.dir) : fleetScrub());
      }
    }

    throw new HttpError(404, "not found");
  };

  // ---- static shell -------------------------------------------------------

  const builtinIndex = (): Response => {
    const routes = [
      "GET  /healthz",
      "GET  /boot/:nonce   (a single-use sign-in link)",
      ...SIGN_IN_ROUTES.map((r) => `${r.method.padEnd(4)} ${r.path}`),
      "POST /api/boot-ticket   (Home's own key only)",
      "GET  /api/version",
      "GET  /api/harnesses[?hydrate=1]   POST /api/harnesses {dir}",
      "GET|POST|PUT|DELETE /api/registry/groups",
      "GET|POST /api/registry/groups/:name/proc/{start,stop,restart}",
      "GET|POST|DELETE /api/registry/scan-roots",
      "GET  /api/registry/discover",
      "POST /api/scan",
      "PUT  /api/h/:id/visibility",
      "GET  /api/advisor    GET|POST /api/h/:id/advisor/…",
      "GET  /api/costs",
      "GET|DELETE /api/h/:id    POST /api/h/:id/relocate",
      "PUT  /api/h/:id/{groups,tags,pin,notes}",
      "GET  /api/h/:id/{spec,preflight,costs}",
      "GET  /api/h/:id/sessions[/:sess[?raw=1]]   POST /api/h/:id/sessions/:sess/pin",
      "GET  /api/h/:id/evals[/:runId[/:sampleId]] POST /api/h/:id/evals/baseline",
      "GET  /api/h/:id/memory/{facts,wiki[/:slug],state,dream,watchme}",
      "GET  /api/h/:id/proc   POST /api/h/:id/proc/{start,stop,restart,drain}",
      "GET  /api/h/:id/runs[/:runId[/events (SSE)]]",
      "GET  /api/h/:id/control/status   POST /api/h/:id/control/{wake,drain}",
      "GET  /api/h/:id/{schedulers,deployments}",
      "GET  /api/approvals   POST /api/h/:id/approvals/:apprId/{grant,deny}",
      "GET  /api/review      POST /api/h/:id/review/:itemId",
      "GET  /api/activity[?since=]",
      "GET  /api/jobs        POST /api/h/:id/jobs {kind}",
      "GET  /api/runs/:sessionId/proof[?harness=:id]   (0.8.0 provability bundles)",
      "--- M4 ---",
      "GET  /api/health      GET  /api/h/:id/health",
      "GET  /api/onboarding  POST /api/onboarding/demo {starter,dir}",
      "GET  /api/search?q=",
      "GET|PUT /api/notifications   POST /api/notifications/clear",
      "GET|PUT /api/read-only",
      "GET  /api/plugins     GET /api/plugins/:name/panes/:paneId   GET /api/h/:id/panes",
      "--- M3 ---",
      "PUT  /api/h/:id/spec  POST /api/h/:id/spec/{patch,diff,pin,rollback,propose}",
      "GET  /api/h/:id/spec/{schema,trust,versions[/:version[/diff]]}",
      "GET|POST /api/builders/…   GET|POST|DELETE /api/h/:id/builders/{graders,dataset,mcp}",
      "GET|POST /api/h/:id/memory/{facts/:spec,recall,continuity,learning,knowledge,reflect}",
      "PUT|GET|POST /api/h/:id/memory/wiki/:slug/…   GET|POST /api/h/:id/memory/watchme/…",
      "GET|POST /api/h/:id/evals/{run,matrix,suites,trends,judge,graders,redteam,coverage,…}",
      "GET|POST /api/h/:id/data/…   GET|POST /api/h/:id/feedback/…   GET /api/feedback",
      "GET|POST|DELETE /api/h/:id/env[/:key]   GET|POST /api/credentials[/set]",
      "GET|POST /api/h/:id/{doctor,secrets,mcp/lint,channels/…,gateway,audit,slo}",
      "GET|POST /api/h/:id/security/{egress,pii,justification,corpus,sandbox,onchain,…}",
      "GET|PUT|POST|DELETE /api/h/:id/thredz/…   GET /api/thredz",
      "GET  /api/h/:id/inspect[/:store[/:name]]   PUT /api/h/:id/inspect/settings",
      "GET|POST /api/h/:id/{mcp-servers,dev}/…",
      "--- crewhaus.hangar.v1: the run inspector ---",
      "GET  /api/v1/runs/:run/{inspect,timeline,request,export,raw}",
      "GET  /api/v1/runs/:run/why/:action   GET /api/v1/runs/:run/context/:call",
      "GET  /api/v1/harnesses/:h/sessions/:sess/inspect   GET /api/v1/work/:ref/inspect",
    ];
    const items = routes.map((r) => `<li><code>${r}</code></li>`).join("\n");
    const html = `<!doctype html><meta charset="utf-8"><title>Hangar</title><h1>Hangar manager API</h1><p>No UI assets embedded in this build. Every <code>/api</code> route requires <code>Authorization: Bearer &lt;session&gt;</code>.</p><ul>${items}</ul>`;
    return new Response(html, {
      headers: { ...SHELL_HEADERS, "content-type": "text/html; charset=utf-8" },
    });
  };

  const serveStatic = (req: Request, pathname: string): Response => {
    if (req.method !== "GET") return errResponse(405, "method not allowed");
    const assets = opts.assets;
    if (assets !== undefined) {
      const asset = assets[pathname] ?? (pathname === "/" ? assets["/index.html"] : undefined);
      if (asset !== undefined) return assetResponse(req, pathname, asset);
    }
    if (pathname === "/") return builtinIndex();
    return errResponse(404, "not found");
  };

  // The versioned API: its operations are its routes, behind the same choke point.
  const deviceRequests = openDeviceRequests(hangarRoot, { now });
  /** The OS user Home runs as, for a command line it shows; never a host name. */
  const hostUserName = (): string | undefined => {
    try {
      return userInfo().username;
    } catch {
      return env["USER"] ?? undefined;
    }
  };
  // The stream cursor key, made once here; a stream only reads what this resolved to.
  const streamCursorKey = ensureStreamCursorKey(hangarRoot);
  const v1Router = createV1Router({
    hangarRoot,
    notifications,
    residentState: () => serviceView().state,
    hostUser: hostUserName(),
    pluginsDir,
    registry,
    control: controlService,
    home: homeAccess,
    devices: deviceRequests,
    now,
    onWarn,
    version,
    ...(ownerSettings.baseUrl !== undefined ? { baseUrl: ownerSettings.baseUrl } : {}),
    github: {
      ...githubServing,
      issuePage: (page) => githubDocs.issue(page),
      flowResult: (ref, principal) => githubResults.read(ref, principal),
    },
    harnessScrub,
    fleetScrub,
    daemonState: async (entry) => daemonStateOf((await processFor(entry)).snapshot().state),
    daemonStatus: async (entry) => {
      const status = await control.status(controlTarget(await processFor(entry)));
      return status.ok
        ? { ok: true, body: status.body as unknown as Record<string, unknown> }
        : { ok: false, reason: status.reason };
    },
    // The read forms: what the runfile says is observed, and nothing is attached or cleared.
    observedDaemonState: async (entry) => {
      const { handle, observed } = observedFor(entry);
      const snapshot = handle.snapshot();
      return observed.state === "live" && snapshot.pid === undefined
        ? "running"
        : daemonStateOf(snapshot.state);
    },
    observedDaemonStatus: async (entry) => {
      const { handle, observed } = observedFor(entry);
      const status = await control.status(controlTarget(handle, observed));
      return status.ok
        ? { ok: true, body: status.body as unknown as Record<string, unknown> }
        : { ok: false, reason: status.reason };
    },
    // Runs the control API starts: one job each, on a supervisor of its own.
    ...(processes.startApiRun !== undefined
      ? { startRunJob: processes.startApiRun.bind(processes) }
      : {}),
    ...(processes.stopApiRun !== undefined
      ? { stopRunJob: processes.stopApiRun.bind(processes) }
      : {}),
    // A harness archive: one job in the harness folder, writing where Home chose.
    submitExportJob: (entry, argv, command) =>
      processes.jobs.submit({
        harnessDir: entry.dir,
        harnessId: entry.id,
        kind: EXPORT_JOB_KIND,
        argv,
        commandId: command.commandId,
        by: command.by,
      }),
    // What a creation session's step starts: its own closed command, in its own folder.
    submitCreationJob: (job, command) =>
      processes.jobs.submitWorkspace({
        kind: job.kind,
        crs: job.crs,
        commandId: command.commandId,
        by: command.by,
        needs: [...job.needs],
      }),
    cancelWorkspaceJobs: async (crs) => {
      await processes.jobs.cancelWorkspace(crs);
      await controlService.jobs.idle();
    },
    creationPlaces: {
      scanRootCount: () => registry.listScanRoots().length,
      demo: () => demoAvailability(env, demosDir),
      harnessParent: opts.harnessParent ?? join(homedir(), "harnesses"),
      ...(opts.signedTemplates !== undefined ? { templates: opts.signedTemplates } : {}),
    },
    // What an inbox item's choice starts: a closed command in the harness folder.
    submitItemJob: (entry, job, command) =>
      processes.jobs.submit({
        harnessDir: entry.dir,
        harnessId: entry.id,
        kind: job.kind,
        argv: job.argv,
        commandId: command.commandId,
        by: command.by,
        ...(job.needs.length > 0 ? { needs: [...job.needs] } : {}),
        ...(job.decider !== undefined ? { decider: job.decider } : {}),
      }),
    jobEnded: async (jobId) => {
      await processes.jobs.ended(jobId);
      await controlService.jobs.idle();
      return processes.jobs.recent(Number.MAX_SAFE_INTEGER).find((job) => job.jobId === jobId);
    },
    cancelJob: (jobId) => void processes.jobs.cancel(jobId),
    harnessAtWork: (dir) =>
      [...processes.jobs.pending(), ...processes.jobs.running()].some(
        (job) => job.harnessDir === dir,
      ),
    sandboxFor: (dir) => sandboxAvailableFromEnv(mergedSpawnEnv(env, dir).env),
    ...(processes.apiRunCapacity !== undefined
      ? { apiRunCapacity: processes.apiRunCapacity.bind(processes) }
      : {}),
    controlClient: control,
    controlTarget: async (entry) => controlTarget(await processFor(entry)),
    processProbe: processes.ops,
    observedControlTarget: async (entry) => {
      const { handle, observed } = observedFor(entry);
      return controlTarget(handle, observed);
    },
    stopDaemon: async (entry) => {
      const handle = await processFor(entry);
      const stopped = await handle.supervisor.stop();
      return stopped.stopped
        ? { ok: true, detail: `stopped${stopped.forced ? " (forced)" : ""}` }
        : { ok: false, detail: "a live daemon holds the runfile but was not adopted" };
    },
    streamSignal,
    requestStands,
    readOnlyNow,
    // The Work view's one read of a harness's Thredz tasks, under the harness's own session.
    thredzTasks: async (entry) => readThredzTasks(thredzContextOf(entry)),
    thredz,
    knowledgeThredz: thredzNames.of,
    accessNow: (caller) => requestAccessFor(caller, accessView(signIn.snapshot())),
    viewNow: () => accessView(signIn.snapshot()),
    assistant,
    endRefusedRuns: async () => {
      await scheduler.runNow(QUEUE_EXPIRY_SWEEP.name);
    },
    streamCursorKey: () => streamCursorKey,
    ...(opts.streamTimings !== undefined ? { streamTimings: opts.streamTimings } : {}),
  });

  const withReceipt = createReceipts({
    control: controlService,
    harness: (id) => registry.get(id),
    scrubFor: (dir) => (dir === undefined ? fleetScrub() : harnessScrub(dir)),
    indexEffect: knowledgeIndexed,
    // The receipt's actor is the signed-in principal; Home's own key and a Home with
    // sign-in turned off leave it to the head's own user, which is the owner.
    actorOf: () => {
      const caller = currentRequestAccess()?.caller;
      return caller !== undefined && caller.actor !== null ? caller.principal : undefined;
    },
    // The credential the signed-in principal used, when it used one: a command dispatched
    // from its receipt runs only while exactly that credential holds the permission.
    credentialOf: () => {
      const actor = currentRequestAccess()?.caller?.actor;
      return actor !== undefined && actor !== null && "credential" in actor
        ? actor.credential
        : undefined;
    },
    // The sign-in session a browser came through: what it queued runs only while that
    // session was not ended with its device or its member.
    sessionOf: () => currentRequestAccess()?.caller?.sessionRef,
    onWarn,
  });

  /** The origins Home answers on: a scoped token is refused from any other page. */
  const ownOrigin = (origin: string): boolean => {
    const port = server.port ?? 0;
    const own = new Set([
      `http://${hostname}:${port}`,
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      ...(ownerSettings.baseUrl !== undefined ? [new URL(ownerSettings.baseUrl).origin] : []),
    ]);
    return own.has(origin);
  };

  /** The harness that holds a run's proof bundles, resolved before authorizing for it. */
  const proofOwner = (runId: string | undefined, url: URL): string | null => {
    if (runId === undefined || !isProofRunId(runId)) return null;
    const scope = url.searchParams.get("harness");
    if (scope !== null) {
      return HARNESS_ID_RE.test(scope) && registry.get(scope) !== undefined ? scope : null;
    }
    const harnesses = registry
      .list()
      .filter((e) => e.missingSince === null && existsSync(e.dir))
      .map((e) => {
        const tenants = proofTenants(e.dir, e.target);
        return {
          id: e.id,
          dir: e.dir,
          specName: e.specName,
          ...(tenants !== undefined ? { tenants } : {}),
        };
      });
    return proofView(harnesses, runId).bundles[0]?.harnessId ?? null;
  };

  /** The one predicate at a filtered fold's exit: items about people are withheld. */
  const peopleExit = async (response: Response, access: RequestAccess): Promise<Response> => {
    if (response.status !== 200) return response;
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
      return response;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.clone().text());
    } catch {
      return response;
    }
    const exited = withholdPeople(parsed, access.peopleAllowed);
    if (exited === parsed) return response;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(`${JSON.stringify(exited)}\n`, { status: response.status, headers });
  };

  const hosts = allowedHosts({
    bound: [hostname],
    ...(trustedProxy !== undefined ? { trustedProxyHosts: trustedProxy.hosts } : {}),
    allowedHosts: ownerSettings.allowedHosts,
    ...(ownerSettings.baseUrl !== undefined
      ? { baseUrlHost: new URL(ownerSettings.baseUrl).hostname }
      : {}),
    ...(opts.allowHosts !== undefined ? { allowHosts: opts.allowHosts } : {}),
  });

  const handle = async (incoming: Request, peer: Peer): Promise<Response> => {
    let req = incoming;
    const url = new URL(req.url);
    const pathname = url.pathname;
    if (pathname === "/healthz") return json({ ok: true });
    // Receivers answer on the ingress listener only, never here.
    if (pathname === "/hooks" || pathname.startsWith("/hooks/"))
      return errResponse(404, "not found");

    // Before everything else, a boot link and a static file included: a name this Home
    // does not answer to is a page that rebound its own name to this address.
    if (!hostAllowed(req.headers.get("host"), hosts)) return misdirected();

    // Unauthenticated by necessity — the caller is a fresh browser that has
    // nothing yet. Security rests on the nonce being unguessable and
    // single-use, not on the request being authorized. It answers a one-time
    // code, which the browser trades with its own new key for a session.
    if (pathname.startsWith("/boot/")) {
      if (req.method !== "GET") return errResponse(405, "method not allowed");
      if (tokenSetup === undefined) return errResponse(404, "not found");
      const code = signIn.mintExchangeCode(pathname.slice("/boot/".length));
      if (code === undefined) return errResponse(404, "boot ticket already used or expired");
      return new Response(null, {
        status: 302,
        headers: {
          location: `/#x=${code}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }

    // A plugin pane's document, once, with the plugin's own policy and sandbox.
    if (pathname.startsWith("/pane/")) {
      if (req.method !== "GET") return errResponse(405, "method not allowed");
      const nonce = pathname.slice("/pane/".length);
      const entry = paneDocs.get(nonce);
      paneDocs.delete(nonce);
      if (entry === undefined || entry.expiry <= now()) return errResponse(404, "not found");
      return new Response(entry.doc, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": `${entry.csp}; sandbox allow-scripts`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      });
    }

    // GitHub's pages: the single-use ones that take a browser there, and the ones it comes
    // back to. Answered before sign-in by necessity; each acts only on a single-use flow
    // Home started, in the browser that started it.
    if (pathname.startsWith("/oauth/github/")) {
      const answered =
        githubDocs.open(req) ??
        (await githubCallback(req, githubServing, {
          // The page carries no session of Home's: a tab keeps its own. So the browser is told
          // by a proxy's identity, or by the session the flow was started in.
          signedIn: async (flow) => {
            if (noAuth) return true;
            const { answer } = await checkAccess(homeAccess, req, peer);
            if (answer.kind === "principal" && answer.principal === flow.principal) return true;
            return flow.session !== undefined && signIn.stands(flow.session, flow.principal);
          },
          keep: githubResults.keep,
        }));
      if (answered !== undefined) return answered;
    }

    // An invite link (`/invite#c=…`) opens the console, which reads the code itself.
    if (pathname === "/invite") return serveStatic(req, "/");

    if (isSignInPath(pathname)) {
      if (noAuth) return errResponse(404, "not found");
      return await serveSignIn(homeAccess, req, peer, pathname, {
        devices: deviceRequests,
        ...(ownerSettings.baseUrl !== undefined ? { baseUrl: ownerSettings.baseUrl } : {}),
        onInviteAccepted: async ({ principal }) => {
          // Joining is on record, as the member who joined.
          const answer = await controlService.commands.submit(
            { kind: "auth.acceptInvite", actor: principal, ledger: "workspace", via: "home" },
            async () => ({ settle: { state: "succeeded" }, value: undefined }),
          );
          if (!answer.ok)
            onWarn(`hangar-server: a join was not recorded: ${answer.refusal.message}`);
          return answer.ok ? answer.receipt : undefined;
        },
      });
    }

    // Discovery is answered before the gate for a caller with no credential at all, so a
    // client learns how to sign in; a credential that is refused hears that refusal.
    if (pathname === "/api/v1" && req.method === "GET" && !noAuth) {
      const checked = await checkAccess(homeAccess, req, peer);
      if (checked.answer.kind === "anonymous") return v1Router.discoverAnonymous();
      const refused = refusalOf(checked.answer);
      if (refused !== undefined) return refusalResponse(pathname, refused);
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      let answer: Authenticated | undefined;
      if (!noAuth) {
        const checked = await checkAccess(homeAccess, req, peer);
        const refused = refusalOf(checked.answer);
        if (refused !== undefined) return refusalResponse(pathname, refused);
        req = checked.request;
        answer = checked.answer;
        callers.set(req, checked.answer);
      }
      let segs: string[];
      try {
        segs = pathname
          .split("/")
          .filter((s) => s !== "")
          .map((s) => decodeURIComponent(s));
      } catch {
        return errResponse(400, "malformed path encoding");
      }
      // Undeclared means unreachable: a method and path no row names answers 404 for
      // everyone, the owner and Home's own key included, and no handler runs.
      const matched = matchRequest(req.method, segs);
      if (matched === undefined) return errResponse(404, "not found");
      const read = signIn.snapshot();
      // A request that sees the access records move re-checks the open streams too.
      recheckStreams(read);
      const caller = callerOf(answer, read, operator);
      if (caller === undefined) return errResponse(401, "missing or invalid bearer token");
      const view = accessView(read);
      // An operation this Home does not serve yet says so to anyone signed in, before any
      // permission is asked: there is nothing it would do.
      const notServedYet =
        matched.row.v1 === true &&
        caller.scoped === undefined &&
        Object.hasOwn(V1_NOT_SERVED, matched.row.key);
      // What the row is decided on, worked out once: the open and every re-check use it.
      const target = {
        ...(matched.row.key === "runProof"
          ? { runProofHarness: proofOwner(matched.params["sessionId"], url) }
          : {}),
        ...(matched.row.v1 === true ? v1Router.targetOf(matched, url, caller) : {}),
      };
      const decided = notServedYet
        ? ({ allow: true } as const)
        : authorizeRequest({
            row: matched.row,
            params: matched.params,
            caller,
            view,
            ...target,
            origin: req.headers.get("origin"),
            ownOrigin,
          });
      if (!decided.allow) return refusalResponse(pathname, decided.refusal);
      // HM-187 — read-only mode, after authorization (a caller who may not do something
      // hears that first) and ahead of every handler. It decides by the matched row: a
      // row that writes a receipt changes something, and is refused.
      if (readOnlyNow() && isReadOnlyRefused(matched.row)) {
        return json(readOnlyRefusal(req.method, pathname, readOnlyLocked), 403);
      }
      authorized.set(req, { ...matched, caller, ...target });
      const access = requestAccessFor(caller, view);
      return await withRequestAccess(access, async () => {
        try {
          const answered = await withReceipt(req, segs, () => handled(req, url, segs.slice(1)));
          const response = withSuccessor(answered, matched.row, matched.params);
          return matched.row.qualifiers.includes("filtered")
            ? await peopleExit(response, access)
            : response;
        } catch (err) {
          if (err instanceof HttpError) {
            return refusalAnswer(err, fleetScrub());
          }
          onWarn(
            `hangar-server: unhandled route error: ${err instanceof Error ? err.message : String(err)}`,
          );
          return errResponse(500, "internal error");
        }
      });
    }

    return serveStatic(req, pathname);
  };

  /** A route's answer. A change that would replace an unreadable list of harnesses is a 409. */
  async function handled(req: Request, url: URL, segs: string[]): Promise<Response> {
    try {
      return await api(req, url, segs);
    } catch (err) {
      if (!(err instanceof RegistryUnreadableError)) throw err;
      // Its message names the file, which only this computer's console is told.
      onWarn(`hangar-server: ${err.message}`);
      throw new HttpError(
        409,
        "Home's list of harnesses cannot be read, so it was left as it is. Someone who manages this Home can repair it.",
      );
    }
  }

  // ---- Home's tick: the composed sweeps, while Home runs --------------------
  /** What Home lends a run it starts on its own (a retry): the same parts a request's run gets. */
  const recoveryRunHome = async (entry: HangarHarnessEntry): Promise<RunHome> => {
    const target = controlTarget(await processFor(entry));
    return {
      ...(processes.startApiRun !== undefined
        ? {
            startRunJob: (_dir: string, apiRun: ApiRunInput, mayStart: () => boolean) =>
              (processes.startApiRun as NonNullable<typeof processes.startApiRun>)(
                entry,
                apiRun,
                mayStart,
              ),
          }
        : {}),
      ...(processes.stopApiRun !== undefined
        ? {
            stopRunJob: (_dir: string, runId: string) =>
              (processes.stopApiRun as NonNullable<typeof processes.stopApiRun>)(entry, runId),
          }
        : {}),
      ...(processes.apiRunCapacity !== undefined
        ? {
            apiRunCapacity: () =>
              (processes.apiRunCapacity as NonNullable<typeof processes.apiRunCapacity>)(entry),
          }
        : {}),
      controlClient: control,
      controlTarget: () => target,
      now,
    };
  };
  const homePorts: HomePorts = {
    hangarRoot,
    liveHarnesses: () => liveHarnesses().map((h) => ({ id: h.id, dir: h.dir })),
    registeredHarnesses: () =>
      registry.list().flatMap((entry) => (entry.archived === undefined ? [entry.id] : [])),
    knowledgeThredz: thredzNames.of,
    refreshThredzNames: thredzNames.refresh,
    accessHarnesses: () =>
      registry.list().map((entry) => ({ id: entry.id, dir: entry.dir, groups: entry.groups })),
    adoptIfRunfile: async (dir) => {
      // Only a harness with a runfile can have anything to attach.
      if (!runfileExists(dir)) return;
      const entry = registry.list().find((row) => row.dir === dir);
      if (entry === undefined) return;
      await processes.get(entry).supervisor.adoptIfRunfile();
    },
    control: {
      recover: (scope) => controlService.commands.recover(scope),
      reconcile: (scope) => controlService.commands.reconcile(scope),
      submit: (request, effect) => controlService.commands.submit(request, effect),
    },
    revocations: { catchUp: () => controlService.revocations.catchUp() },
    mayStart: (harness, asker) => controlService.revocations.mayStart(harness.id, asker),
    ruledOut: (harness, cmds) => controlService.assistantRules.ruledOut(harness, cmds),
    notifications: { ports: notifications.ports, state: notifications.state },
    delegations: controlService.delegations,
    submitMerge: (request, effect) => controlService.commands.submit(request, effect),
    pauseForDeadline: async (harness) => {
      const answer = await controlService.commands.submit(
        {
          kind: "controls.pause",
          target: `home/harness/${harness.id}`,
          ledger: { harness: harness.dir },
          via: "home",
          actor: "sys:scheduler",
          body: { reason: "decision-deadline" },
        },
        async (receipt) => {
          const answer = await applyOperatorControl(
            { receipt, harnessDir: harness.dir, now },
            { kind: "controls.pause", reason: "decision-deadline" },
          );
          return { settle: answer.settle, value: answer.line };
        },
      );
      // Done only when the operator record says so, whoever paused it.
      const read = refreshOperatorRecord(harness.dir);
      return answer.ok && read.state === "present" && read.record.intake?.paused === true;
    },
    hostFacts: opts.hostFacts ?? (() => readHostFacts({ user: hostUserName() })),
    retryOnce: async (harness, run) => {
      const entry = registry.get(harness.id);
      if (entry === undefined) return "skipped";
      // Only for a member, or for this computer's own user while no member is linked to them.
      const who = await retryActorOf(run, {
        hangarRoot,
        harnessDir: harness.dir,
        identity: currentLocalIdentity(),
      });
      // Who that is, or whether a member is linked to them, can't be told: a later pass asks.
      if (who === "unknown") return "skipped";
      if (who === "other") {
        claimRetry(harness.dir, run.runId, { skipped: "actor" });
        return "refused";
      }
      // As the person who queued it: they must still hold h.run.submit here.
      if (who === "person") {
        const allowed = authorizeActor(
          run.by,
          "h.run.submit",
          `home/harness/${harness.id}`,
          run.credential,
          run.session,
        );
        if (allowed === undefined) return "skipped";
        if (allowed === false) {
          claimRetry(harness.dir, run.runId, { skipped: "permission", by: run.by });
          return "refused";
        }
      }
      const plan = await planRetry({
        harnessDir: harness.dir,
        harness: harness.id,
        target: entry.target,
        runId: run.runId,
        newRunId: mintRunId(),
        envVars: readHarnessEnvFiles(harness.dir).vars,
        now: now(),
        home: await recoveryRunHome(entry),
        automatic: true,
      });
      if (!plan.ok) {
        // Nothing a later pass would change: the run's one retry is spent, as skipped.
        if (plan.refusal.code === "conflict" || plan.refusal.code === "not_found") {
          claimRetry(harness.dir, run.runId, { skipped: plan.refusal.reason, by: run.by });
        }
        return "skipped";
      }
      const answer = await controlService.commands.submit(
        {
          kind: "runs.retry",
          target: runRefOf(harness.id, run.runId),
          ledger: { harness: harness.dir },
          via: "home",
          // With no actor the command is this computer's own user's, the one just compared.
          ...(who === "person" ? { actor: run.by } : {}),
          ...(run.credential !== undefined ? { credentialRef: run.credential } : {}),
          ...(run.session !== undefined ? { sessionRef: run.session } : {}),
        },
        plan.effect,
      );
      return answer.ok && answer.receipt.state === "succeeded" ? "started" : "skipped";
    },
    ...(processes.stopApiRun !== undefined
      ? {
          stopRunJob: async (harness, runId) => {
            const entry = registry.get(harness.id);
            return entry !== undefined && (await processes.stopApiRun?.(entry, runId)) === true;
          },
        }
      : {}),
    projections: projectionsOf(areas).map((row) => row.projection),
    homeProjections: [
      pluginEventsProjection({
        hangarRoot,
        pluginsDir,
        liveHarnesses: () => liveHarnesses().map((h) => ({ id: h.id, dir: h.dir })),
      }) as HomeProjection<unknown>,
      connectionEventsProjection() as HomeProjection<unknown>,
    ],
    advisorItems:
      opts.advisorItems ??
      ((harness) =>
        advisorSweepItems(
          { env, now, warn: onWarn, control, jobs: processes.jobs, operator, hangarRoot },
          harness,
        )),
  };
  const scheduler = createSchedulerHost<HomePorts>({
    now,
    home: homePorts,
    jobs: processes.jobs,
    onWarn,
    ...(opts.schedulerTimers !== undefined ? { timers: opts.schedulerTimers } : {}),
  });
  for (const sweep of sweepsOf(areas)) scheduler.register(sweep);

  const tcpPeer = (
    req: Request,
    srv: { requestIP(r: Request): { address: string } | null },
  ): Peer => ({
    address: srv.requestIP(req)?.address ?? null,
    listener: "tcp",
  });
  const server = Bun.serve({
    port: opts.port ?? DEFAULT_HANGAR_PORT,
    hostname,
    development: false,
    // NOT a tuning knob. Bun severs an idle socket after 10 s by default,
    // and a live run stream is idle by nature — a `heartbeat: every 60s`
    // daemon says nothing in between. The console has no reconnect, so the
    // default turns "quietly working" into "connection dropped" every ~12 s.
    // The keep-alive comment frame (SSE_HEARTBEAT_MS) is the other half:
    // this raises the ceiling, the ping keeps the socket under it.
    idleTimeout: SSE_IDLE_TIMEOUT_SECONDS,
    fetch: (req, srv) => handle(req, tcpPeer(req, srv)),
  });

  const boundPort = server.port ?? 0;
  const linkHost = isWildcardHostname(hostname) ? "127.0.0.1" : hostname;
  notifyOrigin = `http://${linkHost.includes(":") ? `[${linkHost}]` : linkHost}:${boundPort}`;

  // A LAN or named-host bind also answers on loopback at the same port, so a browser
  // on this computer has a secure context to sign in from. A wildcard bind already does.
  type Stoppable = { stop(closeActive?: boolean): unknown };
  const extra: Stoppable[] = [];
  let loopbackUrl: string | undefined;
  if (!isLoopbackHostname(hostname)) {
    loopbackUrl = `http://127.0.0.1:${boundPort}`;
    if (!isWildcardHostname(hostname)) {
      try {
        extra.push(
          Bun.serve({
            port: boundPort,
            hostname: "127.0.0.1",
            development: false,
            idleTimeout: SSE_IDLE_TIMEOUT_SECONDS,
            fetch: (req, srv) => handle(req, tcpPeer(req, srv)),
          }),
        );
      } catch (err) {
        loopbackUrl = undefined;
        onWarn(
          `hangar-server: could not also listen on 127.0.0.1:${boundPort} (${err instanceof Error ? err.message : String(err)}) — signing in from this computer is unavailable on this run`,
        );
      }
    }
  }
  // Home's own socket, and the proxy's when the owner chose one. Each passes the same
  // `handle`, told which socket it came in on.
  const sockets: string[] = [];
  const serveSocket = (name: string, listener: Peer["listener"]): string | undefined => {
    if (!socketsSupported()) return undefined;
    const path = socketPathOf(hangarRoot, name);
    const bound = bindSocket(
      path,
      (unix) =>
        // A unix-socket server takes no idle timeout of its own; Bun keeps the
        // socket open while the stream writes, and the heartbeat keeps it writing.
        Bun.serve({
          unix,
          development: false,
          fetch: (req) => handle(req, { address: null, listener }),
        }),
      onWarn,
    );
    if (bound === undefined) return undefined;
    extra.push(bound);
    sockets.push(path);
    return path;
  };
  const homeSocket = noAuth ? undefined : serveSocket(HOME_SOCKET, "home.sock");
  if (trustedProxy?.socket === true && serveSocket(PROXY_SOCKET, "proxy.sock") === undefined) {
    onWarn(
      "hangar-server: the trusted proxy's socket could not be created — the proxy cannot reach Home",
    );
  }
  // ---- receivers: a loopback listener of their own, never the console's -----
  // Deliveries come only to a public address, so the shipped composition's receivers are
  // served while the owner's settings name one: the listener follows them here and, while
  // Home runs, on its tick.
  const receivers = receiversOf(areas);
  if (receivers.length > 0) {
    const settingsPort = ownerSettings.ingress?.port;
    // What was wrong with the address when it was last said; the boot's warnings said it first.
    let said = webhookAddressProblem(hangarRoot);
    ingressListener = createIngressListener({
      port:
        opts.areas === undefined
          ? () => {
              const set = ownerIngress();
              const problem = set === undefined ? webhookAddressProblem(hangarRoot) : undefined;
              if (problem !== undefined && problem !== said) onWarn(`hangar-server: ${problem}`);
              said = problem;
              return set === undefined ? undefined : (opts.ingress?.port ?? set.port);
            }
          : () => opts.ingress?.port ?? settingsPort,
      ingress: createIngress({
        hangarRoot,
        receivers,
        control: controlService,
        now,
        onWarn,
        onHealth: addressCheck.heard,
      }),
      onWarn,
    });
    ingressListener.follow();
  }

  // Live run streams opened with a session close when it ends.
  let stopped = false;
  const sessionTimer = setInterval(checkStreams, SESSION_CHECK_MS);
  (sessionTimer as { unref?: () => void }).unref?.();
  // Boot the process picture: the port ledger is already open (the layer
  // owns it), every registered harness with a runfile is adopted, and only
  // THEN the job queue restores — so work that was running when the previous
  // manager died is closed as `interrupted` against an accurate picture.
  // Bun.serve binds synchronously, so the socket is live either way; a
  // caller that needs the picture awaits `ready`.
  const ready = processes
    .boot()
    .catch((err) => {
      onWarn(
        `hangar-server: process boot failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { adopted: 0, lost: 0, jobs: 0 };
    })
    // What a person typed for a rehearsal stays only while a job is still to read it.
    .then((booted) => {
      const waiting = new Set(
        [...processes.jobs.pending(), ...processes.jobs.running()].flatMap((job) =>
          job.commandId !== undefined ? [job.commandId] : [],
        ),
      );
      for (const { dir } of registry.list()) {
        try {
          dropLeftInputs(dir, waiting);
        } catch (err) {
          onWarn(`hangar-server: a typed job was not removed: ${(err as Error).message}`);
        }
      }
      return booted;
    })
    // Command recovery last: after adoption and the job restore, so it judges an accurate
    // process picture and the receipts the restore already moved.
    .then(async (booted) => ({
      ...booted,
      // Outside any request: recovery reads every harness's ledger under its own name, and
      // what it runs again is authorized as the actor who asked for it.
      commands: await withRequestAccess(systemAccess("command-recovery"), () =>
        controlService.commands.recover("all"),
      ).catch((err) => {
        onWarn(
          `hangar-server: command recovery failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { redispatched: 0, reconciled: 0, unknown: 0 };
      }),
    }))
    // Then, in the installed service only, what a person last started comes back; and
    // both modes leave the report.
    .then(async (booted): Promise<RecoveryReport> => {
      const none = { restarted: [], skipped: [], failed: [] };
      // The service restarts once per machine boot: the previous report says when the last
      // resident boot was, whichever mode wrote it.
      const previous = readRecoveryReport(hangarRoot);
      const bootedAt = hostBootedAt();
      const previousResident = lastResidentBoot(previous);
      const residentBootedAt = homeMode === "resident" ? bootedAt : previousResident;
      const outcome =
        homeMode === "resident"
          ? await withRequestAccess(systemAccess("reboot-recovery"), () =>
              restartAfterReboot({
                entries: registry
                  .list()
                  .filter((entry) => entry.missingSince === null && existsSync(entry.dir)),
                processes,
                ops: processes.ops,
                now,
                sameBoot: isSameBoot(previous, bootedAt),
              }),
            ).catch((err) => {
              onWarn(
                `hangar-server: reboot recovery failed: ${err instanceof Error ? err.message : String(err)}`,
              );
              return none;
            })
          : none;
      const report: RecoveryReport = {
        v: 1,
        at: new Date(now()).toISOString(),
        mode: homeMode,
        hostBootedAt: new Date(bootedAt).toISOString(),
        ...(residentBootedAt !== undefined
          ? { residentBootedAt: new Date(residentBootedAt).toISOString() }
          : {}),
        adopted: booted.adopted,
        lost: booted.lost,
        jobs: booted.jobs,
        commands: booted.commands,
        ...outcome,
      };
      try {
        writeRecoveryReport(hangarRoot, report);
      } catch (err) {
        onWarn(
          `hangar-server: the recovery report could not be written: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return report;
    });
  // Home's tick starts once the boot sequence has settled, in both modes.
  void ready.then(() => {
    if (!stopped) scheduler.start();
  });

  return {
    url: `http://${hostname}:${boundPort}`,
    port: boundPort,
    hostname,
    hangarRoot,
    registryPath: registry.path,
    ...(tokenSetup !== undefined ? { token: tokenSetup.token } : {}),
    ...(tokenSetup?.tokenPath !== undefined ? { tokenPath: tokenSetup.tokenPath } : {}),
    ...(tokenSetup !== undefined ? { bootPath: signIn.mintBootTicket() } : {}),
    ...(loopbackUrl !== undefined ? { loopbackUrl } : {}),
    ...(homeSocket !== undefined ? { socketPath: homeSocket } : {}),
    noAuth,
    idleTimeoutSeconds: SSE_IDLE_TIMEOUT_SECONDS,
    processes,
    controlService,
    readOnly: readOnlyNow,
    checkSessions: checkStreams,
    openStreamChecks: () => streamChecks.size,
    ready,
    scheduler: { tick: () => scheduler.tick(), idle: () => scheduler.idle() },
    // Asked of the listener each time: it opens and closes while Home runs.
    get ingress() {
      return ingressListener?.current();
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      // The tick first, before any listener or supervisor goes: a sweep in flight ends, no
      // notice starts after, and the ones on their way out get a short while to finish.
      scheduler.stop();
      stopping.abort();
      const sendsEnded = notifications.stopSending();
      await scheduler.idle();
      await sendsEnded;
      await ingressListener?.stop();
      // Release timers and subscriptions; the CHILDREN are deliberately left
      // alone. A detached daemon outliving its manager is the whole point of
      // the runfile — the next boot adopts it.
      processes.close();
      clearInterval(sessionTimer);
      for (const listener of extra) await listener.stop(true);
      for (const path of sockets) unlinkSocket(path);
      await server.stop(true);
    },
  };
}
