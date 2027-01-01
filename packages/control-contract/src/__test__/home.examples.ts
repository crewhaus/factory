/** One minimal valid value per home schema. */
import { RECEIPT } from "./schema-examples";

export const EXAMPLES = {
  exportFormatQuery: { format: "csv" },
  specExport: {
    filename: "support-crewhaus.yaml",
    contentType: "application/yaml",
    text: "# Exported from Home.\nname: support\n",
    note: null,
  },
  evalResultsExport: {
    filename: "run_0123456789abcdef.csv",
    contentType: "text/csv",
    format: "csv",
    runId: "run_0123456789abcdef",
    text: "runId,sampleId\n",
    rows: 0,
    masked: true,
  },
  harnessExportAccepted: {
    receipt: RECEIPT,
    path: "/home/sam/.crewhaus/hangar/exports/hrn_0123456789abcdef/01J.tar.gz",
    command: "cd '/srv/support' && crewhaus state backup --out '/x.tar.gz'",
    job: { jobId: "job_1", state: "pending" },
  },
  harnessExportList: {
    exports: [{ name: "01J.tar.gz", bytes: 10, at: "2026-11-18T00:00:00.000Z" }],
    note: "kept on Home's computer",
  },
  homeStatus: {
    host: { name: "studio", loopback: true, reachedBy: "loopback" },
    version: "0.9.0",
    service: { installed: "unknown" },
    counts: { harnesses: 1, needsYou: 0 },
    asOf: "2026-11-18T00:00:00.000Z",
  },
  homeSpend: {
    rows: [
      {
        harness: "hrn_0123456789abcdef",
        name: "support",
        present: false,
        why: "no_period",
        note: "No spending limit for a period.",
        verb: "crewhaus budget show --harness hrn_0123456789abcdef",
      },
    ],
    totals: {
      harnesses: 0,
      capUsdMicros: 0,
      spentUsdMicros: 0,
      reservedUsdMicros: 0,
      unknownCalls: 0,
    },
    asOf: "2026-11-18T00:00:00.000Z",
  },
  harnessAccess: {
    harness: "hrn_0123456789abcdef",
    members: [
      {
        principal: "prn_01jc0000000000000000000001",
        name: "Sam",
        kind: "member",
        grants: [{ role: "operator", scope: "harness" }],
      },
    ],
    note: "People who can work on this harness.",
  },
  assistantStatus: {
    state: "on",
    provider: "anthropic",
    model: "claude-sonnet-5",
    caps: { dailyCapUsd: 1, dailyCapAnswers: 20 },
    usedToday: { costUsdMicros: 12_000, unpricedAnswers: 0 },
    mayAsk: true,
    actsReleased: false,
    note: "Ask about what you're looking at.",
  },
  assistantAskRequest: { question: "Why did it stop?", about: "home/harness/hrn_0123456789abcdef" },
  assistantAnswer: {
    conversation: "cnv_01jc0000000000000000000001",
    turn: 1,
    kind: "suggestion",
    text: "It stopped because its last run failed.",
    used: [
      {
        ref: "home/harness/hrn_0123456789abcdef",
        operation: "harnesses.health",
        label: "the harness's health",
      },
    ],
    withheld: [{ operation: "runs.list", reason: "people" }],
    warned: 0,
    suggestions: [
      {
        operation: "controls.pause",
        params: { h: "hrn_0123456789abcdef" },
        body: {},
        title: "Pause new work",
        consequence: "support-bot starts nothing new until someone resumes it.",
        details: [{ label: "Harness", text: "support-bot" }],
        rung: "confirm",
        twin: "crewhaus daemon pause hrn_0123456789abcdef",
        mayRun: false,
        needs: "operator",
        reason: "Its runs keep failing.",
      },
    ],
    dropped: 0,
    plan: {
      plan: 1,
      planDigest: "a".repeat(64),
      rule: "rule_01jc0000000000000000000001",
      revision: 1,
      operations: [
        {
          operation: "controls.pause",
          title: "Pause new work",
          consequence: "support-bot starts nothing new until someone resumes it.",
          details: [{ label: "Harness", text: "support-bot" }],
          twin: "crewhaus daemon pause hrn_0123456789abcdef",
        },
      ],
      cannot: [{ title: "Retry this run", needs: "maintainer" }],
    },
    usage: { in: 1200, out: 80, costUsdMicros: null, model: "m", provider: "anthropic" },
    usedToday: { costUsdMicros: 0, unpricedAnswers: 1 },
  },
  assistantSettingsRequest: { enabled: true, provider: "anthropic", dailyCapUsd: 1 },
  assistantActRequest: { plan: 1, planDigest: "a".repeat(64) },
  assistantActed: {
    receipt: RECEIPT,
    operations: [
      { operation: "controls.pause", title: "Pause new work", state: "done", cmd: RECEIPT.id },
      { operation: "controls.drain", title: "Finish current work, then stop", state: "not-run" },
    ],
  },
};
