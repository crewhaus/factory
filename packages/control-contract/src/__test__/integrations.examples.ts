/** One minimal valid value per integrations schema. */
import { RECEIPT } from "./schema-examples.js";

const HRN = "hrn_0123456789abcdef";
const CON = "con_01hzx3k8m2v7q9w4r6t1y5z0ab";
const CMD = "cmd_01hzx3k8m2v7q9w4r6t1y5z0ab";

const SET = {
  harnesses: [HRN],
  panes: ["board"],
  events: ["run"],
  reads: ["run.lifecycle"],
  net: ["https://api.example.com"],
  tools: ["Read"],
} as const;

export const EXAMPLES = {
  pluginGrantRequest: { ...SET, expect: 1 },
  pluginReview: {
    plugin: "notes-pane",
    version: "1.0.0",
    entrypointDigest: "a".repeat(64),
    signed: true,
    crewhausRange: "^0.9.0",
    state: "allowed",
    legacy: false,
    asks: SET,
    granted: SET,
    served: SET,
    gen: 1,
    envNames: ["NOTES_API_KEY"],
    verb: "crewhaus plugins grants notes-pane",
  },
  githubAppStartRequest: {
    account: "organization",
    org: "acme",
    access: "propose",
    issuesWrite: false,
  },
  githubAppStartAnswer: {
    receipt: RECEIPT,
    connection: CON,
    formUrl: `/oauth/github/form/${"0a".repeat(24)}`,
  },
  githubUrlAnswer: {
    receipt: RECEIPT,
    url: `/oauth/github/go/${"0a".repeat(24)}`,
  },
  githubReplaceKeyRequest: { privateKey: "pem text" },
  githubDisconnectRequest: { confirmName: "CrewHaus for acme" },
  githubLinkStartRequest: { app: CON },
  githubStatusQuery: { flow: CMD },
  githubStatus: {
    present: true,
    note: null,
    verb: null,
    store: "keychain",
    apps: [
      {
        connection: CON,
        state: "connected",
        name: "CrewHaus for acme",
        host: "github.com",
        account: "acme",
        accountType: "organization",
        access: "propose",
        issuesWrite: false,
        updates: "polling",
        configured: { pem: true, webhook: true, client: true },
        settingsUrl: "https://github.com/organizations/acme/settings/apps/crewhaus-for-acme",
        uninstalled: false,
        recording: false,
        installations: [
          {
            connection: CON,
            state: "connected",
            account: "acme",
            selection: "selected",
            repositories: 3,
            permissions: { contents: "write", metadata: "read" },
            lacks: ["pull_requests:write"],
            settingsUrl: "https://github.com/organizations/acme/settings/installations/7",
          },
        ],
      },
    ],
    bound: [
      {
        harness: HRN,
        binding: "app",
        repo: "acme/app",
        leaseUntil: "2026-12-09T14:32:00.000Z",
        why: null,
        note: null,
        verb: null,
      },
    ],
    truncated: false,
    address: {
      url: "https://hooks.example.test",
      checkedAt: "2026-12-09T14:30:00.000Z",
      reached: true,
    },
    flow: {
      ref: CMD,
      outcome: "installed",
      connection: CON,
      heading: "GitHub is connected",
      next: "Your harnesses can be given the repositories you chose.",
    },
  },
};
