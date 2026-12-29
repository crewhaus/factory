/**
 * How often one pass of Home opens a harness's records: as often for thirty entries as for
 * three. An entry that reads a record again costs a pass the whole record, and the record grows
 * with its entries.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import {
  type Ledger,
  _setIoTapForTest,
  append,
  casAppend,
  decisionsLedger,
  deploymentsLedger,
  readActionDecisions,
  readStandingRules,
  runsLedger,
  segmentRel,
  standingRulesLedger,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import { settingsFilePath } from "@crewhaus/permission-engine";
import { publishLedger, workLedger } from "@crewhaus/tool-work/work-items";
import { writeBindings } from "@crewhaus/tool-work/workspace";
import { readWorkspaces, workspacesLedger } from "../../tool-work/src/work-items/delivery";
import { SPEC_HASH, bindActiveBuild } from "../../tool-work/src/workspace/test-helpers";
import { raiseMergeDecisions } from "./merges";
import { retryOnceCandidates } from "./recovery";
import { endExpiredRules } from "./rules";
import { NOW, removeTempDirs, tempDir } from "./test-helpers";
import { closeFinishedWorkspaces } from "./workspaces";

afterEach(() => {
  _setIoTapForTest(undefined);
  removeTempDirs();
});

const HRN = "hrn_0123456789abcdef";
const iso = (ms: number): string => new Date(ms).toISOString();
const each = <T>(n: number, row: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => row(i));

/** Write a ledger's first segment. */
function plant(harness: string, ledger: Ledger, rows: readonly object[]): void {
  const file = join(harness, segmentRel(ledger.records, 1));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

/**
 * How often `run` opens each record and reads more than its last byte, which every append does.
 * A claim is a small file of its own, and is left out.
 */
async function opensOf(run: () => unknown): Promise<Record<string, number>> {
  const opens: Record<string, number> = {};
  let opened = "";
  _setIoTapForTest({
    open: (given) => {
      opened = given.endsWith(".jsonl") ? given : "";
    },
    read: (_at, bytes) => {
      if (opened !== "" && bytes > 1) opens[opened] = (opens[opened] ?? 0) + 1;
      opened = "";
    },
  });
  try {
    await run();
  } finally {
    _setIoTapForTest(undefined);
  }
  return Object.fromEntries(Object.entries(opens).sort());
}

/** A pass over a harness with `n` entries; what it opened. */
type Pass = (n: number) => Promise<Record<string, number>>;

const item = (wi: string, state = "open") => ({
  id: wi,
  event: "opened",
  state,
  rev: 1,
  kind: "task",
  at: iso(NOW),
  by: "x",
  via: "cli",
});
const workspace = (wi: string) => ({
  v: 1,
  id: wi,
  event: "opened",
  state: "open",
  binding: "app",
  branch: `work/${wi}`,
  headSha: "a".repeat(40),
  at: iso(NOW),
  by: "x",
  via: "cli",
});

const published = (wi: string) => ({
  v: 1,
  id: `${wi}:1`,
  wi,
  attempt: 1,
  at: iso(NOW),
  by: "x",
  via: "cli",
  branch: `work/${wi}`,
  headSha: "a".repeat(40),
});
const BINDINGS = {
  v: 1,
  repositories: [
    {
      name: "app",
      host: "github",
      repo: "acme/app",
      base: "main",
      branchPrefix: "crewhaus/",
      checks: [],
      checkTimeoutMs: 20_000,
      server: { api: "https://api.github.com", git: "https://github.com" },
      pullRequests: {
        draft: false,
        maxFiles: 20,
        maxLines: 800,
        revalidate: "rebase",
        require: ["acceptance"],
      },
    },
  ],
  tokenEnv: "APP_TOKEN",
};

/** A harness with `n` published items under an agreement, each with one merge decision. */
async function mergesOf(n: number, decided?: object) {
  const harness = tempDir();
  writeHarnessIdentity(harness, { id: HRN, slug: "steward" });
  const deployed = {
    id: mintId("dep", { now: NOW }),
    harness: HRN,
    artifact: {
      digest: "d".repeat(64),
      specHash: SPEC_HASH,
      shape: "cli",
      entry: "dist/agent.ts",
    },
    policyRevision: `sha256:${"1".repeat(64)}`,
    delegation: {
      maxDays: 30,
      merge: {
        repositories: ["app"],
        method: "squash",
        maxFiles: 20,
        maxLines: 800,
        mayChange: ["src/**/*.ts"],
        protectedPaths: [".github/**", "CODEOWNERS", ".crewhaus/**"],
        heldOutChecks: [],
        watchMs: 86_400_000,
      },
    },
  };
  const deployments = deploymentsLedger(harness);
  await casAppend(deployments, deployed.id, null, { ...deployed, state: "prepared" });
  await casAppend(deployments, deployed.id, "prepared", { ...deployed, state: "active" });
  writeBindings(harness, { ...BINDINGS, specHash: SPEC_HASH } as never);
  const ids = each(n, (i) => mintId("wi", { now: NOW + i }));
  plant(harness, workspacesLedger(harness), ids.map(workspace));
  // Published, and not judged yet: nothing is asked of the code host.
  plant(harness, publishLedger(harness), [
    ...ids.map((wi) => ({ ...published(wi), state: "started" })),
    ...ids.map((wi) => ({ ...published(wi), state: "pushed" })),
    ...ids.map((wi, i) => ({ ...published(wi), state: "done", pr: i + 1 })),
  ]);
  const pending = ids.map((wi, i) => ({
    id: mintId("dec", { now: NOW + i }),
    kind: "merge",
    actionClass: "ship",
    state: "pending",
    createdAt: iso(NOW),
    expiresAt: iso(NOW + 86_400_000),
    requiredClass: "maintainer",
    proposedBy: "sys:outcomes",
    subject: { ref: `${HRN}/work/${wi}`, revision: `sha256:${"2".repeat(64)}` },
  }));
  plant(harness, decisionsLedger(harness), [
    ...pending,
    ...(decided === undefined ? [] : pending.map((row) => ({ ...row, ...decided }))),
  ]);
  const asked = readActionDecisions(harness);
  expect(asked.state === "present" ? asked.rows.length : asked.state).toBe(n);
  return { harness, ids, decisions: pending };
}

const PASSES: Readonly<Record<string, Pass>> = {
  "closing the workspaces of closed work": async (n) => {
    const harness = tempDir();
    const ids = each(n, (i) => mintId("wi", { now: NOW + i }));
    plant(
      harness,
      workLedger(harness),
      ids.map((wi) => item(wi)),
    );
    plant(harness, workspacesLedger(harness), ids.map(workspace));
    return opensOf(async () => {
      expect(await closeFinishedWorkspaces(harness)).toEqual({ closed: 0 });
    });
  },

  "finding the runs to retry once": async (n) => {
    const harness = tempDir();
    const ids = each(n, (i) => mintRunId({ now: NOW + i }));
    const asked = { onInterrupt: "retry-once", by: "sys:test", trigger: { kind: "api" } };
    plant(harness, runsLedger(harness), [
      // A run's newest queued row is the one that counts.
      ...ids.map((id) => ({ id, state: "queued", at: iso(NOW), ...asked, onInterrupt: "fail" })),
      ...ids.map((id) => ({ id, state: "queued", at: iso(NOW), ...asked })),
      ...ids.map((id) => ({ id, state: "interrupted", at: iso(NOW) })),
    ]);
    return opensOf(() => {
      expect(
        retryOnceCandidates(harness)
          .map((c) => c.runId)
          .sort(),
      ).toEqual([...ids].sort());
    });
  },

  "ending the rules past their end": async (n) => {
    const harness = tempDir();
    const rule = (i: number, expiresAt: number) => ({
      id: mintId("rule", { now: NOW + i }),
      kind: "allow",
      tool: "Write",
      pattern: `Write(out-${i}.txt)`,
      createdBy: `local:#${"a".repeat(64)}`,
      reason: "approval",
      createdAt: iso(NOW),
      expiresAt: iso(expiresAt),
      state: "active",
    });
    const ended = each(n, (i) => rule(i, NOW + 1));
    // Two rules of one pattern: the live one keeps its entry in the settings.
    const live = { ...rule(n, NOW + 9_999), pattern: "Write(out-0.txt)" };
    plant(harness, standingRulesLedger(harness), [...ended, live]);
    const settings = settingsFilePath(harness);
    const patterns = ended.map(({ pattern }) => pattern);
    const mine = { type: "alwaysAllow", pattern: "Read" };
    writeFileSync(
      settings,
      JSON.stringify({
        permissions: {
          rules: [mine, ...patterns.map((p) => ({ type: "alwaysAllow", pattern: p }))],
        },
      }),
    );
    const parse = spyOn(JSON, "parse");
    let settingsRead = 0;
    const opens = await opensOf(async () => {
      try {
        expect(await endExpiredRules(harness, NOW + 5_000)).toBe(n);
        settingsRead = parse.mock.calls.filter(([text]) => text.includes("alwaysAllow")).length;
      } finally {
        parse.mockRestore();
      }
    });
    const read = readStandingRules(harness);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.map((row) => row.state)).toEqual([...ended.map(() => "expired"), "active"]);
    expect(JSON.parse(readFileSync(settings, "utf8")).permissions.rules).toEqual([
      mine,
      { type: "alwaysAllow", pattern: "Write(out-0.txt)" },
    ]);
    return { ...opens, settings: settingsRead };
  },

  "raising the merges that may be asked for": async (n) => {
    const { harness } = await mergesOf(n);
    return opensOf(async () => {
      const submit = () => Promise.reject(new Error("nothing was granted"));
      expect(
        await raiseMergeDecisions(harness, { now: () => NOW, submit: submit as never }),
      ).toEqual({ raised: 0, superseded: 0, submitted: 0 });
    });
  },
};

describe("one pass opens each record as often for thirty entries as for three", () => {
  for (const [name, pass] of Object.entries(PASSES)) {
    test(name, async () => {
      const few = await pass(3);
      expect(Object.keys(few).length).toBeGreaterThan(0);
      expect(await pass(30)).toEqual(few);
    }, 20_000);
  }
});

test("a worktree stays open when its item was opened again while the one before it was closed", async () => {
  const harness = tempDir();
  await bindActiveBuild(harness, BINDINGS as never);
  const ids = each(2, (i) => mintId("wi", { now: NOW + i }));
  plant(
    harness,
    workLedger(harness),
    ids.flatMap((wi) => [item(wi), { ...item(wi, "closed"), event: "closed", outcome: "done" }]),
  );
  plant(harness, workspacesLedger(harness), ids.map(workspace));
  let asked = 0;
  const now = () => {
    asked += 1;
    // The engine is at work on the first one.
    if (asked === 1) {
      const row = { ...item(ids[1] as string), event: "reopened", rev: 2, at: iso(NOW + 1) };
      expect(append(workLedger(harness), row).ok).toBe(true);
    }
    return NOW;
  };
  await closeFinishedWorkspaces(harness, { now });
  expect(asked).toBeGreaterThan(0);
  const states = ids.map((wi) => readWorkspaces(harness).get(wi)?.state);
  expect(states).toEqual(["closed", "open"]);
});

test("raising the merges reads the records again after anything it waited for", async () => {
  const granted = {
    state: "granted",
    decision: "grant",
    decidedAt: iso(NOW),
    decidedByPrincipal: `local:#${"a".repeat(64)}`,
  };
  const { harness, ids, decisions } = await mergesOf(3, granted);
  const asked: string[] = [];
  const submit = async ({ target }: { target: string }) => {
    asked.push(target);
    // Meanwhile the second item is published again, and the third one's grant is spent.
    const again = { ...published(ids[1] as string), id: `${ids[1]}:2`, attempt: 2 };
    append(publishLedger(harness), { ...again, state: "started" });
    const spent = { ...granted, state: "consumed", consumedAt: iso(NOW) };
    append(decisionsLedger(harness), { ...decisions[2], ...spent } as never);
    return { ok: true, replayed: false };
  };
  await raiseMergeDecisions(harness, { now: () => NOW, submit: submit as never });
  expect(asked).toEqual([`${HRN}/decision/${decisions[0]?.id}`]);
});
