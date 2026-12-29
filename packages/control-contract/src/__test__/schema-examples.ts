/** One minimal valid value per schema id, built from the real minters. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type CommandReceipt, type Decision, encodeCursor, mintId, mintRunId } from "../index.js";

export const HRN = "hrn_0123456789abcdef";
export const SESS = "sess_0123456789abcdef";
export const APPR = "appr_0123456789abcdef";
export const AT = "2026-11-07T00:00:00.000Z";
export const CURSOR = encodeCursor({ v: 1, kind: "fleet", epoch: 1, seq: 2 });

const COORDINATE = "A".repeat(43);
export const SEAL = { kty: "EC", crv: "P-256", x: COORDINATE, y: COORDINATE } as const;
const ISSUED = { alg: "ECDH-ES+A256GCM", epk: "04ab", iv: "00ff", ct: "abcd" } as const;

export const RECEIPT: CommandReceipt = {
  id: mintId("cmd"),
  v: 1,
  kind: "controls.pause",
  target: `home/harness/${HRN}`,
  actor: mintId("prn"),
  via: "home",
  fingerprint: "ab",
  state: "accepted",
  acceptedAt: AT,
  effects: [],
  retry: { retryable: false, safety: "never" },
};

const RUN = { id: mintRunId(), state: "queued", trigger: { kind: "api" } } as const;
const DECISION: Decision = { id: APPR, createdAt: AT, state: "pending" };
const OVERVIEW = {
  id: HRN,
  slug: "support",
  display: { state: "running", enforcement: "enforced" },
} as const;
const DEPLOYMENT = {
  id: mintId("dep"),
  harness: HRN,
  state: "prepared",
  artifact: { digest: "d", specHash: "s", compiledWith: "0.9.0", shape: "cli", entry: "dist/a.ts" },
} as const;
const MEMBER = { id: mintId("prn"), kind: "member" } as const;
const GRANT = {
  id: mintId("grt"),
  principal: mintId("prn"),
  role: "viewer",
  scope: "home",
  grantedBy: mintId("prn"),
} as const;
const INVITE = {
  id: mintId("inv"),
  role: "viewer",
  scope: "home",
  createdBy: mintId("prn"),
  expiresAt: AT,
} as const;
const TOKEN_ROW = { id: mintId("crd"), principal: mintId("prn"), kind: "personal" } as const;
const LINK = {
  id: mintId("lnk"),
  principal: mintId("prn"),
  provider: "slack",
  subjectRef: "a".repeat(64),
  verifiedVia: "owner",
  at: AT,
} as const;
const DEVICE = { id: mintId("dev"), principal: mintId("prn"), createdAt: AT } as const;
const RULE = {
  id: mintId("rule"),
  kind: "allow",
  tool: "Bash",
  pattern: "Bash(ls)",
  createdBy: mintId("prn"),
  reason: "approval",
  createdAt: AT,
  expiresAt: AT,
  state: "active",
} as const;
const OPERATION = {
  id: "me.get",
  method: "GET",
  path: "/api/v1/me",
  permission: "authenticated",
  receipt: "none",
  request: "noBody",
  response: "me",
  cliTwin: null,
  qualifiers: [],
  idempotency: "none",
} as const;
const ENVELOPE = {
  v: 1,
  id: CURSOR,
  type: "run.queued",
  at: AT,
  ingestedAt: AT,
  sensitivity: "internal",
} as const;

const list = (item: unknown) => ({ items: [item], snapshotAt: CURSOR });

export const EXAMPLES: Readonly<Record<string, unknown>> = {
  canonicalRunId: mintRunId(),
  commandId: mintId("cmd"),
  credentialId: mintId("crd"),
  cursorString: CURSOR,
  decisionId: APPR,
  deploymentId: mintId("dep"),
  deviceId: mintId("dev"),
  grantId: mintId("grt"),
  harnessId: HRN,
  inviteId: mintId("inv"),
  linkId: mintId("lnk"),
  principalId: mintId("prn"),
  refString: `home/harness/${HRN}`,
  ruleId: mintId("rule"),
  runRowId: "run_abcd1234",
  sessionId: SESS,
  storedActor: "sys:runtime",
  workItemId: mintId("wi"),
  approverProjection: {
    v: 1,
    epoch: 1,
    generatedAt: AT,
    harness: HRN,
    owner: mintId("prn"),
    governedSince: AT,
    members: [{ principal: mintId("prn"), decide: "operator" }],
    links: [{ external: "slack:T1:U1", principal: mintId("prn") }],
  },
  authAcceptInviteRequest: { code: "c", displayName: "Sam", deviceJwk: SEAL, seal: SEAL },
  authChallenge: { nonce: "n", expiresAt: AT },
  authExchangeRequest: { code: "c", deviceJwk: SEAL, seal: SEAL },
  authRefreshRequest: { seal: SEAL },
  authSessionRequest: { device: mintId("dev"), nonce: "n", signature: "s", seal: SEAL },
  capabilityDescriptor: { supported: true },
  commandAccepted: { receipt: RECEIPT },
  commandList: list(RECEIPT),
  commandReceipt: RECEIPT,
  decision: DECISION,
  decisionBinding: {
    runId: mintRunId(),
    resumeScope: `session:${SESS}`,
    sessionId: SESS,
    placesDigest: "p",
    resourceRevisionBound: false,
  },
  decisionDeferRequest: { until: "2026-12-01T09:00:00Z", reason: "scheduled" },
  decisionList: list(DECISION),
  decisionOverlays: {},
  decisionResolveRequest: { choice: "grant" },
  decisionResolved: { decision: DECISION, receipt: RECEIPT },
  decisionSupersedeRequest: { reason: "other" },
  deployment: DEPLOYMENT,
  deploymentActivateRequest: { deployment: mintId("dep") },
  deploymentGatesAnswer: {
    harness: HRN,
    deployment: DEPLOYMENT.id,
    owner: true,
    gates: [{ gate: "rehearsal", result: "passed", code: "passed" }],
  },
  deploymentPrepareRequest: { check: true },
  deploymentRollbackAnswer: { receipt: RECEIPT, deployment: DEPLOYMENT },
  deploymentRollbackRequest: { from: mintId("dep"), to: "previous" },
  deploymentList: list(DEPLOYMENT),
  device: DEVICE,
  deviceDecideRequest: { code: "BCDF-GHJK", choice: "allow" },
  deviceJwk: SEAL,
  deviceList: list(DEVICE),
  deviceLookupRequest: { code: "BCDF-GHJK" },
  devicePollRequest: { pollRef: "ab".repeat(32), seal: SEAL },
  devicePolled: { state: "pending" },
  deviceRequestView: {
    state: "pending",
    readOnly: false,
    expiresAt: AT,
    createdAt: AT,
    requestedFrom: { via: "direct", address: "203.0.113.5" },
    tokenDays: 90,
  },
  deviceStartRequest: { seal: SEAL },
  deviceStarted: {
    issued: ISSUED,
    userCode: "BCDF-GHJK",
    verificationUrl: "http://127.0.0.1:8740/#/device",
    intervalMs: 5000,
    expiresAt: AT,
  },
  discovery: { protocol: "crewhaus.hangar.v1", signIn: { methods: [] } },
  discoveryOperation: OPERATION,
  emptyRequest: {},
  errorEnvelope: { error: { code: "internal", message: "m", retryable: false } },
  eventEnvelope: ENVELOPE,
  eventFrame: { id: CURSOR, event: "run.queued", data: ENVELOPE },
  grant: GRANT,
  grantCreateRequest: { principal: mintId("prn"), role: "viewer", scope: "home" },
  grantList: list(GRANT),
  harnessCapabilities: { harness: HRN, capabilities: {} },
  harnessDisplay: { state: "running", enforcement: "enforced" },
  harnessHealth: { harness: HRN },
  harnessList: list(OVERVIEW),
  harnessOverview: OVERVIEW,
  invite: INVITE,
  inviteCreateRequest: { role: "viewer", scope: "home", seal: SEAL },
  inviteIssued: { invite: INVITE, issued: ISSUED, receipt: RECEIPT },
  inviteList: list(INVITE),
  issued: ISSUED,
  link: LINK,
  linkCreateRequest: { subject: "github:123", principal: mintId("prn") },
  linkList: list(LINK),
  listEnvelope: list("anything"),
  listQuery: {},
  decisionListQuery: { harness: "hrn_0123456789abcdef" },
  me: { principal: MEMBER, grants: [], can: {} },
  member: MEMBER,
  memberList: list(MEMBER),
  memberRemoveRequest: {},
  memberRemoved: {
    principal: mintId("prn"),
    revoked: { grants: 1, tokens: 0, links: 0, invites: 0, devices: 1, sessions: 1 },
    settled: {
      queuedRuns: 0,
      acceptedCommands: 0,
      unusedGrants: 0,
      runningRuns: 0,
      stoppedRuns: 0,
      standingRules: 0,
      unknown: 0,
    },
    receipt: RECEIPT,
  },
  noBody: undefined,
  pauseRequest: {},
  wakeRequest: { lane: "schedule:discovery" },
  refResolved: { kind: "harness", href: "/#/i/x", rev: "1", summary: "s" },
  retireRequest: {},
  retireResponse: { dryRun: true, steps: [] },
  revocationPreview: {
    queuedRuns: 0,
    acceptedCommands: 0,
    unusedGrants: 0,
    deviceRequests: 0,
    runningRuns: [],
    standingRules: [],
    unknown: [],
  },
  revocationPreviewRequest: { target: mintId("grt") },
  revocationSettled: {
    queuedRuns: 0,
    acceptedCommands: 0,
    unusedGrants: 0,
    runningRuns: 0,
    stoppedRuns: 0,
    standingRules: 0,
    unknown: 0,
  },
  revokeRequest: {},
  ruleCreateRequest: { tool: "Bash", pattern: "Bash(ls)", reason: "other" },
  ruleList: list(RULE),
  run: RUN,
  runCause: { kind: "tool", ref: "Bash" },
  runCost: { usdMicros: null, unpriced: 1 },
  runCreateRequest: { input: "hello" },
  runCreated: { run: RUN, receipt: RECEIPT },
  runList: list(RUN),
  runResult: { run: mintRunId(), state: "succeeded", sensitivity: "internal" },
  runRetryRequest: { expect: "interrupted" },
  scopedTokenMintRequest: {
    refs: [`${HRN}/run/${mintRunId()}`],
    acts: ["run.events.read"],
    seal: SEAL,
  },
  seal: SEAL,
  sessionIssued: { issued: ISSUED },
  inviteAccepted: { tabOnly: true, expiresAt: AT },
  signedOut: { signedOut: true },
  standingRule: RULE,
  streamQuery: {},
  runStreamQuery: {},
  streamCursorString: CURSOR,
  tokenIssued: { issued: ISSUED },
  tokenList: list(TOKEN_ROW),
  tokenMintRequest: { principal: mintId("prn"), seal: SEAL },
  tokenRow: TOKEN_ROW,
  trigger: { kind: "api" },
  triggerSource: { platform: "slack", conversationRef: "c".repeat(64), messageRef: "m".repeat(64) },
};

/** A stream's frame about itself, one per reason it can give. */
function streamFrame(event: string, payload: Record<string, unknown>) {
  const id = encodeCursor({
    v: 1,
    kind: "vector",
    sources: { rows: [{ seg: 1, off: 128, tail: "0123abcd" }] },
  });
  return {
    id,
    event,
    data: { v: 1, id, type: event, at: AT, ingestedAt: AT, sensitivity: "internal", payload },
  };
}

/** One frame for every reason a stream frame gives (`STREAM_REASONS`). */
export const STREAM_FRAME_EXAMPLES: readonly unknown[] = [
  streamFrame("stream.gap", { reason: "evicted" }),
  streamFrame("stream.gap", { reason: "unreadable" }),
  streamFrame("stream.gap", { reason: "withheld", hidden: ["people"] }),
  // A run stream whose view reads restricted frames past says so once, as its first frame.
  streamFrame("stream.gap", { reason: "withheld", hidden: ["restricted"] }),
  streamFrame("stream.reset", { reason: "diverged", earliest: CURSOR }),
  streamFrame("stream.reset", { reason: "epoch" }),
  streamFrame("stream.pause", { reason: "frame-cap", resumeFrom: CURSOR }),
  streamFrame("stream.pause", { reason: "time-cap", resumeFrom: CURSOR }),
  streamFrame("stream.pause", { reason: "execution", resumeFrom: CURSOR }),
];

/** An area's examples live in its own `__test__/<area>.examples.ts`, exporting `EXAMPLES`. */
const areaExamples: readonly { readonly EXAMPLES: Readonly<Record<string, unknown>> }[] =
  await Promise.all(
    readdirSync(import.meta.dir)
      .filter((name) => name.endsWith(".examples.ts"))
      .map((name) => import(join(import.meta.dir, name))),
  );

/** The core's examples and every area's. */
export const ALL_EXAMPLES: Readonly<Record<string, unknown>> = Object.assign(
  {},
  EXAMPLES,
  ...areaExamples.map((module) => module.EXAMPLES),
);
