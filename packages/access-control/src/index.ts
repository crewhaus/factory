/**
 * `@crewhaus/access-control`: who may operate a harness (#507, #513). Members and service
 * principals, roles granted on the whole Home, a registry group or one harness, hashed
 * credentials, invites, links from outside identities, the pure `authorize()` check and
 * the approver projection each governed harness reads. Every record lives under
 * `<hangarRoot>/access/`; no record holds a secret, a name or a readable link subject.
 *
 * Stage 2 adds signing in: Home's own key (the bootstrap) and the boot tickets, browsers'
 * device keys and sealed sessions, and `authenticate()`, the one check every request to
 * Home passes.
 *
 * Files and WebCrypto only: it spawns no process, opens no socket and reads no file of its
 * own package at runtime. Each export's docblock names its first consumer.
 */
export {
  type AccessHandle,
  type BootstrapOutcome,
  type Done,
  type GrantInput,
  type GrantResult,
  INVITE_TTL_MS,
  type InviteInput,
  type InviteResult,
  type LinkInput,
  type LinkResult,
  type MintInput,
  type MintResult,
  type OpenAccessOptions,
  type PlannedRevocation,
  type RedeemAnswer,
  type RedeemOptions,
  type RedeemRefusalCode,
  type RefreshAnswer,
  type RefreshInput,
  type Refusal,
  type RemoveResult,
  type RevocationResult,
  type SelfVerified,
  type RevocationTarget,
  type RevokeResult,
  SERVICE_TOKEN_TTL_MS,
  type ScopedEpochResult,
  type SetUpInput,
  type SetUpResult,
  type Settled,
  type SyncResult,
  ensureAccessSetUp,
  openAccess,
  planRevocation,
  redeemInvite,
  refreshApproverProjections,
  registerDomainIn,
  scopedEpochBumpRow,
  settleRevocation,
} from "./access";
export {
  type AccessChange,
  type AccessChangeKind,
  type AccessChangeListener,
  type AccessWatch,
  diffAccess,
  openAccessWatch,
} from "./changes";
export { cidrContains, isLoopbackAddress, parseCidr, type Cidr } from "./addresses";
export {
  type AccessActor,
  type AccessTarget,
  type AuthorizeOptions,
  type AuthorizeVerdict,
  type DomainChecker,
  type DomainRequest,
  type ObjectRef,
  type QueuedActor,
  authorize,
  domainOf,
  effectiveRole,
  queuedActorHolds,
} from "./authorize";
export {
  type AuthVia,
  type Authenticated,
  type AuthenticateConfig,
  type AuthenticateState,
  BOOTSTRAP_PRINCIPAL,
  HOME_SOCKET,
  PROXY_SOCKET,
  socketsSupported,
  type Identified,
  type Listener,
  PROXY_SECRET_HEADER,
  type Peer,
  type ScopedGrant,
  type TrustedProxy,
  authenticate,
  hasForwardingHeaders,
  hostNameOf,
  requesterOf,
} from "./authenticate";
export {
  BOOT_TICKET_TTL_MS,
  type BootTickets,
  type RotateInput,
  type RotateResult,
  TOKEN_FILENAME,
  type TokenSetup,
  createBootTickets,
  ensureToken,
  rotateBootstrap,
  tokenEquals,
} from "./bootstrap";
export { type LocalIdentity, localActorOf } from "./local-actor";
export { noAuthRefusal } from "./no-auth";
export {
  type IngressSettings,
  type IngressSettingsRead,
  MODEL_CONNECTION_PROVIDERS,
  type ModelConnection,
  type ModelConnectionProvider,
  type ModelConnectionRead,
  OWNER_BLOCKS,
  type OwnerSettings,
  type OwnerSettingsRead,
  SETTINGS_FILENAME,
  TUNNEL_NAME_RE,
  homeAddressOf,
  modelConnectionOf,
  ownerSettingsProblem,
  readIngressSettings,
  readModelConnection,
  readOwnerSettings,
  writeOwnerBlock,
} from "./owner-settings";
export type { AccessContext, PlannedRow, Planning, RefusalCode } from "./mutate";
export {
  type AccessHarness,
  type ProjectionFailure,
  type ProjectionReport,
  approverReadFromRecords,
  decideClassOf,
  ownerHomeUrl,
} from "./projection";
export type {
  CredentialRow,
  GovernedRow,
  GrantRow,
  InviteRow,
  LinkRow,
  PrincipalKind,
  PrincipalRow,
} from "./records";
export {
  SCOPED_ACT_PERMISSIONS,
  SCOPED_TOKEN_TTL_MS,
  type ScopedMintAnswer,
  type ScopedMintInput,
  type ScopedVerified,
  type ScopedVerifyReason,
  mintScopedToken,
  verifyScopedToken,
} from "./scoped";
export { type IssuedSecretKind, mintIssuedSecret } from "./secrets";
export { type Issued, type SealedOperation, sealSecret } from "./sealed";
export { foldSignIn } from "./sign-in-records";
export {
  type AcceptInviteInput,
  type BearerCheck,
  type SessionEnd,
  type SessionIssue,
  SIGN_IN_LIMITS,
  type SignInHandle,
  type SignInOptions,
  type SignInRefusal,
  type SignInRefusalReason,
  type TabOnlyIssue,
  openSignIn,
} from "./sign-in";
export type { DeviceJwk, DeviceRow, SessionEndReason, SessionRow } from "./sign-in-records";
export {
  type AccessSnapshot,
  type AccessSnapshotRead,
  type LocalLink,
  loadAccessSnapshot,
  localPrincipalOf,
  readLocalLink,
  scopedEpochOf,
} from "./snapshot";
export {
  type DeviceView,
  type GrantView,
  type InviteView,
  type LastUsed,
  type LinkView,
  type MemberView,
  type TokenView,
  listDevices,
  listGrants,
  listInvites,
  listLinks,
  listMembers,
  listTokens,
} from "./views";
export {
  DEVICE_LIMITS,
  type DeviceDecide,
  type DeviceLookup,
  type DevicePoll,
  type DeviceRefusal,
  type DeviceRequestRow,
  type DeviceRequestState,
  type DeviceRequests,
  type DeviceStart,
  type RequestedFrom,
  openDeviceRequests,
} from "./device-requests";
export {
  PERSONAL_TOKEN_TTL_MS,
  type PersonalIssue,
  revokeOwnToken,
  unlinkOwn,
} from "./personal";
export {
  SHORT_CODE_ALPHABET,
  mintShortCode,
  normalizeShortCode,
  shortCodeDigest,
} from "./short-code";
export {
  USAGE_THROTTLE_MS,
  type UsageRecord,
  type UsageRecorder,
  type UsageRecorderOptions,
  type UsageUse,
  createUsageRecorder,
  readUsage,
  recordUsage,
} from "./usage";
