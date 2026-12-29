import type { ActivationAcknowledgement, ActivationHost } from "./areas/creation.js";
import type { WorkCreateSpec } from "./areas/runtime-work.js";
/**
 * The wire shapes of `crewhaus.hangar.v1` that have no other home. Types only.
 * `./schemas` holds a zod schema for each, and `schemas/type-checks.ts` fails the
 * build when the two disagree on a field.
 *
 * Field names survive Hangar's masker, which redacts by key name: `environment`,
 * `dedupeRef`, `credentialRef`, `sessionRef`, `prefixHint`, `signIn` and `deviceJwk`, never `env`,
 * `…Key`, `…Token`, `auth` or `publicKey`.
 *
 * Actor fields hold bare stored actors: a `prn_`, `local:#<digest>` or `sys:` id,
 * never a raw `local:`.
 */
import type {
  CliTwin,
  HttpMethod,
  IdempotencyMode,
  ModelBoundDecl,
  Qualifier,
  ReceiptMode,
  Role,
} from "./areas/types.js";
import type { CapabilityDescriptor } from "./capabilities.js";
import type { CommandReceipt } from "./commands.js";
import type {
  DecisionRecordView,
  DeferReason,
  IfUnanswered,
  OperatorSupersedeReason,
} from "./decisions.js";
import type { ListEnvelope } from "./lists.js";
import type {
  DecisionState,
  DeploymentState,
  HarnessDisplay,
  RuleState,
  RunState,
} from "./machines.js";
import type { Permission } from "./permissions.js";
import type { PROTOCOL_ID } from "./protocol.js";
import type { LinkProvider, RunCause, Trigger } from "./refs.js";
import type { ScopedAct } from "./scoped-acts.js";

// ---------------------------------------------------------------------------
// Issuing a secret: sealed, never in the clear
// ---------------------------------------------------------------------------

/** An ephemeral ECDH public key the client generated for one issued secret. */
export type Seal = {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
};

/** A device's public signing key. */
export type DeviceJwk = {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
};

/** A secret encrypted to a `seal`; every value is hex, which the masker passes. */
export type Issued = {
  readonly alg: "ECDH-ES+A256GCM";
  readonly epk: string;
  readonly iv: string;
  readonly ct: string;
};

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export type EmptyRequest = Readonly<Record<string, never>>;

export type PauseRequest = {
  readonly quiet?: boolean;
};

/** Wake one of a daemon's timer lanes now. */
export type WakeRequest = {
  /** `heartbeat`, `schedule` or `schedule:<name>`. */
  readonly lane: string;
};

export type RetireRequest = {
  /** Defaults to `true`: nothing happens until a caller says otherwise. */
  readonly dryRun?: boolean;
  readonly confirmName?: string;
  readonly nonce?: string;
  /** Defaults to `false`. */
  readonly stop?: boolean;
};

export type RunCreateRequest = {
  /** The run's input. Exactly one of `input` and `from`. */
  readonly input?: string;
  /** A run of this harness whose recorded request the new run starts with. */
  readonly from?: string;
  readonly subject?: string;
  /** Defaults to `reject`. */
  readonly admission?: "reject" | "queue";
  /** A work item of this harness (`<hrn>/work/<wi>` or `wi_…`) the run serves, or one to create. */
  readonly work?: string | WorkCreateSpec;
  /** When the run is interrupted: ask a person (default), or retry it once. */
  readonly onInterrupt?: "ask" | "retry-once";
  /** How long a queued run may wait (`30m`, `6h`, `2d`; at most `7d`, `24h` by default). */
  readonly queueFor?: string;
};

export type DecisionResolveRequest = {
  readonly choice: "grant" | "deny";
  /** The revision or binding digest the caller read. */
  readonly expect?: string;
  readonly note?: string;
};

/** A code an operator may give, from a closed list. The system's own reasons are not among them. */
export type DecisionSupersedeRequest = {
  readonly reason: OperatorSupersedeReason;
};

/** Until when a decision waits, and why: a code from the closed `defer` list. */
export type DecisionDeferRequest = {
  readonly until: string;
  readonly reason: DeferReason;
};

export type RuleCreateRequest = {
  readonly tool: string;
  readonly pattern: string;
  readonly derivedFrom?: string;
  readonly reason: string;
  readonly expiresAt?: string;
};

export type InviteCreateRequest = {
  readonly role: Role;
  readonly scope: string;
  readonly expiresAt?: string;
  readonly seal: Seal;
};

export type GrantCreateRequest = {
  readonly principal: string;
  readonly role: Role;
  readonly scope: string;
  readonly expiresAt?: string;
};

export type TokenMintRequest = {
  readonly principal: string;
  readonly permissions?: readonly Permission[];
  readonly harnesses?: readonly string[];
  readonly contentRead?: boolean;
  readonly subjectAssert?: boolean;
  readonly expiresAt?: string;
  readonly seal: Seal;
};

export type LinkCreateRequest = {
  readonly subject: string;
  readonly principal: string;
};

export type ScopedTokenMintRequest = {
  readonly subject?: string;
  readonly refs: readonly string[];
  readonly acts: readonly ScopedAct[];
  readonly ttlSeconds?: number;
  readonly seal: Seal;
};

export type AuthSessionRequest = {
  readonly device: string;
  readonly nonce: string;
  readonly signature: string;
  readonly seal: Seal;
};

export type AuthExchangeRequest = {
  readonly code: string;
  readonly deviceJwk: DeviceJwk;
  readonly seal: Seal;
};

export type AuthAcceptInviteRequest =
  | {
      readonly code: string;
      readonly displayName: string;
      readonly deviceJwk: DeviceJwk;
      readonly seal: Seal;
    }
  | {
      readonly code: string;
      readonly displayName: string;
      readonly sessionSecret: string;
    };

export type AuthRefreshRequest = {
  readonly seal: Seal;
};

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/** Never `$0` for something unpriced: `usdMicros` is `null` when the total is unknown. */
export type RunCost = {
  readonly usdMicros: number | null;
  /** How many calls had no price. */
  readonly unpriced: number;
};

export type Run = {
  readonly id: string;
  readonly harness?: string;
  readonly state: RunState;
  readonly trigger: Trigger;
  readonly at?: string;
  readonly execution?: string;
  readonly deployment?: string;
  readonly session?: string;
  readonly parent?: string;
  readonly continues?: string;
  readonly continuedIn?: string;
  readonly attemptOf?: string;
  /** On a queued row: what happens when the run is interrupted. */
  readonly onInterrupt?: "ask" | "retry-once";
  /** On a queued row: when a run still queued then is cancelled instead of started. */
  readonly queuedUntil?: string;
  readonly resumeScope?: string;
  readonly mode?: string;
  /** A keyed digest of the subject: a run row is append-only and never holds the person. */
  readonly subjectRef?: string;
  readonly decision?: string;
  readonly failureClass?: string;
  readonly cost?: RunCost;
  readonly workItem?: string;
  /** The session log's byte length at loop start, so a reader seeks to this run. */
  readonly sessionAt?: number;
  readonly cause?: RunCause;
  /** Who created a queued run. */
  readonly by?: string;
  /** The managed tenant the run serves: rows of one tenant are read apart from another's. */
  readonly tenant?: string;
  /** Person refs whose records the run was given: a sensitivity mark, never served. */
  readonly peopleProjection?: readonly string[];
  /** Refs of restricted evidence the run read: a sensitivity mark, never served. */
  readonly restrictedEvidence?: readonly string[];
};

export type RunCreated = {
  readonly run: Run;
  readonly receipt: CommandReceipt;
};

export type RunResult = {
  readonly run: string;
  readonly state: RunState;
  readonly outputRef?: string;
  readonly evidenceRefs?: readonly string[];
  readonly evaluationRefs?: readonly string[];
  readonly cost?: RunCost;
  readonly inspectionUrl?: string;
  /**
   * The most sensitive content the run's records name: `people` when they name a
   * person's records, `restricted` when they name restricted evidence, else `internal`.
   */
  readonly sensitivity: "internal" | "restricted" | "people";
  /** What the answer left out for this caller: `people` when it withheld a person's records. */
  readonly hidden?: readonly string[];
};

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/** A decision record with what a read computed from it. */
export type Decision = DecisionRecordView & {
  readonly state: DecisionState;
  readonly overdue?: boolean;
  readonly fallback?: IfUnanswered;
  readonly assignedTo?: string;
  readonly harness?: string;
  /** The decision as `<harness>/decision/<id>`. */
  readonly ref?: string;
  readonly choices?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  /**
   * The input was left out: this caller may not read it. Its digest (`inputHash`) is served
   * only beside the input, so it is left out too.
   */
  readonly inputWithheld?: true;
  /** Why, when its conversation used private profile notes. */
  readonly hidden?: readonly "people"[];
  /**
   * Who decided, in the words every surface shows: a delegated decision names its rule and
   * revision, a person's names the person. Absent while it waits.
   */
  readonly decidedByText?: string;
};

export type DecisionResolved = {
  readonly decision: Decision;
  readonly receipt: CommandReceipt;
};

/**
 * A standing rule's record; enforcement stays a plain settings entry, which this
 * record keeps live. `reason` is a closed code: the rule came from an owner's own
 * grant, or from a proposal the owner accepted.
 */
export type StandingRule = {
  readonly id: string;
  readonly kind: "allow";
  readonly tool: string;
  readonly pattern: string;
  readonly derivedFrom?: string;
  readonly proposal?: string;
  readonly createdBy: string;
  readonly reason: "approval" | "proposal";
  readonly policyRevision?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: RuleState;
  readonly revokedAt?: string;
  readonly revokedBy?: string;
  readonly expiredAt?: string;
};

// ---------------------------------------------------------------------------
// Harnesses and deployments
// ---------------------------------------------------------------------------

export type HarnessOverview = {
  readonly id: string;
  readonly slug: string;
  readonly owner?: string;
  readonly createdAt?: string;
  readonly display: HarnessDisplay;
  readonly savedSpecHash?: string;
  readonly deployedSpecHash?: string;
  readonly activeDeployment?: string;
  readonly openDecisions?: number;
  /** Its approvals could not be read here, so `openDecisions` is left out rather than counted as 0. */
  readonly approvalsUnreachable?: true;
  readonly lastVerifiedContactAt?: string;
  readonly asOf?: string;
  readonly stale?: boolean;
  /** How this read was served: a saved projection, or a bounded fold on the spot. */
  readonly freshness?: "projection" | "direct-fold";
  /** The purpose the spec declares (`intent.purpose`), when it declares one. */
  readonly purpose?: string;
  /** The owner's display name, when Home knows one. */
  readonly ownerLabel?: string;
  /** What the caller may do on this harness, by control: `harnesses.get` only. */
  readonly you?: Readonly<Record<string, boolean>>;
};

export type HarnessCapabilities = {
  readonly harness: string;
  readonly capabilities: Readonly<Record<string, CapabilityDescriptor>>;
};

/** A probe that could not answer leaves its field out: absent is not `false`. */
export type HarnessHealth = {
  readonly harness: string;
  readonly heartbeatAgeMs?: number;
  readonly controlReachable?: boolean;
  readonly backlog?: number;
  readonly recovery?: string;
};

export type DeploymentArtifact = {
  readonly digest: string;
  /** Absent when no spec hash can be named for the build, never guessed. */
  readonly specHash?: string;
  /** Absent for a bundle that does not say which compiler built it. */
  readonly compiledWith?: string;
  readonly shape: string;
  readonly entry: string;
};

export type Deployment = {
  readonly id: string;
  readonly harness: string;
  readonly state: DeploymentState;
  readonly artifact: DeploymentArtifact;
  readonly host?: string;
  readonly environment?: string;
  readonly policyRevision?: string;
  readonly tenantsRoot?: string;
  readonly autostart?: boolean;
  readonly activatedBy?: string;
  readonly cmd?: string;
  /**
   * The agreement's delegation ceiling, copied from the build's IR when it was recorded.
   * Read only from the active deployment; absent, nothing can be delegated.
   */
  readonly delegation?: Readonly<Record<string, unknown>>;
  /** How its gates stood when it was activated: every one passed, or the owner accepted some. */
  readonly gates?: "passed" | "acknowledged" | "not-run";
  readonly gateResults?: readonly {
    readonly gate: string;
    readonly result: string;
    readonly code?: string;
  }[];
  /** The deployment whose build it runs again, for a rollback's. */
  readonly restores?: string;
  /** Whether a copy of its build is kept. */
  readonly kept?: boolean;
  /** How starting the build once ended, when that was asked for. */
  readonly startCheck?: "passed" | "failed";
  /** When it was built, and when it was activated. */
  readonly preparedAt?: string;
  readonly activatedAt?: string;
};

/** One check of an activation: how it stands, in words, and what puts it right. */
export type DeploymentGate = {
  readonly gate: string;
  readonly result: "passed" | "acknowledged" | "failed" | "needs-owner" | "not-run";
  readonly code?: string;
  readonly say?: string;
  /** The command that puts it right. */
  readonly verb?: string;
  /** What its owner would have to accept, by name. */
  readonly ack?: readonly string[];
  /** Each problem it found, with its own command. */
  readonly findings?: readonly { readonly say: string; readonly verb?: string }[];
};

/** `deployments.gates` and `creation.gates`: what activating one build still needs. */
export type DeploymentGatesAnswer = {
  readonly harness: string;
  readonly deployment: string;
  /** Whether the caller is the harness's owner, whose word some checks need. */
  readonly owner: boolean;
  readonly gates: readonly DeploymentGate[];
};

/** `deployments.activate`: the build, what its owner accepts, and where it runs. */
export type DeploymentActivateRequest = {
  readonly deployment: string;
  readonly acknowledge?: readonly ActivationAcknowledgement[];
  readonly host?: ActivationHost;
};

export type DeploymentPrepareRequest = {
  /** Also start the build once, which runs its code on Home's computer. */
  readonly check?: boolean;
};

export type DeploymentRollbackRequest = {
  /**
   * The deployment that runs now, as the person was shown it. Another one is active: `409`
   * `build_changed`, and nothing is written.
   */
  readonly from: string;
  /** `previous`, or the deployment whose build runs again. */
  readonly to: string;
};

export type DeploymentRollbackAnswer = {
  readonly receipt: CommandReceipt;
  readonly deployment?: Deployment;
  /** The deployment whose build runs again. */
  readonly restores?: string;
  /** Whether the saved spec is another one than this build's: the next build uses it. */
  readonly savedSpecDiffers?: boolean;
};

export type RetireStep = {
  readonly kind: string;
  readonly status: "planned" | "done" | "skipped" | "failed" | "manual";
  readonly note?: string;
};

export type RetireResponse = {
  readonly dryRun: boolean;
  readonly steps: readonly RetireStep[];
  /** A dry run's nonce, which the real run repeats. */
  readonly nonce?: string;
  readonly receipt?: CommandReceipt;
};

export type CommandAccepted = {
  readonly receipt: CommandReceipt;
};

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

export type Member = {
  readonly id: string;
  readonly kind: "member" | "service";
  readonly displayName?: string;
  readonly createdAt?: string;
};

export type Grant = {
  readonly id: string;
  readonly principal: string;
  readonly role: Role;
  /** `home`, `group:<name>` or `harness:<hrn>`. */
  readonly scope: string;
  readonly grantedBy: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
};

export type Invite = {
  readonly id: string;
  readonly role: Role;
  readonly scope: string;
  readonly createdBy: string;
  readonly expiresAt: string;
  readonly consumedAt?: string;
  readonly revokedAt?: string;
};

/** A credential as a list shows it: never the secret. */
export type TokenRow = {
  readonly id: string;
  readonly principal: string;
  readonly kind: "bootstrap" | "personal" | "service";
  readonly prefixHint?: string;
  readonly permissions?: readonly Permission[];
  readonly harnesses?: readonly string[];
  readonly lastUsedAt?: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
};

/** `subjectRef` is a keyed digest; a readable subject lives only in rewritable files. */
export type Link = {
  readonly id: string;
  readonly principal: string;
  readonly provider: LinkProvider;
  readonly subjectRef: string;
  readonly verifiedVia: string;
  /** The account's name on GitHub, when Home learned it from GitHub's own sign-in. */
  readonly login?: string;
  readonly at: string;
  readonly revokedAt?: string;
};

export type Device = {
  readonly id: string;
  readonly principal: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly lastUsedAt?: string;
  readonly revokedAt?: string;
};

export type InviteIssued = {
  readonly invite: Invite;
  readonly issued: Issued;
  readonly receipt: CommandReceipt;
};

export type TokenIssued = {
  readonly issued: Issued;
  readonly credentialRef?: string;
  readonly prefixHint?: string;
  readonly expiresAt?: string;
  readonly receipt?: CommandReceipt;
};

export type SessionIssued = {
  readonly issued: Issued;
  readonly expiresAt?: string;
  readonly principal?: string;
  readonly receipt?: CommandReceipt;
};

export type InviteAccepted =
  | SessionIssued
  | {
      readonly tabOnly: true;
      readonly expiresAt: string;
      readonly principal?: string;
    };

/** Revoking a grant, a token or a device: also stop runs the revoked access started. */
export type RevokeRequest = { readonly stopRunning?: boolean };

/** Removing a member or service: also stop runs they started. */
export type MemberRemoveRequest = { readonly stopRunning?: boolean };

/** A grant, invite or token id, or a member or service's `prn_`. */
export type RevocationPreviewRequest = { readonly target: string };

/** What revoking would settle, read without a write. */
export type RevocationPreview = {
  /** Queued runs that would be cancelled. */
  readonly queuedRuns: number;
  /** Accepted commands that would be refused. */
  readonly acceptedCommands: number;
  /** Approvals given and not yet used that would be asked again. */
  readonly unusedGrants: number;
  /** Device sign-ins allowed and not yet collected that would be denied. */
  readonly deviceRequests: number;
  readonly runningRuns: readonly { readonly harness: string; readonly run: string }[];
  readonly standingRules: readonly { readonly harness: string; readonly rule: string }[];
  /** Harnesses whose records could not be read. */
  readonly unknown: readonly string[];
};

/** What a revocation settled, counted from its receipt's effects. */
export type RevocationSettled = {
  readonly queuedRuns: number;
  readonly acceptedCommands: number;
  readonly unusedGrants: number;
  /**
   * Runs still running: left as they are, or asked to stop and not stopped (their effect is
   * noted `not-stopped`, with the reason).
   */
  readonly runningRuns: number;
  /** Runs asked to stop. */
  readonly stoppedRuns: number;
  /** Standing rules the member made, kept for review. */
  readonly standingRules: number;
  /** Harnesses whose records could not be read. */
  readonly unknown: number;
};

/** A member or service removed: every count is read from the one receipt. */
export type MemberRemoved = {
  readonly principal: string;
  readonly revoked: {
    readonly grants: number;
    readonly tokens: number;
    readonly links: number;
    readonly invites: number;
    readonly devices: number;
    readonly sessions: number;
  };
  readonly settled: RevocationSettled;
  readonly receipt: CommandReceipt;
};

// ---------------------------------------------------------------------------
// Signing in a device with a short code
// ---------------------------------------------------------------------------

export type DeviceStartRequest = {
  readonly seal: Seal;
  /** What the device calls itself on the page that allows it. A label, never authority. */
  readonly clientName?: string;
  /** Ask for a token that can only read. */
  readonly readOnly?: boolean;
};

/** `issued` is the poll reference, sealed to the start's own `seal`. */
export type DeviceStarted = {
  readonly issued: Issued;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly intervalMs: number;
  readonly expiresAt: string;
};

export type DevicePollRequest = {
  readonly pollRef: string;
  /** The token, once allowed, is sealed to this poll's key. */
  readonly seal: Seal;
};

export type DevicePolled =
  | { readonly state: "pending" | "denied" | "expired" | "consumed" }
  | TokenIssued;

export type DeviceLookupRequest = {
  readonly code: string;
};

/**
 * Where a device sign-in came from, as Home observed it: over TCP from `address`, through
 * the trusted proxy with the address it reports, or on Home's own socket.
 */
export type DeviceRequestedFrom = {
  readonly via: "direct" | "proxy" | "home";
  readonly address?: string;
};

export type DeviceRequestView = {
  readonly state: "pending" | "allowed" | "denied" | "consumed" | "expired";
  readonly readOnly: boolean;
  readonly expiresAt: string;
  /** When Home received it. */
  readonly createdAt: string;
  readonly requestedFrom: DeviceRequestedFrom;
  readonly clientName?: string;
  /** How many days the token lasts once collected. */
  readonly tokenDays: number;
};

export type DeviceDecideRequest = {
  readonly code: string;
  readonly choice: "allow" | "deny";
};

export type SignedOut = {
  readonly signedOut: true;
};

export type AuthChallenge = {
  readonly nonce: string;
  readonly expiresAt: string;
};

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export type DiscoveryOperation = {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly permission: string;
  readonly receipt: ReceiptMode;
  readonly request: string;
  readonly response: string;
  readonly cliTwin: CliTwin | null;
  readonly qualifiers: readonly Qualifier[];
  readonly idempotency: IdempotencyMode;
  readonly noReceiptReason?: string;
  readonly noTwinReason?: string;
  readonly stream?: "sse";
  readonly secretFields?: readonly string[];
  readonly modelBound?: Readonly<Record<string, ModelBoundDecl>>;
};

export type DiscoveryLimits = {
  readonly pageLimitDefault: number;
  readonly pageLimitMax: number;
  readonly cursorMaxLength: number;
};

/** What an unauthenticated caller gets is `protocol` and `signIn`, and nothing more. */
export type Discovery = {
  readonly protocol: typeof PROTOCOL_ID;
  readonly signIn: {
    readonly methods: readonly string[];
  };
  readonly operations?: readonly DiscoveryOperation[];
  readonly capabilities?: readonly string[];
  readonly limits?: DiscoveryLimits;
  /** Where Home is reached from outside, when its owner set it. */
  readonly links?: { readonly baseUrl?: string };
};

export type Me = {
  readonly principal: Member;
  readonly grants: readonly Grant[];
  /** Which permissions this caller holds, so a client can disable a control and say why. */
  readonly can: Readonly<Record<string, boolean>>;
};

/** One object a bare id may name, when it names more than one. */
export type RefCandidate = {
  readonly kind: string;
  readonly ref: string;
  readonly href: string;
};

export type RefResolved = {
  readonly kind: string;
  readonly href: string;
  /** What moves when the object changes: a row count, a state, an id. */
  readonly rev: string;
  /** The absolute address, when Home's base URL is set. */
  readonly url?: string;
  readonly revisions?: {
    readonly spec?: string;
    readonly deployedSpec?: string;
    readonly deployment?: string;
    readonly policy?: string;
  };
  readonly candidates?: readonly RefCandidate[];
  readonly summary: string;
};

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export type HarnessList = ListEnvelope<HarnessOverview>;
export type DeploymentList = ListEnvelope<Deployment>;
export type RunList = ListEnvelope<Run>;
export type DecisionList = ListEnvelope<Decision> & {
  /** The harnesses whose decisions were capped, so the list is short by them. */
  readonly truncatedHarnesses?: readonly string[];
  /** Decisions about people's records left out for this caller: the list is short by them. */
  readonly hidden?: readonly "people"[];
  /** The harnesses whose decisions record cannot be read: the list is short by theirs. */
  readonly unreadable?: readonly string[];
};
export type RuleList = ListEnvelope<StandingRule>;
export type CommandList = ListEnvelope<CommandReceipt> & {
  /** Which changes to the harness are recorded somewhere else, and how to read one. */
  readonly note?: string;
};
export type MemberList = ListEnvelope<Member>;
export type InviteList = ListEnvelope<Invite>;
export type GrantList = ListEnvelope<Grant>;
export type TokenList = ListEnvelope<TokenRow>;
export type LinkList = ListEnvelope<Link>;
export type DeviceList = ListEnvelope<Device>;
