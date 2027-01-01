import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { type OperationEnv, checkOperations, unusedTwinVocabulary } from "./__test__/checkers.js";
import type { OperationRow } from "./areas/types.js";
import {
  CLI_VERBS,
  COMMAND_KINDS,
  CORE_MODULE,
  CREATION_MODULE,
  OPERATIONS,
  PATH_PARAMS,
  PERMISSIONS,
  QUALIFIERS,
  TWIN_PLACEHOLDERS,
  badScopedOperations,
  isPathParam,
  mintId,
  mintRunId,
} from "./index.js";
import { SCHEMAS } from "./schemas/index.js";

const ENV: OperationEnv = {
  permissions: PERMISSIONS,
  qualifiers: QUALIFIERS,
  schemas: SCHEMAS,
  commandKinds: Object.values(COMMAND_KINDS),
  cliVerbs: CLI_VERBS,
  placeholders: TWIN_PLACEHOLDERS,
};

const byId = new Map(OPERATIONS.map((op) => [op.id, op]));
const row = (id: string) => byId.get(id) as OperationRow;

/** The core's own rows. Pins read these, so an area's rows never disturb them. */
const CORE: readonly OperationRow[] = CORE_MODULE.operations;
const coreRow = (id: string) => CORE.find((op) => op.id === id) as OperationRow;

/** Every core row: id, method, path, permission, receipt, request, response. */
const CORE_ROWS = [
  ["meta.discover", "GET", "/api/v1", "public", "none", "noBody", "discovery"],
  ["me.get", "GET", "/api/v1/me", "authenticated", "none", "noBody", "me"],
  ["refs.resolve", "GET", "/api/v1/refs/{ref}", "authenticated", "none", "noBody", "refResolved"],
  ["harnesses.list", "GET", "/api/v1/harnesses", "home.read", "none", "listQuery", "harnessList"],
  ["harnesses.get", "GET", "/api/v1/harnesses/{h}", "h.read", "none", "noBody", "harnessOverview"],
  [
    "harnesses.capabilities",
    "GET",
    "/api/v1/harnesses/{h}/capabilities",
    "h.read",
    "none",
    "noBody",
    "harnessCapabilities",
  ],
  [
    "harnesses.health",
    "GET",
    "/api/v1/harnesses/{h}/health",
    "h.read",
    "none",
    "noBody",
    "harnessHealth",
  ],
  [
    "deployments.list",
    "GET",
    "/api/v1/harnesses/{h}/deployments",
    "h.read",
    "none",
    "listQuery",
    "deploymentList",
  ],
  [
    "deployments.get",
    "GET",
    "/api/v1/harnesses/{h}/deployments/{dep}",
    "h.read",
    "none",
    "noBody",
    "deployment",
  ],
  [
    "deployments.activate",
    "POST",
    "/api/v1/harnesses/{h}/deployments",
    "h.deploy",
    "harness",
    "deploymentActivateRequest",
    "commandAccepted",
  ],
  [
    "deployments.gates",
    "GET",
    "/api/v1/harnesses/{h}/deployments/{dep}/gates",
    "h.read",
    "none",
    "noBody",
    "deploymentGatesAnswer",
  ],
  [
    "deployments.prepare",
    "POST",
    "/api/v1/harnesses/{h}/builds",
    "h.deploy",
    "harness",
    "deploymentPrepareRequest",
    "commandAccepted",
  ],
  [
    "deployments.rollback",
    "POST",
    "/api/v1/harnesses/{h}/deployments/rollback",
    "h.deploy",
    "harness",
    "deploymentRollbackRequest",
    "deploymentRollbackAnswer",
  ],
  [
    "controls.pause",
    "POST",
    "/api/v1/harnesses/{h}/controls/pause",
    "h.control",
    "harness",
    "pauseRequest",
    "commandAccepted",
  ],
  [
    "controls.resume",
    "POST",
    "/api/v1/harnesses/{h}/controls/resume",
    "h.control",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "controls.drain",
    "POST",
    "/api/v1/harnesses/{h}/controls/drain",
    "h.control",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "controls.wake",
    "POST",
    "/api/v1/harnesses/{h}/controls/wake",
    "h.control",
    "harness",
    "wakeRequest",
    "commandAccepted",
  ],
  [
    "controls.stop",
    "POST",
    "/api/v1/harnesses/{h}/controls/stop",
    "h.control",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "controls.start",
    "POST",
    "/api/v1/harnesses/{h}/controls/start",
    "h.control",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "controls.restart",
    "POST",
    "/api/v1/harnesses/{h}/controls/restart",
    "h.control",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "controls.disable",
    "POST",
    "/api/v1/harnesses/{h}/controls/disable",
    "h.deploy",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "controls.enable",
    "POST",
    "/api/v1/harnesses/{h}/controls/enable",
    "h.deploy",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "controls.retire",
    "POST",
    "/api/v1/harnesses/{h}/controls/retire",
    "h.retire",
    "harness",
    "retireRequest",
    "retireResponse",
  ],
  ["runs.list", "GET", "/api/v1/harnesses/{h}/runs", "h.read", "none", "listQuery", "runList"],
  ["runs.get", "GET", "/api/v1/runs/{run}", "h.read", "none", "noBody", "run"],
  [
    "runs.create",
    "POST",
    "/api/v1/harnesses/{h}/runs",
    "h.run.submit",
    "harness",
    "runCreateRequest",
    "runCreated",
  ],
  [
    "runs.cancel",
    "POST",
    "/api/v1/runs/{run}/cancel",
    "h.control",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "runs.resume",
    "POST",
    "/api/v1/runs/{run}/resume",
    "h.run.submit",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "runs.result",
    "GET",
    "/api/v1/runs/{run}/result",
    "h.read.content",
    "none",
    "noBody",
    "runResult",
  ],
  [
    "runs.events",
    "GET",
    "/api/v1/runs/{run}/events",
    "h.read",
    "none",
    "runStreamQuery",
    "eventFrame",
  ],
  [
    "decisions.list",
    "GET",
    "/api/v1/decisions",
    "home.read",
    "none",
    "decisionListQuery",
    "decisionList",
  ],
  ["decisions.get", "GET", "/api/v1/decisions/{ref}", "h.read", "none", "noBody", "decision"],
  [
    "decisions.resolve",
    "POST",
    "/api/v1/decisions/{ref}/resolve",
    "h.decision.resolve",
    "harness",
    "decisionResolveRequest",
    "decisionResolved",
  ],
  [
    "decisions.supersede",
    "POST",
    "/api/v1/decisions/{ref}/supersede",
    "h.decision.resolve",
    "harness",
    "decisionSupersedeRequest",
    "decisionResolved",
  ],
  [
    "decisions.defer",
    "POST",
    "/api/v1/decisions/{ref}/defer",
    "h.decision.resolve",
    "harness",
    "decisionDeferRequest",
    "decisionResolved",
  ],
  [
    "rules.list",
    "GET",
    "/api/v1/harnesses/{h}/standing-rules",
    "h.read",
    "none",
    "listQuery",
    "ruleList",
  ],
  [
    "rules.create",
    "POST",
    "/api/v1/harnesses/{h}/standing-rules",
    "h.standing-rule.manage",
    "harness",
    "ruleCreateRequest",
    "commandAccepted",
  ],
  [
    "rules.revoke",
    "POST",
    "/api/v1/harnesses/{h}/standing-rules/{rule}/revoke",
    "h.standing-rule.manage",
    "harness",
    "emptyRequest",
    "commandAccepted",
  ],
  ["commands.get", "GET", "/api/v1/commands/{cmd}", "h.read", "none", "noBody", "commandReceipt"],
  [
    "commands.list",
    "GET",
    "/api/v1/harnesses/{h}/commands",
    "h.read",
    "none",
    "listQuery",
    "commandList",
  ],
  ["events.fleet", "GET", "/api/v1/events", "home.read", "none", "streamQuery", "eventFrame"],
  [
    "events.harness",
    "GET",
    "/api/v1/harnesses/{h}/events",
    "h.read",
    "none",
    "streamQuery",
    "eventFrame",
  ],
  [
    "access.members.list",
    "GET",
    "/api/v1/access/members",
    "home.access.manage",
    "none",
    "listQuery",
    "memberList",
  ],
  [
    "access.invites.list",
    "GET",
    "/api/v1/access/invites",
    "home.access.manage",
    "none",
    "listQuery",
    "inviteList",
  ],
  [
    "access.grants.list",
    "GET",
    "/api/v1/access/grants",
    "home.access.manage",
    "none",
    "listQuery",
    "grantList",
  ],
  [
    "access.tokens.list",
    "GET",
    "/api/v1/access/tokens",
    "home.access.manage",
    "none",
    "listQuery",
    "tokenList",
  ],
  [
    "access.links.list",
    "GET",
    "/api/v1/access/links",
    "home.access.manage",
    "none",
    "listQuery",
    "linkList",
  ],
  [
    "access.devices.list",
    "GET",
    "/api/v1/access/devices",
    "home.access.manage",
    "none",
    "listQuery",
    "deviceList",
  ],
  [
    "access.invites.create",
    "POST",
    "/api/v1/access/invites",
    "home.access.manage",
    "workspace",
    "inviteCreateRequest",
    "inviteIssued",
  ],
  [
    "access.grants.create",
    "POST",
    "/api/v1/access/grants",
    "home.access.manage",
    "workspace",
    "grantCreateRequest",
    "commandAccepted",
  ],
  [
    "access.tokens.mint",
    "POST",
    "/api/v1/access/tokens",
    "home.access.manage",
    "workspace",
    "tokenMintRequest",
    "tokenIssued",
  ],
  [
    "access.links.create",
    "POST",
    "/api/v1/access/links",
    "home.access.manage",
    "workspace",
    "linkCreateRequest",
    "commandAccepted",
  ],
  [
    "access.invites.revoke",
    "POST",
    "/api/v1/access/invites/{inv}/revoke",
    "home.access.manage",
    "workspace",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "access.grants.revoke",
    "POST",
    "/api/v1/access/grants/{grt}/revoke",
    "home.access.manage",
    "workspace",
    "revokeRequest",
    "commandAccepted",
  ],
  [
    "access.tokens.revoke",
    "POST",
    "/api/v1/access/tokens/{crd}/revoke",
    "home.access.manage",
    "workspace",
    "revokeRequest",
    "commandAccepted",
  ],
  [
    "access.links.revoke",
    "POST",
    "/api/v1/access/links/{lnk}/revoke",
    "home.access.manage",
    "workspace",
    "emptyRequest",
    "commandAccepted",
  ],
  [
    "access.devices.revoke",
    "POST",
    "/api/v1/access/devices/{dev}/revoke",
    "home.access.manage",
    "workspace",
    "revokeRequest",
    "commandAccepted",
  ],
  [
    "access.members.remove",
    "POST",
    "/api/v1/access/members/{prn}/remove",
    "home.access.manage",
    "workspace",
    "memberRemoveRequest",
    "memberRemoved",
  ],
  [
    "access.revocations.preview",
    "POST",
    "/api/v1/access/revocations/preview",
    "home.access.manage",
    "none",
    "revocationPreviewRequest",
    "revocationPreview",
  ],
  [
    "access.scopedTokens.mint",
    "POST",
    "/api/v1/access/scoped-tokens",
    "authenticated",
    "none",
    "scopedTokenMintRequest",
    "tokenIssued",
  ],
  ["auth.challenge", "GET", "/api/v1/auth/challenge", "public", "none", "noBody", "authChallenge"],
  [
    "auth.session",
    "POST",
    "/api/v1/auth/session",
    "public",
    "none",
    "authSessionRequest",
    "sessionIssued",
  ],
  [
    "auth.exchange",
    "POST",
    "/api/v1/auth/exchange",
    "public",
    "none",
    "authExchangeRequest",
    "sessionIssued",
  ],
  [
    "auth.acceptInvite",
    "POST",
    "/api/v1/auth/accept-invite",
    "public",
    "workspace",
    "authAcceptInviteRequest",
    "inviteAccepted",
  ],
  [
    "auth.refresh",
    "POST",
    "/api/v1/auth/refresh",
    "authenticated",
    "none",
    "authRefreshRequest",
    "sessionIssued",
  ],
  [
    "auth.signOut",
    "POST",
    "/api/v1/auth/sign-out",
    "authenticated",
    "none",
    "emptyRequest",
    "signedOut",
  ],
  [
    "auth.device.start",
    "POST",
    "/api/v1/auth/device",
    "public",
    "none",
    "deviceStartRequest",
    "deviceStarted",
  ],
  [
    "auth.device.poll",
    "POST",
    "/api/v1/auth/device/poll",
    "public",
    "none",
    "devicePollRequest",
    "devicePolled",
  ],
  [
    "auth.device.lookup",
    "POST",
    "/api/v1/access/device-requests/lookup",
    "authenticated",
    "none",
    "deviceLookupRequest",
    "deviceRequestView",
  ],
  [
    "auth.device.decide",
    "POST",
    "/api/v1/access/device-requests/decide",
    "authenticated",
    "workspace",
    "deviceDecideRequest",
    "commandAccepted",
  ],
] as const;

/** What each core command kind needs, written apart from its row. */
const CORE_KIND_PERMISSIONS = {
  "deployments.activate": "h.deploy",
  "deployments.prepare": "h.deploy",
  "deployments.rollback": "h.deploy",
  "controls.pause": "h.control",
  "controls.resume": "h.control",
  "controls.drain": "h.control",
  "controls.wake": "h.control",
  "controls.stop": "h.control",
  "controls.start": "h.control",
  "controls.restart": "h.control",
  "controls.disable": "h.deploy",
  "controls.enable": "h.deploy",
  "controls.retire": "h.retire",
  "runs.create": "h.run.submit",
  "runs.cancel": "h.control",
  "runs.resume": "h.run.submit",
  "decisions.resolve": "h.decision.resolve",
  "decisions.supersede": "h.decision.resolve",
  "decisions.defer": "h.decision.resolve",
  "rules.create": "h.standing-rule.manage",
  "rules.revoke": "h.standing-rule.manage",
  "access.invites.create": "home.access.manage",
  "access.grants.create": "home.access.manage",
  "access.tokens.mint": "home.access.manage",
  "access.links.create": "home.access.manage",
  "access.invites.revoke": "home.access.manage",
  "access.grants.revoke": "home.access.manage",
  "access.tokens.revoke": "home.access.manage",
  "access.links.revoke": "home.access.manage",
  "access.devices.revoke": "home.access.manage",
  "access.members.remove": "home.access.manage",
  "auth.acceptInvite": "public",
  "auth.device.decide": "authenticated",
} as const;

describe("the table holds together", () => {
  test("no rule is broken", () => {
    expect(checkOperations(OPERATIONS, ENV)).toEqual([]);
    expect(OPERATIONS.length).toBeGreaterThanOrEqual(66);
  });

  test("the core has exactly 70 rows", () => {
    expect(CORE).toHaveLength(70);
  });

  // A kind another surface carries (the inbox) holds its twin itself, so its vocabulary is used.
  const cliFirst = Object.values(COMMAND_KINDS).flatMap((kind) =>
    "noRowReason" in kind && kind.noRowReason !== undefined
      ? [{ ...OPERATIONS[0], id: kind.id, cliTwin: kind.cliTwin } as OperationRow]
      : [],
  );

  test("every twin verb and placeholder is used, by a row or by a kind the CLI submits first", () => {
    // The inbox's two, Home's own model and its public address, which its owner sets in a
    // terminal, and GitHub's delivery and callback and an activation's installation, which no
    // API caller submits: every quality kind has its row.
    expect(cliFirst.map((op) => op.id).sort()).toEqual([
      "creation.model.set",
      "deployments.approve",
      "deployments.install",
      "github.callback",
      "github.delivery",
      "graphs.resume",
      "home.ingress.set",
    ]);
    expect(unusedTwinVocabulary([...OPERATIONS, ...cliFirst], ENV, ["grant", "deny"])).toEqual([]);
  });

  test("a verb-slot {choice} counts for both verbs, or neither", () => {
    const withoutChoice = [...OPERATIONS, ...cliFirst].filter(
      (op) => op.id !== "decisions.resolve",
    );
    expect(unusedTwinVocabulary(withoutChoice, ENV, ["grant", "deny"])).toEqual([
      "approvals grant",
      "approvals deny",
      "{choice}",
    ]);
  });
});

/** Run the checker with one row replaced and report what it found. */
function plant(id: string, change: Partial<OperationRow>, env: Partial<OperationEnv> = {}) {
  const rows = OPERATIONS.map((op) => (op.id === id ? { ...op, ...change } : op));
  return checkOperations(rows, { ...ENV, ...env });
}

describe("each rule sees its own planted defect", () => {
  test("a duplicate id", () => {
    expect(checkOperations([...OPERATIONS, row("me.get")], ENV)).toContain(
      "duplicate operation id: me.get",
    );
  });
  test("a duplicate route", () => {
    const copy = { ...row("me.get"), id: "me.copy" };
    expect(checkOperations([...OPERATIONS, copy], ENV)).toContain(
      "duplicate route: GET /api/v1/me",
    );
  });
  test("a wildcard collision", () => {
    const literal = {
      ...row("harnesses.get"),
      id: "harnesses.fleet",
      path: "/api/v1/harnesses/fleet",
    };
    expect(checkOperations([...OPERATIONS, literal], ENV)).toContain(
      "route collision: GET /api/v1/harnesses/{h} and /api/v1/harnesses/fleet",
    );
  });
  test("a three-segment {ref} colliding with a longer literal path", () => {
    const literal = {
      ...row("decisions.get"),
      id: "decisions.odd",
      path: "/api/v1/decisions/a/b/c",
    };
    expect(checkOperations([...OPERATIONS, literal], ENV)).toContain(
      "route collision: GET /api/v1/decisions/{ref} and /api/v1/decisions/a/b/c",
    );
  });
  test("an undeclared param", () => {
    expect(plant("me.get", { path: "/api/v1/me/{who}" })).toContain(
      "me.get: undeclared param {who}",
    );
  });
  test("an unknown permission", () => {
    expect(plant("me.get", { permission: "h.nope" })).toEqual([
      "me.get: unknown permission h.nope",
    ]);
  });
  test("an unknown qualifier", () => {
    expect(plant("me.get", { qualifiers: ["nope" as never] })).toEqual([
      "me.get: unknown qualifier nope",
    ]);
  });
  test("a GET with a receipt", () => {
    expect(plant("me.get", { receipt: "harness", idempotency: "accepted" })).toContain(
      "me.get: a GET has a receipt",
    );
  });
  test("receipt without idempotency, and the reverse", () => {
    expect(plant("controls.pause", { idempotency: "none" })).toContain(
      "controls.pause: receipt and idempotency disagree",
    );
    expect(plant("me.get", { idempotency: "accepted" })).toContain(
      "me.get: receipt and idempotency disagree",
    );
  });
  test("a non-GET with no receipt and no reason", () => {
    const { noReceiptReason: _, ...rest } = row("auth.session");
    const rows = OPERATIONS.map((op) => (op.id === "auth.session" ? rest : op));
    expect(checkOperations(rows, ENV)).toEqual(["auth.session: no receipt and no reason"]);
  });
  test("a schema id that does not exist", () => {
    expect(plant("me.get", { response: "nope" })).toContain("me.get: no schema nope");
    expect(plant("me.get", { request: "nope" })).toContain("me.get: no schema nope");
  });
  test("a non-strict request", () => {
    const schemas = { ...SCHEMAS, looseBody: z.object({}).passthrough() };
    expect(plant("controls.resume", { request: "looseBody" }, { schemas })).toEqual([
      "controls.resume: request is not strict",
    ]);
  });
  test("a secret field not in the request", () => {
    expect(plant("auth.session", { secretFields: ["code"] })).toEqual([
      "auth.session: secret field code not in request",
    ]);
  });
  test("a modelBound key not in the request, and one that is", () => {
    const none = { none: true, reason: "never reaches a model" } as const;
    expect(plant("runs.create", { modelBound: { story: none } })).toEqual([
      "runs.create: modelBound story not in request",
    ]);
    expect(plant("runs.create", { modelBound: { input: none } })).toEqual([]);
  });
  test("a twin and its reason disagree", () => {
    expect(plant("me.get", { noTwinReason: undefined as never })).toContain(
      "me.get: a twin and its reason disagree",
    );
    expect(plant("harnesses.list", { noTwinReason: "both" })).toEqual([
      "harnesses.list: a twin and its reason disagree",
    ]);
  });
  test("a twin outside the vocabulary", () => {
    expect(plant("harnesses.list", { cliTwin: { argv: ["harness", "scan"] } })).toEqual([
      'harnesses.list: twin verb "harness scan" is not in CLI_VERBS',
    ]);
    expect(plant("harnesses.list", { cliTwin: { argv: ["nope", "list"] } })).toEqual([
      'harnesses.list: twin noun "nope" is not in CLI_VERBS',
    ]);
    expect(plant("harnesses.get", { cliTwin: { argv: ["harness", "show", "{who}"] } })).toEqual([
      "harnesses.get: twin placeholder {who} is not declared",
    ]);
  });
  test("a receipted row with no command kind, and a kind with no row", () => {
    const commandKinds = ENV.commandKinds.filter((kind) => kind.id !== "controls.pause");
    expect(checkOperations(OPERATIONS, { ...ENV, commandKinds })).toEqual([
      "controls.pause: receipted with no command kind",
    ]);
    const extra = { ...(COMMAND_KINDS as Record<string, never>)["controls.pause"], id: "nope" };
    expect(
      checkOperations(OPERATIONS, { ...ENV, commandKinds: [...ENV.commandKinds, extra as never] }),
    ).toEqual(["nope: a kind with no row"]);
  });
  test("a kind the CLI submits first says why it has no row, and only then", () => {
    const pause = (COMMAND_KINDS as Record<string, never>)["controls.pause"];
    const reasoned = { ...(pause as object), id: "nope", noRowReason: "later" };
    expect(
      checkOperations(OPERATIONS, {
        ...ENV,
        commandKinds: [...ENV.commandKinds, reasoned as never],
      }),
    ).toEqual([]);
    const both = ENV.commandKinds.map((kind) =>
      kind.id === "controls.pause" ? { ...kind, noRowReason: "later" } : kind,
    );
    expect(checkOperations(OPERATIONS, { ...ENV, commandKinds: both })).toEqual([
      "controls.pause: a kind with a row gives a reason for having none",
    ]);
  });
  test("a command kind on a row with no receipt", () => {
    const kind = { ...ENV.commandKinds[0], id: "me.get", permission: "authenticated" } as never;
    expect(
      checkOperations(OPERATIONS, { ...ENV, commandKinds: [...ENV.commandKinds, kind] }),
    ).toEqual(["me.get: a command kind with no receipt"]);
  });
  test("a kind whose permission or twin differs from its row", () => {
    const change = (patch: object) =>
      ENV.commandKinds.map((kind) => (kind.id === "controls.drain" ? { ...kind, ...patch } : kind));
    expect(
      checkOperations(OPERATIONS, { ...ENV, commandKinds: change({ permission: "h.deploy" }) }),
    ).toEqual(["controls.drain: kind permission differs"]);
    expect(
      checkOperations(OPERATIONS, { ...ENV, commandKinds: change({ cliTwin: null }) }),
    ).toEqual(["controls.drain: kind twin differs"]);
  });
  test("an external effect on a row that does not require idempotency", () => {
    const commandKinds = ENV.commandKinds.map((kind) =>
      kind.id === "controls.drain" ? { ...kind, effect: "external" as const } : kind,
    );
    expect(checkOperations(OPERATIONS, { ...ENV, commandKinds })).toEqual([
      "controls.drain: an external effect does not require idempotency",
    ]);
  });
  test("issued without seal, and seal without issued", () => {
    expect(plant("auth.signOut", { response: "sessionIssued" })).toEqual([
      "auth.signOut: issued and seal disagree",
    ]);
    expect(plant("auth.refresh", { response: "signedOut" })).toEqual([
      "auth.refresh: issued and seal disagree",
    ]);
  });
});

describe("rows, pinned", () => {
  test("every core row, cell by cell", () => {
    const actual = CORE.map((op) => [
      op.id,
      op.method,
      op.path,
      op.permission,
      op.receipt,
      op.request,
      op.response,
    ]);
    expect(actual).toEqual(CORE_ROWS.map((cells) => [...cells]));
    expect(actual).toHaveLength(70);
  });

  test("each core command kind's permission, written apart from its row", () => {
    const actual = Object.fromEntries(
      CORE_MODULE.commandKinds.map((kind) => [kind.id, kind.permission]),
    );
    expect(actual).toEqual(CORE_KIND_PERMISSIONS);
    expect(Object.keys(actual)).toHaveLength(33);
  });

  test("permissions where the cell is not a member", () => {
    const expected: Readonly<Record<string, string>> = {
      "meta.discover": "public",
      "me.get": "authenticated",
      "refs.resolve": "authenticated",
      "events.fleet": "home.read",
      "events.harness": "h.read",
      "access.scopedTokens.mint": "authenticated",
      "auth.refresh": "authenticated",
      "auth.signOut": "authenticated",
      "auth.challenge": "public",
      "auth.session": "public",
      "auth.exchange": "public",
      "auth.acceptInvite": "public",
      "auth.device.start": "public",
      "auth.device.poll": "public",
      "auth.device.lookup": "authenticated",
      "auth.device.decide": "authenticated",
    };
    for (const [id, permission] of Object.entries(expected)) {
      expect(`${id} ${coreRow(id).permission}`).toBe(`${id} ${permission}`);
    }
    for (const op of CORE) {
      if (op.id.startsWith("access.") && op.id !== "access.scopedTokens.mint") {
        expect(`${op.id} ${op.permission}`).toBe(`${op.id} home.access.manage`);
      }
    }
  });

  test("the reasons a mutating row has no receipt", () => {
    const reasons = CORE.filter((op) => op.method !== "GET" && op.receipt === "none").map((op) => [
      op.id,
      op.noReceiptReason,
    ]);
    expect(reasons).toEqual([
      ["access.revocations.preview", "a preview reads and writes nothing"],
      ["access.scopedTokens.mint", "stateless"],
      ["auth.session", "authentication, not a command"],
      ["auth.exchange", "authentication, not a command"],
      ["auth.refresh", "authentication, not a command"],
      ["auth.signOut", "authentication, not a command"],
      ["auth.device.start", "authentication, not a command"],
      ["auth.device.poll", "authentication, not a command"],
      ["auth.device.lookup", "it reads a pending sign-in request"],
    ]);
  });

  test("workspace receipts", () => {
    expect(CORE.filter((op) => op.receipt === "workspace").map((op) => op.id)).toEqual([
      "access.invites.create",
      "access.grants.create",
      "access.tokens.mint",
      "access.links.create",
      "access.invites.revoke",
      "access.grants.revoke",
      "access.tokens.revoke",
      "access.links.revoke",
      "access.devices.revoke",
      "access.members.remove",
      "auth.acceptInvite",
      "auth.device.decide",
    ]);
    expect(coreRow("runs.create").idempotency).toBe("required-for-services");
  });

  test("qualifiers", () => {
    const withQualifier = (qualifier: string) =>
      CORE.filter((op) => (op.qualifiers as readonly string[]).includes(qualifier))
        .map((op) => op.id)
        .sort();
    const expected: Readonly<Record<string, readonly string[]>> = {
      filtered: ["decisions.list", "events.fleet", "harnesses.list"],
      "content-fields": ["decisions.get", "decisions.list", "runs.events"],
      class: ["decisions.resolve"],
      "maintainer-or-above": ["decisions.supersede"],
      "subject-assert": ["runs.create"],
      "creating-service": ["runs.cancel", "runs.get", "runs.list"],
      "human-only": [
        "deployments.activate",
        "deployments.rollback",
        "rules.create",
        "rules.revoke",
      ],
      self: [
        "access.devices.list",
        "access.devices.revoke",
        "access.links.list",
        "access.links.revoke",
        "access.tokens.list",
        "access.tokens.revoke",
        "auth.device.decide",
        "auth.refresh",
        "auth.signOut",
      ],
      "service-delegation": ["access.scopedTokens.mint"],
      "view-target": ["refs.resolve"],
      "workspace-target": ["commands.get"],
    };
    expect(Object.keys(expected).sort()).toEqual([...QUALIFIERS].sort());
    for (const [qualifier, ids] of Object.entries(expected)) {
      expect(withQualifier(qualifier)).toEqual([...ids]);
    }
  });

  test("streams and secret fields", () => {
    expect(CORE.filter((op) => op.stream === "sse").map((op) => op.id)).toEqual([
      "runs.events",
      "events.fleet",
      "events.harness",
    ]);
    expect(CORE.filter((op) => op.secretFields !== undefined).map((op) => op.id)).toEqual([
      "auth.exchange",
      "auth.acceptInvite",
      "auth.device.poll",
      "auth.device.lookup",
      "auth.device.decide",
    ]);
    expect(coreRow("auth.device.poll").secretFields).toEqual(["pollRef"]);
    expect(coreRow("auth.device.lookup").secretFields).toEqual(["code"]);
    expect(coreRow("auth.device.decide").secretFields).toEqual(["code"]);
    expect(coreRow("auth.exchange").secretFields).toEqual(["code"]);
    expect(coreRow("auth.acceptInvite").secretFields).toEqual(["code", "sessionSecret"]);
  });

  test("modelBound: the run input reaches a model at api on run entry, every other free text never", () => {
    const declared = CORE.filter((op) => op.modelBound !== undefined).map((op) => [
      op.id,
      Object.keys(op.modelBound ?? {}).join(","),
    ]);
    expect(declared).toEqual([
      ["controls.retire", "confirmName,nonce"],
      ["runs.create", "input,from,subject,work"],
      ["decisions.resolve", "expect,note"],
      ["rules.create", "tool,pattern,reason"],
      ["access.scopedTokens.mint", "subject"],
      ["auth.session", "nonce,signature"],
      ["auth.exchange", "code"],
      ["auth.acceptInvite", "code,displayName"],
      ["auth.device.lookup", "code"],
      ["auth.device.decide", "code"],
    ]);
    expect(coreRow("runs.create").modelBound?.["input"]).toEqual({
      origin: "api",
      at: "run-entry",
    });
    // A work item created with the run is stored at api and classified when a tool reads it.
    expect(coreRow("runs.create").modelBound?.["work"]).toEqual({ origin: "api", at: "write" });
    for (const op of CORE) {
      for (const [field, decl] of Object.entries(op.modelBound ?? {})) {
        if (op.id === "runs.create" && (field === "input" || field === "work")) continue;
        expect(`${op.id}.${field}: ${"none" in decl ? decl.none : "bound"}`).toBe(
          `${op.id}.${field}: true`,
        );
      }
    }
  });

  test("twins, every non-null one", () => {
    const twins = CORE.filter((op) => op.cliTwin !== null).map((op) => [
      op.id,
      op.cliTwin?.argv.join(" "),
    ]);
    expect(twins).toEqual([
      ["harnesses.list", "harness list"],
      ["harnesses.get", "harness show {hrn}"],
      ["deployments.list", "deploy list --harness {hrn}"],
      ["deployments.activate", "deploy activate {dep} --harness {hrn}"],
      ["deployments.gates", "deploy gates {dep} --harness {hrn}"],
      ["deployments.prepare", "compile crewhaus.yaml --stage"],
      ["deployments.rollback", "deploy rollback --to {dep} --from {from} --harness {hrn}"],
      ["controls.pause", "daemon pause {hrn}"],
      ["controls.resume", "daemon resume {hrn}"],
      ["controls.drain", "daemon drain {hrn}"],
      ["controls.wake", "daemon wake {hrn} --lane {lane}"],
      ["controls.stop", "daemon stop {hrn}"],
      ["controls.start", "daemon start {hrn}"],
      ["controls.restart", "daemon restart {hrn}"],
      ["controls.disable", "daemon disable {hrn}"],
      ["controls.enable", "daemon enable {hrn}"],
      ["runs.list", "runs list --harness {hrn}"],
      ["runs.get", "runs show {run} --harness {hrn}"],
      ["runs.cancel", "runs cancel {run} --harness {hrn}"],
      ["decisions.get", "approvals show {appr} --dir {dir}"],
      ["decisions.resolve", "approvals {choice} {appr} --dir {dir}"],
      ["decisions.supersede", "approvals supersede {appr} --reason {supersedeReason} --dir {dir}"],
      [
        "decisions.defer",
        "approvals defer {appr} --until {until} --reason {deferReason} --dir {dir}",
      ],
      ["rules.list", "approvals rules --dir {dir}"],
      ["rules.revoke", "approvals revoke {rule} --dir {dir}"],
      ["commands.get", "commands show {cmd}"],
      ["commands.list", "commands list --harness {hrn}"],
      ["access.members.list", "access members"],
      ["access.tokens.list", "access tokens"],
      ["access.invites.revoke", "access revoke {inv}"],
      ["access.grants.revoke", "access revoke {grt}"],
      ["access.tokens.revoke", "access revoke {crd}"],
      ["access.links.revoke", "access unlink {lnk}"],
      ["access.members.remove", "access revoke --member {prn}"],
      ["access.revocations.preview", "access revoke {revocationTarget} --dry-run"],
    ]);
    // A code is a secret and a twin is shown on screen, so approving a device has none.
    for (const id of ["auth.device.lookup", "auth.device.decide"]) {
      expect(coreRow(id).cliTwin).toBeNull();
      expect(coreRow(id).noTwinReason).toContain("crewhaus access approve");
    }
    expect(coreRow("controls.retire").cliTwin).toBeNull();
    expect(coreRow("rules.create").cliTwin).toBeNull();
    expect(coreRow("rules.create").noTwinReason).toContain(
      "crewhaus approvals grant <id> --always",
    );
    expect(coreRow("runs.resume").cliTwin).toBeNull();
    expect(coreRow("runs.resume").noTwinReason).toContain("crewhaus runs resume <run>");
    expect(coreRow("runs.create").cliTwin).toBeNull();
    expect(coreRow("runs.create").noTwinReason).toContain(
      "crewhaus runs create <harness> --input-file <path>",
    );
    expect(coreRow("runs.result").cliTwin).toBeNull();
    expect(coreRow("runs.result").noTwinReason).toContain("crewhaus runs show <run>");
  });

  test("idempotent command kinds", () => {
    const idempotent = CORE_MODULE.commandKinds
      .filter((kind) => kind.idempotent)
      .map((kind) => kind.id)
      .sort();
    expect(idempotent).toEqual(
      [
        "controls.pause",
        "controls.resume",
        "controls.disable",
        "controls.enable",
        "controls.drain",
        "controls.stop",
        "runs.cancel",
        "decisions.resolve",
        "decisions.defer",
        "rules.revoke",
        "access.invites.revoke",
        "access.grants.revoke",
        "access.tokens.revoke",
        "access.links.revoke",
        "access.devices.revoke",
        "access.members.remove",
      ].sort(),
    );
    const receipted = CORE.filter((op) => op.receipt !== "none");
    expect(receipted).toHaveLength(33);
    expect(CORE_MODULE.commandKinds).toHaveLength(33);
    expect(CORE_MODULE.commandKinds.every((kind) => kind.effect === "local")).toBe(true);
  });

  test("request and response bodies", () => {
    expect(coreRow("controls.pause").request).toBe("pauseRequest");
    expect(coreRow("controls.retire").response).toBe("retireResponse");
    expect(coreRow("runs.create").response).toBe("runCreated");
    expect(coreRow("decisions.resolve").response).toBe("decisionResolved");
    expect(coreRow("decisions.supersede").response).toBe("decisionResolved");
    expect(coreRow("decisions.defer").response).toBe("decisionResolved");
    expect(coreRow("decisions.defer").request).toBe("decisionDeferRequest");
    expect(coreRow("auth.device.poll").response).toBe("devicePolled");
    expect(coreRow("auth.exchange").request).toBe("authExchangeRequest");
    expect(coreRow("access.invites.create").response).toBe("inviteIssued");
    expect(coreRow("access.tokens.mint").response).toBe("tokenIssued");
    expect(coreRow("auth.signOut").response).toBe("signedOut");
    const accepted = CORE.filter((op) => op.response === "commandAccepted").length;
    expect(accepted).toBeGreaterThanOrEqual(15);
  });
});

describe("path params", () => {
  test("the set is closed, and every param a row names is in it", () => {
    expect(Object.keys(PATH_PARAMS).sort()).toEqual(
      [
        "cmd",
        "crd",
        "dep",
        "dev",
        "grt",
        "h",
        "inv",
        "lnk",
        "prn",
        "ref",
        "rh",
        "rule",
        "run",
        "psn",
        "pcl",
        "pgr",
        "plugin",
        "action",
        "call",
        "sess",
        "con",
        "src",
        "name",
        "week",
        "chg",
        "criterion",
        "dataset",
        "grader",
        "crs",
        "csrc",
        "q",
        "draft",
        "item",
        "cnv",
      ].sort(),
    );
    expect(isPathParam("nope", ["x"])).toBe(false);
    expect(isPathParam("constructor", ["x"])).toBe(false);
  });

  test("{action}: a step to explain, its kind and its 16-hex span id", () => {
    expect(isPathParam("action", ["tool:0000000000000104"])).toBe(true);
    expect(isPathParam("action", ["turn:abcdef0123456789"])).toBe(true);
    expect(isPathParam("action", [`tool:${"a".repeat(15)}`])).toBe(false);
    expect(isPathParam("action", ["flag:0000000000000104"])).toBe(false);
    expect(isPathParam("action", ["tool:0000000000000104", "x"])).toBe(false);
  });

  test("{call}: a model call's number, or all", () => {
    expect(isPathParam("call", ["1"])).toBe(true);
    expect(isPathParam("call", ["all"])).toBe(true);
    expect(isPathParam("call", ["0"])).toBe(false);
    expect(isPathParam("call", ["12345678"])).toBe(false);
    expect(isPathParam("call", ["1", "2"])).toBe(false);
  });

  test("{sess}: a session id", () => {
    expect(isPathParam("sess", ["sess_0123456789abcdef"])).toBe(true);
    expect(isPathParam("sess", [`sess_${"a".repeat(15)}`])).toBe(false);
    expect(isPathParam("sess", ["sess_0123456789ABCDEF"])).toBe(false);
    expect(isPathParam("sess", ["sess_0123456789abcdef", "x"])).toBe(false);
  });

  test("{h}: a harness id or a slug", () => {
    expect(isPathParam("h", ["hrn_0123456789abcdef"])).toBe(true);
    expect(isPathParam("h", ["support-assistant"])).toBe(true);
    expect(isPathParam("h", ["Support"])).toBe(false);
    expect(isPathParam("h", ["-x"])).toBe(false);
    expect(isPathParam("h", [`a${"b".repeat(64)}`])).toBe(false);
    expect(isPathParam("h", ["a", "b"])).toBe(false);
  });

  test("prefixed params take their own prefix only", () => {
    for (const prefix of [
      "dep",
      "cmd",
      "rule",
      "inv",
      "grt",
      "crd",
      "lnk",
      "dev",
      "cnv",
    ] as const) {
      expect(isPathParam(prefix, [mintId(prefix)])).toBe(true);
      expect(isPathParam(prefix, [mintId("prn")])).toBe(false);
    }
  });

  test("{run}: a canonical run id or a supervisor execution; hex8/base36 still refused", () => {
    expect(isPathParam("run", [mintRunId()])).toBe(true);
    expect(isPathParam("run", ["run_0123456789abcdef"])).toBe(true);
    expect(isPathParam("run", ["run_abcd1234"])).toBe(false);
    expect(isPathParam("run", ["abcd1234"])).toBe(false);
    expect(isPathParam("run", ["k3j9x2m1q8"])).toBe(false);
    expect(isPathParam("run", ["run_0123456789ABCDEF"])).toBe(false);
    expect(isPathParam("run", [mintRunId(), "x"])).toBe(false);
  });

  test("{ref}: three segments, or one bare id, a legacy hex16 included", () => {
    const hrn = "hrn_0123456789abcdef";
    expect(isPathParam("ref", [hrn, "decision", "appr_0123456789abcdef"])).toBe(true);
    expect(isPathParam("ref", ["appr_0123456789abcdef"])).toBe(true);
    expect(isPathParam("ref", ["run_0123456789abcdef"])).toBe(true);
    expect(isPathParam("ref", [mintId("dec")])).toBe(true);
    expect(isPathParam("ref", [hrn, "decision"])).toBe(false);
    expect(isPathParam("ref", ["home", "session", "sess_0123456789abcdef"])).toBe(false);
    expect(isPathParam("ref", ["run_abcd1234"])).toBe(false);
  });
});

describe("Home's own rules for the assistant, and the plan a member confirms", () => {
  const row = (id: string) => {
    const op = OPERATIONS.find((one) => one.id === id);
    if (op === undefined) throw new Error(`no operation ${id}`);
    return [
      `${op.method} ${op.path}`,
      op.permission,
      op.receipt,
      `${op.request} -> ${op.response}`,
      op.qualifiers.join(","),
    ].join(" | ");
  };

  test("two reads for whoever may read Home; the page and both changes for whoever manages it", () => {
    const ids = OPERATIONS.map((op) => op.id).filter((id) => id.startsWith("home.delegations."));
    expect(ids.map(row)).toEqual([
      "GET /api/v1/home/delegations | home.read | none | listQuery -> delegationList | ",
      "GET /api/v1/home/delegations/{rule} | home.read | none | noBody -> delegationDetail | ",
      "POST /api/v1/home/delegations/preview | home.settings.manage | none | homeDelegationPreviewRequest -> delegationPage | ",
      "POST /api/v1/home/delegations | home.settings.manage | workspace | homeDelegationEnableRequest -> delegationAnswer | human-only",
      "POST /api/v1/home/delegations/{rule}/revoke | home.settings.manage | workspace | delegationRevokeRequest -> delegationAnswer | human-only",
    ]);
    // A harness's own rules keep their own rows.
    expect(row("delegations.list")).toBe(
      "GET /api/v1/harnesses/{h}/delegations | h.read | none | listQuery -> delegationList | ",
    );
    expect(COMMAND_KINDS["home.delegations.enable"].idempotent).toBe(false);
    expect(COMMAND_KINDS["home.delegations.revoke"].idempotent).toBe(true);
  });

  test("a confirmed plan is a person's receipted command, never repeated by itself", () => {
    expect(row("assistant.act")).toBe(
      "POST /api/v1/assistant/turns/{cnv}/act | home.assistant.use | workspace | assistantActRequest -> assistantActed | human-only",
    );
    expect(COMMAND_KINDS["assistant.act"].idempotent).toBe(false);
  });
});

describe("a deferral is a receipted command", () => {
  test("its row, its permission, its kind and its twin", () => {
    const defer = coreRow("decisions.defer");
    expect(defer.method).toBe("POST");
    expect(defer.path).toBe("/api/v1/decisions/{ref}/defer");
    expect(defer.permission).toBe("h.decision.resolve");
    expect(defer.receipt).toBe("harness");
    expect(defer.idempotency).toBe("accepted");
    expect(defer.cliTwin?.argv).toEqual([
      "approvals",
      "defer",
      "{appr}",
      "--until",
      "{until}",
      "--reason",
      "{deferReason}",
      "--dir",
      "{dir}",
    ]);
    const kind = COMMAND_KINDS["decisions.defer"];
    expect(kind.permission).toBe("h.decision.resolve");
    expect(kind.idempotent).toBe(true);
    expect(kind.effect).toBe("local");
    expect(kind.cliTwin).toEqual(defer.cliTwin);
  });

  test("its request is strict, takes a reason from the closed list, and carries no expect", () => {
    const schema = SCHEMAS["decisionDeferRequest"] as z.ZodTypeAny;
    expect(schema.safeParse({ until: "2026-12-01T09:00:00Z", reason: "scheduled" }).success).toBe(
      true,
    );
    expect(schema.safeParse({ until: "2026-12-01T09:00:00Z", reason: "because" }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({ until: "2026-12-01T09:00:00Z", reason: "other", expect: "pending" })
        .success,
    ).toBe(false);
  });
});

describe("device sign-in rows", () => {
  test("start and poll are answered before sign-in; lookup and decide need a caller", () => {
    expect(coreRow("auth.device.start").permission).toBe("public");
    expect(coreRow("auth.device.poll").permission).toBe("public");
    expect(coreRow("auth.device.lookup").permission).toBe("authenticated");
    expect(coreRow("auth.device.decide").permission).toBe("authenticated");
    // A code never sits in a path: lookup and decide are POSTs outside the sign-in prefix.
    for (const id of ["auth.device.lookup", "auth.device.decide"]) {
      expect(coreRow(id).method).toBe("POST");
      expect(coreRow(id).path.startsWith("/api/v1/auth/")).toBe(false);
      expect(coreRow(id).path).not.toContain("{");
    }
    expect(coreRow("auth.device.decide").qualifiers).toEqual(["self"]);
    expect(COMMAND_KINDS["auth.device.decide"].idempotent).toBe(false);
  });

  test("the token is sealed to the poll that collects it", () => {
    const poll = SCHEMAS["devicePollRequest"] as z.ZodTypeAny;
    expect(poll.safeParse({ pollRef: "ab".repeat(32) }).success).toBe(false);
    const polled = SCHEMAS["devicePolled"] as z.ZodTypeAny;
    expect(polled.safeParse({ state: "pending" }).success).toBe(true);
    expect(polled.safeParse({ state: "allowed" }).success).toBe(false);
  });
});

describe("the creation area's rows", () => {
  test("specs.schema reads one harness's spec schema, with no receipt and no twin", () => {
    const op = row("specs.schema");
    expect(op).toBeDefined();
    expect([op.method, op.path, op.permission, op.receipt, op.idempotency]).toEqual([
      "GET",
      "/api/v1/harnesses/{h}/spec/schema",
      "h.read",
      "none",
      "none",
    ]);
    expect([op.request, op.response]).toEqual(["noBody", "specSchemaView"]);
    // No CLI command prints a schema, and a twin is never made up.
    expect(op.cliTwin).toBeNull();
    expect(op.noTwinReason).toBe("The CLI has no command for this.");
    expect(op.qualifiers).toEqual([]);
    expect(CREATION_MODULE.area).toBe("creation");
    expect(CREATION_MODULE.operations.map((o) => o.id)).toEqual([
      "specs.schema",
      "connections.list",
      "connections.get",
      "connections.repositories.add",
      "connections.remove",
      "connections.bind",
      "connections.unbind",
      "connections.grant",
      "connections.ungrant",
      "connections.sync",
      "project.discover",
      "project.sources.list",
      "project.sources.get",
      "project.sources.exclude",
      "project.outcomes.list",
      "project.reports.list",
      "project.reports.get",
      "project.usage.get",
      "project.usage.connect",
      "project.usage.disconnect",
      "creation.catalog",
      "creation.list",
      "creation.start",
      "creation.get",
      "creation.sources.add",
      "creation.sources.exclude",
      "creation.uploads.add",
      "creation.discover",
      "creation.reflect",
      "creation.intent.edit",
      "creation.answer",
      "creation.agreement.edit",
      "creation.generate",
      "creation.resume",
      "creation.cancel",
      "creation.cleanup",
      "creation.build",
      "creation.rehearse",
      "creation.gates",
      "creation.activate",
      "creation.corrections.add",
      "rehearsals.list",
      "rehearsals.get",
      "rehearsals.create",
      "specs.get",
      "specs.commit",
      "specs.drafts.list",
      "specs.drafts.get",
    ]);
    // Not one of the core's own rows: the core's pins do not move.
    expect(CORE.some((o) => o.id === "specs.schema")).toBe(false);
  });
});

describe("a scoped read names its act and its object", () => {
  test("a run's result and its event stream are the v1 rows a scoped token reads, each on {run}", () => {
    expect(badScopedOperations(OPERATIONS)).toEqual([]);
    const scoped = OPERATIONS.filter((op) => op.scopedAct !== undefined);
    expect(scoped.map((op) => `${op.id}=${op.scopedAct}`)).toEqual([
      "runs.result=run.result.read",
      "runs.events=run.events.read",
    ]);
    for (const id of ["runs.result", "runs.events"]) {
      const row = OPERATIONS.find((op) => op.id === id) as OperationRow;
      expect(row.ref).toEqual({ kind: "run", param: "run" });
      expect(row.path.includes(`{${row.ref?.param}}`)).toBe(true);
    }
  });

  test("a scoped row that is not a GET, names no object, or names an act not in the list is refused", () => {
    const events = OPERATIONS.find((op) => op.id === "runs.events") as OperationRow;
    expect(badScopedOperations([{ ...events, id: "w", method: "POST" }])).toEqual(["w"]);
    const { ref: _ref, ...noRef } = events;
    expect(badScopedOperations([{ ...noRef, id: "r" }])).toEqual(["r"]);
    expect(badScopedOperations([{ ...events, id: "n", scopedAct: "run.events.write" }])).toEqual([
      "n",
    ]);
    expect(badScopedOperations([{ ...events, id: "ok" }])).toEqual([]);
  });
});
