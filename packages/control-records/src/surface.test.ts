/**
 * What this package may depend on and what its shapes may be called. It must stay safe
 * to import into a compiled daemon: no process, no socket, no package-relative read.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { isCredentialKey } from "@crewhaus/spec-patch";
import { ensureDigestKey, readDigestKey } from "./digest";
import * as api from "./index";
import { acquireMutatingLease } from "./lease";
import { appendClaim, publishClaim } from "./ledger";
import { dropSegmentsBefore } from "./retention";
import { _setRollBytesForTest } from "./segments";
import { controlFile, jsonLine, plant, removeTempDirs, runsLedger, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const SRC = import.meta.dir;
const isTestSource = (name: string): boolean =>
  name.endsWith(".test.ts") || name === "test-helpers.ts";
const SOURCES = readdirSync(SRC)
  .filter((name) => name.endsWith(".ts") && !isTestSource(name))
  .map((name) => ({ name, text: readFileSync(join(SRC, name), "utf8") }));

const NAMED_PACKAGES = new Set([
  "@crewhaus/control-contract",
  "@crewhaus/infra-utils",
  "@crewhaus/tool-safety/fs",
  // The limits on what is read of one file: a module on Node's built-ins alone.
  "@crewhaus/tool-safety/regular-file",
]);
const REFUSED_BUILTINS = new Set([
  "node:child_process",
  "node:worker_threads",
  "node:cluster",
  "node:net",
  "node:tls",
  "node:dgram",
  "node:dns",
  "node:http",
  "node:https",
  "node:http2",
]);
const BUILTINS = new Set(
  builtinModules.map((name) => (name.startsWith("node:") ? name : `node:${name}`)),
);

describe("what the sources import", () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const imports = SOURCES.flatMap(({ name, text }) =>
    transpiler.scan(text).imports.map((found) => ({ from: name, ...found })),
  );

  test("the scan really reads the sources", () => {
    expect(SOURCES.length).toBeGreaterThan(20);
    expect(imports.length).toBeGreaterThan(40);
    expect(imports.some((i) => i.path === "node:fs")).toBe(true);
    expect(imports.some((i) => i.path === "@crewhaus/tool-safety/fs")).toBe(true);
  });

  test("only Node built-ins and the three named packages, and no refused built-in", () => {
    const refused: string[] = [];
    for (const { from, path } of imports) {
      if (path.startsWith("./")) continue;
      const allowed =
        NAMED_PACKAGES.has(path) || (BUILTINS.has(path) && !REFUSED_BUILTINS.has(path));
      if (!allowed) refused.push(`${from}: ${path}`);
    }
    expect(refused).toEqual([]);
  });

  test("the root of tool-safety, which re-exports a spawner, is never imported", () => {
    expect(imports.filter((i) => i.path === "@crewhaus/tool-safety")).toEqual([]);
  });

  test("control-contract's schemas, and with them zod, are never imported", () => {
    expect(imports.filter((i) => i.path.endsWith("/schemas") || i.path === "zod")).toEqual([]);
  });

  test("no dynamic import, no spawn, no worker", () => {
    expect(imports.filter((i) => i.kind === "dynamic-import")).toEqual([]);
    for (const { name, text } of SOURCES) {
      for (const banned of ["Bun.spawn", "new Worker", "import(", "require("]) {
        if (text.includes(banned)) throw new Error(`${name} uses ${banned}`);
      }
    }
  });

  test("no record path is made with a recursive mkdir", () => {
    for (const { name, text } of SOURCES) {
      if (/mkdirSync|recursive: true/.test(text))
        throw new Error(`${name} makes a directory itself`);
    }
  });

  test("no environment variable can reach a reader, the verdict or assertRunnable", () => {
    const hits = SOURCES.filter(({ text }) => text.includes("process.env")).map((s) => s.name);
    expect(hits).toEqual([]);
  });
});

describe("what the package exports", () => {
  test("only the three counting seams leave through the entry point", () => {
    const names = Object.keys(api);
    expect(names.length).toBeGreaterThan(20);
    // Home's read-model and stream tests count the opens a read makes, the digests and
    // event ids a batch makes, and roll a segment; every other seam stays internal.
    expect(names.filter((name) => name.startsWith("_")).sort()).toEqual([
      "_setEventIdTapForTest",
      "_setIoTapForTest",
      "_setRollBytesForTest",
    ]);
  });

  test("composition stays internal", () => {
    expect(Object.keys(api)).not.toContain("composeIntake");
  });

  test("exactly the named surface", () => {
    expect(Object.keys(api).sort()).toEqual(
      [
        "ACTION_DECISION_TTL_MS",
        "CACHE_INDEX_DIR",
        "OPERATOR_WORDS",
        "agreementRevisionsFileOf",
        "appendAgreementRevision",
        "appendAllLocked",
        "CHUNK_BYTES",
        "DEPLOY_QUORUM_TTL_MS",
        "attentionActionsLedger",
        "deployQuorumOf",
        "deployQuorumState",
        "agreementApprovalOf",
        "agreementApprovalState",
        "readAgreementApprovals",
        "readDeployQuorums",
        "RESERVED_INDEX_NAMES",
        "_setIoTapForTest",
        "openRecordFd",
        "readAt",
        "readRecordFile",
        "withControlLock",
        "_setRollBytesForTest",
        "advanceVector",
        "appendFleetChanges",
        "fleetChangesLedger",
        "appendProjectEvents",
        "connectProjectUsage",
        "disconnectProjectUsage",
        "projectEventOf",
        "projectEventsLedger",
        "projectUsageFileAt",
        "projectUsageFileOf",
        "readProjectUsage",
        "recordProjectUsageRead",
        "isProjectionName",
        "keepFleetSegments",
        "positionsAtEnd",
        "projectionRel",
        "homeProjectionRel",
        "readFleetState",
        "readHeartbeat",
        "readIndexRecord",
        "takeNudgeMarkers",
        "writeIndexRecord",
        "writeNudgeMarker",
        "CONSEQUENCES_LABEL",
        "DELEGATION_HOST_LABEL",
        "DELEGATION_TERMS_LABEL",
        "acquireMutatingLease",
        "actionDecisionOf",
        "actionDecisionOverdue",
        "actionDecisionState",
        "append",
        "appendClaim",
        "appendClaimLocked",
        "appendDelegationLog",
        "appendPreparingRun",
        "appendRecord",
        "appendTouchedChildren",
        "appendTouchedFrom",
        "appendTouchedRow",
        "appendCarriedRun",
        "claimedLog",
        "clearWorkspaceBindings",
        "commandsLedgerOf",
        "commitRefOf",
        "createDelegationReader",
        "delegationLogLedger",
        "delegationLogLineOf",
        "delegationRuleOf",
        "delegationsLedger",
        "isDelegationTerms",
        "openActionDecision",
        "openActionDecisionLocked",
        "endedWatches",
        "pauseOfEnd",
        "rollbackPauseOf",
        "openClaims",
        "readActionDecisions",
        "readDelegationLog",
        "readDelegations",
        "refusingGateOf",
        "ruleUses",
        "runMarkFieldsOf",
        "runMayHoldPeople",
        "withDelegationLog",
        "CHANNEL_CONVERSATION_LABEL",
        "CHANNEL_MESSAGE_LABEL",
        "CHANNEL_SENDER_LABEL",
        "newestRunRows",
        "RUN_ROW_PAGE_LINES",
        "RUN_MARK_REFS_MAX",
        "recordRunSensitivity",
        "_setEventIdTapForTest",
        "eventIdOf",
        "lineDigestOf",
        "sourcePathOf",
        "sourcesBehind",
        "positionsAtEndChecked",
        "settleUnstartedRun",
        "assertRunnable",
        "casAppend",
        "casAppendEachLocked",
        "casAppendForLine",
        "casAppendForLineLocked",
        "casAppendLocked",
        "joinRow",
        "keepNewest",
        "takeOut",
        "changeAdoptionOf",
        "changeAdoptionState",
        "controlPaths",
        "createApproverReader",
        "createOperatorReader",
        "createStandingRuleReader",
        "decisionsLedger",
        "defaultLeaseProbe",
        "deploymentsLedger",
        "dropSegmentsBefore",
        "ensureDigestKey",
        "followDigestKey",
        "expireClaim",
        "expireClaimHeldBy",
        "foldStanding",
        "foldStates",
        "harnessLedger",
        "holderProvablyDead",
        "holdsPeopleRecords",
        "mayHaveLostRecords",
        "PEOPLE_MARKER",
        "holdsConnectionGrant",
        "parseProcBtime",
        "parseProcStartTime",
        "parsePsLstart",
        "systemLeaseProbe",
        "intakeRoot",
        "intakeVerdict",
        "listClaims",
        "logComplete",
        "LOCAL_ACTOR_LABEL",
        "PERSONAL_ITEM_LABEL",
        "personalItemDigest",
        "PROPOSAL_TTL_MS",
        "RUN_SUBJECT_LABEL",
        "SEGMENT_UNREADABLE",
        "WORKSPACE_BINDINGS_FILE",
        "keyedDigest",
        "ledgerAppendRefusal",
        "moveRefusal",
        "movedSince",
        "lockProblem",
        "namedFromInside",
        "operatorVerdict",
        "proposalOf",
        "proposalState",
        "publishClaim",
        "publishForLine",
        "readApproverProjection",
        "readChangeAdoptions",
        "readClaim",
        "readDeployments",
        "readDigestKey",
        "readHarnessIdentity",
        "readMutatingLease",
        "readOperatorRecord",
        "readPage",
        "readProposals",
        "readRehearsalEvidence",
        "readRehearsals",
        "readStandingRules",
        "readTail",
        "readTouchedConversation",
        "readTouchedSessions",
        "isOwnRunId",
        "runStartersIn",
        "startedByNothing",
        "starterFilesIn",
        "startsInLog",
        "mayBeMarkedFolder",
        "argvWithoutWords",
        "mintedAt",
        "subAgentsStartedBy",
        "summaryRunsOf",
        "refreshOperatorRecord",
        "registerIntakeRoot",
        "rehearsalOf",
        "rehearsalsLedger",
        "resume",
        "retainedSegments",
        "rotateDigestKey",
        "ruleIsLive",
        "runsLedger",
        "segmentRel",
        "snapshotAt",
        "standingRehearsal",
        "standingRuleOf",
        "standingRulesLedger",
        "storedLocalActor",
        "storedLocalActorNow",
        "subjectRefOf",
        "touchedUndetermined",
        "touchedAnswerOf",
        "isBesideLogs",
        "isGone",
        "isLeftBehind",
        "isSessionFileName",
        "isSessionId",
        "callerLeftOut",
        "conversationsLeftOut",
        "leavesConversation",
        "logMaySayUse",
        "ownFilesLeaveOut",
        "peopleHeldInHarness",
        "sessionFoldersWithin",
        "sessionOfFile",
        "summaryFoldersWithin",
        "REHEARSAL_COPIES_DIR",
        "touchedForLogsIn",
        "touchedInHarness",
        "unregisterIntakeRoot",
        "withLedgerLock",
        "withLedgerLockOrRefusal",
        "withdrawClaimLocked",
        "writeOwedMoves",
        "withMutatingLease",
        "writeHarnessIdentity",
        "writeHeartbeat",
        "writeOperatorRecord",
        "CONNECTION_BINDING_RE",
        "CONNECTION_SUBJECT_LABEL",
        "appendConnection",
        "changeConnections",
        "connectionsTrouble",
        "troubleOf",
        "warnTrouble",
        "connectionsWouldChange",
        "connectionBindingsFileOf",
        "connectionLineFrom",
        "connectionLineProblem",
        "connectionStanding",
        "connectionSubjectDigest",
        "connectionsLedger",
        "foldConnections",
        "projectDirOf",
        "projectSourcesLedger",
        "readConnectionBindings",
        "readConnectionGrants",
        "readHomeInstallationBindings",
        "readSubjects",
        "writeConnectionBindings",
        "writeConnectionGrants",
        "writeHomeInstallationBinding",
        "writeSubjects",
      ].sort(),
    );
  });

  test("every export's docblock names its first consumer", () => {
    const text = SOURCES.map((s) => s.text).join("\n");
    const missing: string[] = [];
    for (const name of Object.keys(api)) {
      const declared = new RegExp(
        `/\\*\\*(?:(?!\\*/)[\\s\\S])*?\\*/\\s*export (?:async )?(?:function|const) ${name}\\b`,
      );
      const block = declared.exec(text)?.[0] ?? "";
      if (!/First consumers?:/.test(block)) missing.push(name);
    }
    expect(missing).toEqual([]);
  });
});

describe("no field name is one the masker would redact", () => {
  function fieldNames(value: unknown, into: Set<string>): void {
    if (Array.isArray(value)) {
      for (const item of value) fieldNames(item, into);
    } else if (typeof value === "object" && value !== null) {
      for (const [key, inner] of Object.entries(value)) {
        into.add(key);
        fieldNames(inner, into);
      }
    }
  }

  test("every shape this package writes or answers", async () => {
    _setRollBytesForTest(1);
    try {
      const root = tempDir();
      const ledger = runsLedger(root);
      const names = new Set<string>();
      const read = (rel: string): unknown =>
        JSON.parse(readFileSync(controlFile(root, rel), "utf8"));
      const claim = publishClaim(ledger, "idem/one", { id: "x" });
      fieldNames(claim, names);
      fieldNames(read("claims/idem/one.json"), names);
      fieldNames(await appendClaim(ledger, { claim: "idem/two", record: { id: "y" } }), names);
      fieldNames(await appendClaim(ledger, { claim: "idem/two", record: { id: "y" } }), names);
      fieldNames(await api.casAppend(ledger, "z", null, { state: "a" }), names);
      fieldNames(await api.casAppend(ledger, "z", "wrong", { state: "a" }), names);
      fieldNames(api.foldStates(ledger), names);
      await dropSegmentsBefore(ledger, 2);
      fieldNames(read("runs/watermark.json"), names);
      fieldNames(api.controlPaths(root), names);
      fieldNames(ledger, names);
      fieldNames(api.readPage(ledger, { limit: 1 }), names);
      const resumed = api.resume(
        { runs: ledger },
        { runs: [{ seg: 1, off: 0, tail: "" }] },
        {
          maxLines: 100,
          maxBytes: 4096,
        },
      );
      fieldNames(resumed, names);
      fieldNames(api.snapshotAt({ runs: ledger }), names);
      fieldNames(api.readTail(root, "missing", { maxLines: 1, maxBytes: 1 }), names);

      const held = await acquireMutatingLease(
        root,
        { head: "cli", kind: "eval" },
        {
          probe: { isAlive: () => true, startTimeMs: () => 1 },
        },
      );
      fieldNames(read("leases/mutating.json"), names);
      fieldNames(held, names);
      fieldNames(
        await acquireMutatingLease(root, { head: "cli", kind: "eval" }, { waitMs: 0 }),
        names,
      );
      fieldNames(api.readMutatingLease(root), names);

      await ensureDigestKey(root);
      fieldNames(await readDigestKey(root), names);

      plant(
        controlFile(root, "operator.json"),
        jsonLine({
          v: 1,
          rev: 1,
          desired: "running",
          intake: { paused: true, since: "s", by: "b", reason: "r", notice: "n", cmd: "c" },
          deployment: { disabled: true, since: "s", by: "b", reason: "r", cmd: "c" },
        }),
      );
      const operator = api.createOperatorReader()(root);
      fieldNames(operator, names);
      fieldNames(api.operatorVerdict(operator), names);
      const closed = api.intakeVerdict(root, { read: api.createOperatorReader() });
      fieldNames(closed, names);
      fieldNames(
        api.assertRunnable(root, { mode: "run", read: api.createOperatorReader() }),
        names,
      );

      plant(controlFile(root, "approvers.json"), "not a projection");
      fieldNames(api.createApproverReader()(root), names);

      plant(controlFile(root, "operator.json"), "torn");
      fieldNames(api.intakeVerdict(root, { read: api.createOperatorReader() }), names);

      const beat = {
        v: 1,
        pid: 1,
        at: "2026-11-12T00:00:00.000Z",
        operatorRev: 1,
        paused: false,
        disabled: false,
        operatorUnreadable: false,
        activeRuns: 0,
        runLedger: true,
      } as const;
      fieldNames(api.writeHeartbeat(root, beat), names);
      fieldNames(
        JSON.parse(readFileSync(join(root, api.controlPaths(root).heartbeatFile), "utf8")),
        names,
      );
      plant(join(root, "a-file"), "not a directory");
      const refused = api.writeHeartbeat(join(root, "a-file"), beat);
      expect(refused.ok).toBe(false);
      fieldNames(refused, names);
      fieldNames(api.readHeartbeat(root), names);

      const hangar = tempDir();
      fieldNames(await api.appendFleetChanges(hangar, [{ type: "harness.paused" }]), names);
      fieldNames(api.readFleetState(hangar), names);
      fieldNames(
        api.resume({ runs: api.fleetChangesLedger(hangar) }, undefined, {
          maxLines: 10,
          maxBytes: 4096,
        }),
        names,
      );
      fieldNames(api.writeNudgeMarker(hangar, "overview", "hrn_0123456789abcdef"), names);
      fieldNames(api.takeNudgeMarkers(hangar, ["overview"]), names);

      // Each expected name is really in the walk, so the assertion below can fail.
      for (const name of [
        "digestKeyFile",
        "hmac",
        "leaseRef",
        "startedAt",
        "notice",
        "detail",
        "reasons",
        "snapshotAt",
        "tail",
        "lock",
        "claims",
        "heartbeatFile",
        "operatorRev",
        "operatorUnreadable",
        "activeRuns",
        "runLedger",
        "exitName",
        "epoch",
        "seq",
        "after",
      ]) {
        expect(names.has(name)).toBe(true);
      }
      expect(names.size).toBeGreaterThan(40);
      expect([...names].filter((name) => isCredentialKey(name))).toEqual([]);
    } finally {
      _setRollBytesForTest(undefined);
    }
  });

  test("the check itself recognises the names it must refuse", () => {
    expect(isCredentialKey("digestKey")).toBe(true);
    expect(isCredentialKey("leaseToken")).toBe(true);
  });
});
