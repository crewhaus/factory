/**
 * Delegated merges end to end: a harness publishes a pull request to a fake GitHub with a
 * real git server half, the outcome sync raises its merge decision, and an owner's rule (or
 * a person) merges it through the publish engine's own seam, under every held-out gate,
 * with the base's checks watched afterwards and a revert when they fail.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DelegationTermsRequest, mintId } from "@crewhaus/control-contract";
import {
  appendDelegationLog,
  casAppend,
  clearWorkspaceBindings,
  deploymentsLedger,
  openActionDecision,
  readActionDecisions,
  readDelegationLog,
  readDelegations,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import { foldReadOnly } from "@crewhaus/session-store";
import { readWorkspaces } from "@crewhaus/tool-work/work-items";
import { writeBindings } from "../../tool-work/src/workspace/bindings";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import {
  type Bench,
  HARNESS,
  REPO,
  TOKEN_VARIABLE,
  bench,
  hostRunner,
} from "../../tool-work/src/workspace/test-helpers";
import { AREA_RUNTIMES } from "./areas";
import type { DecisionActor } from "./decisions";
import type { DelegationHarness } from "./delegations";
import type { AreaRuntime } from "./executor";
import { commandsLedgerOf } from "./ledgers";
import { type MergeDeps, createMergeAction, mergeRevisionOf, raiseMergeDecisions } from "./merges";
import { IDENTITY, park, plantReceipt, removeTempDirs, rig } from "./test-helpers";
import { workspaceCommands } from "./workspaces";

const SLOW = 90_000; // real git children, a loopback host and every gate

const HRN = "hrn_0123456789abcdef";
const POLICY = `sha256:${"1".repeat(64)}`;
const OWNER_LOCAL: DecisionActor = { kind: "local", identity: IDENTITY };

const benches: Bench[] = [];
afterEach(async () => {
  for (const b of benches.splice(0)) await b.stop();
  removeTempDirs();
});

const BUILTIN = [
  ".github/**",
  ".gitlab/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  ".buildkite/**",
  "CODEOWNERS",
  "**/CODEOWNERS",
  ".crewhaus/**",
  "crewhaus.yaml",
  "crewhaus.yml",
];

/** The shipped areas with the runtime area's merge action built over the test's ports. */
function withMerge(deps: MergeDeps): AreaRuntime[] {
  const m = createMergeAction(deps);
  return AREA_RUNTIMES.map((area) =>
    area.area !== "runtime"
      ? area
      : {
          ...area,
          executors: { ...area.executors, ...m.executors },
          reconcilers: { ...area.reconcilers, ...m.reconcilers },
          delegatedActions: [m.action],
        },
  );
}

type Steward = Awaited<ReturnType<typeof steward>>;

/**
 * A steward harness that published one pull request: its bindings open them ready for
 * review, its active deployment lets a rule merge into `app`, and the head's checks pass.
 */
async function steward(
  over: {
    readonly heldOut?: readonly (readonly string[])[];
    readonly checks?: readonly (readonly string[])[];
    readonly ceiling?: Record<string, unknown> | null;
    readonly change?: Readonly<Record<string, string>>;
    /** The head's check runs; one success by default. */
    readonly headChecks?: readonly { status: string; conclusion?: string }[];
    readonly checkRunner?: null;
    readonly draft?: boolean;
  } = {},
) {
  const b = await bench();
  benches.push(b);
  b.bindings = {
    ...b.bindings,
    repositories: [
      b.binding({
        checks: (over.checks ?? [["true"]]).map((argv) => [...argv]),
        pullRequests: { draft: over.draft === true } as never,
      }),
    ],
  };
  writeBindings(b.dir, b.bindings);
  writeFileSync(join(b.dir, ".env"), `${TOKEN_VARIABLE}=${b.token}\n`, { mode: 0o600 });
  writeHarnessIdentity(b.dir, { id: HRN, slug: "codebase-steward" });
  const runs: { argv: readonly string[]; worktree: string }[] = [];
  const deps: MergeDeps = {
    now: () => Date.now(),
    engine: {
      env: b.env,
      checkRunner: over.checkRunner === null ? null : hostRunner(runs as never),
    },
    sleep: async () => undefined,
  };
  const r = rig({ harness: b.dir, areas: withMerge(deps) });
  r.clock.now = Date.now();
  const merge = {
    repositories: ["app"],
    method: "squash",
    maxFiles: 20,
    maxLines: 800,
    protectedPaths: BUILTIN,
    heldOutChecks: (over.heldOut ?? [["true"]]).map((argv) => [...argv]),
    watchMs: 86_400_000,
  };
  const ceiling = over.ceiling === undefined ? { maxDays: 30, merge } : over.ceiling;
  await activate(b.dir, ceiling);
  const engine = b.engine({ bindings: () => b.bindings });
  const wi = await b.item();
  const opened = await engine.open(wi, { actor: HARNESS });
  if (!opened.ok) throw new Error(opened.message);
  for (const [path, text] of Object.entries(
    over.change ?? { "src/dates.ts": "export const parse = 2;\n" },
  )) {
    b.write(opened.worktree, path, text);
  }
  const published = await b.publish(engine, wi);
  if (!published.ok || published.state !== "done") {
    throw new Error(`publish: ${JSON.stringify(published)}`);
  }
  const pr = published.pr as number;
  const head = (b.fake.pullOf(REPO, pr)?.["head"] as { sha: string }).sha;
  for (const run of over.headChecks ?? [{ status: "completed", conclusion: "success" }]) {
    b.fake.addCheckRun(REPO, head, run);
  }
  const harness: DelegationHarness = { dir: b.dir, id: HRN, name: "codebase-steward" };
  const raise = () => raiseMergeDecisions(b.dir, { ...deps, submit: r.service.commands.submit });
  return { b, r, deps, wi, pr, head, harness, runs, raise };
}

let deployed = 0;
async function activate(dir: string, ceiling: Record<string, unknown> | null): Promise<void> {
  deployed += 1;
  const id = mintId("dep", { now: Date.now() + deployed });
  const row = {
    id,
    harness: HRN,
    artifact: { digest: "d".repeat(64), shape: "cli", entry: "dist/agent.ts" },
    policyRevision: POLICY,
    ...(ceiling !== null ? { delegation: ceiling } : {}),
  };
  await casAppend(deploymentsLedger(dir), id, null, { ...row, state: "prepared" });
  await casAppend(deploymentsLedger(dir), id, "prepared", {
    ...row,
    state: "active",
    activatedAt: new Date().toISOString(),
  });
}

/** Turn a merge rule on as the local owner: the first try learns the page's digest. */
async function enable(t: Steward, terms: DelegationTermsRequest = {}) {
  const request = {
    action: "merge" as const,
    terms,
    confirm: "codebase-steward",
    actor: OWNER_LOCAL,
  };
  const first = await t.r.service.delegations.enable(t.harness, {
    ...request,
    consequencesDigest: "0".repeat(64),
    cmd: mintId("cmd"),
  });
  if (first.ok || first.code !== "precondition-failed") return first;
  return t.r.service.delegations.enable(t.harness, {
    ...request,
    consequencesDigest: first.page?.consequencesDigest as string,
    cmd: mintId("cmd"),
  });
}

const merges = (t: Steward) =>
  t.b.fake.requests().filter((r) => r.startsWith("PUT ") && r.endsWith("/merge"));
const mergeRows = (dir: string) => {
  const read = readActionDecisions(dir);
  return read.state === "present" ? read.rows.filter((r) => r.kind === "merge") : [];
};
const events = (dir: string) => {
  const read = readDelegationLog(dir);
  return read.state === "present" ? read.lines.map((l) => l.event) : [];
};
const apply = (t: Steward) =>
  t.r.service.delegations.apply(t.harness, { appliedBy: "sys:scheduler" });

describe("the delegated merge path", () => {
  test(
    "all gates pass: exactly one merge at the head, the item closes merged, the watch opens",
    async () => {
      const t = await steward();
      const rule = await enable(t);
      expect(rule.ok).toBe(true);
      const raised = await t.raise();
      expect(raised.raised).toBe(1);
      const [row] = mergeRows(t.b.dir);
      expect(row).toMatchObject({ kind: "merge", actionClass: "ship", state: "pending" });
      const tip = t.b.fake.branchSha(REPO, "main") as string;
      expect(row?.subject).toEqual({
        ref: `${HRN}/work/${t.wi}`,
        revision: mergeRevisionOf(tip, t.head),
      });
      const summary = await apply(t);
      expect(summary).toMatchObject({ decided: 1, watchesStarted: 1 });
      expect(merges(t)).toHaveLength(1);
      const put = t.b.fake.writes().find((w) => w.method === "PUT");
      expect(put?.body).toMatchObject({ sha: t.head, merge_method: "squash" });
      expect(events(t.b.dir)).toEqual(["checked", "planned", "decided", "acted", "watch-started"]);
      expect(t.b.fake.pullOf(REPO, t.pr)).toMatchObject({ merged: true });
      expect(t.b.fake.commentsOn(REPO, t.pr)).toEqual([
        "Merged under a delegation rule set in CrewHaus Home.\n",
      ]);
      // The held-out checks ran on a throwaway export, gone afterwards.
      const heldOut = join(t.b.dir, ".crewhaus/workspaces/app/held-out");
      expect(existsSync(heldOut) ? readdirSync(heldOut) : []).toEqual([]);
      expect(readWorkspaces(t.b.dir).get(t.wi)?.heldOut.size).toBe(1);
    },
    SLOW,
  );
});

const lastRefusal = (dir: string) => {
  const read = readDelegationLog(dir);
  const lines = read.state === "present" ? read.lines : [];
  return [...lines].reverse().find((l) => l.event === "refused" || l.event === "not-applied");
};
const gateOf = (dir: string, gate: string) => {
  const read = readDelegationLog(dir);
  const lines = read.state === "present" ? read.lines : [];
  const checked = [...lines].reverse().find((l) => l.event === "checked" && l.gates !== undefined);
  return checked?.gates?.find((g) => g.gate === gate);
};

describe("the producer", () => {
  test(
    "one decision per pull request, bound to its base and head; a new head asks again in its place",
    async () => {
      const t = await steward();
      expect(await t.raise()).toMatchObject({ raised: 1 });
      expect(await t.raise()).toMatchObject({ raised: 0, superseded: 0 });
      expect(mergeRows(t.b.dir)).toHaveLength(1);
      // The base moves: a new revision supersedes the first, revision-changed.
      t.b.fake.commitOnBranch(REPO, "main", "Someone else's change");
      expect(await t.raise()).toMatchObject({ raised: 1, superseded: 1 });
      const rows = mergeRows(t.b.dir);
      expect(rows.map((r) => r.state)).toEqual(["superseded", "pending"]);
      expect(rows[0]).toMatchObject({ supersededReason: "revision-changed" });
      expect(rows[1]?.subject.revision).toBe(
        mergeRevisionOf(t.b.fake.branchSha(REPO, "main") as string, t.head),
      );
    },
    SLOW,
  );

  test(
    "merged by a person on the code host: the pending decision ends merged-elsewhere",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.mergePull(REPO, t.pr);
      expect(await t.raise()).toMatchObject({ superseded: 1 });
      expect(mergeRows(t.b.dir)[0]).toMatchObject({
        state: "superseded",
        supersededReason: "merged-elsewhere",
      });
    },
    SLOW,
  );

  test(
    "closed on the code host: the pending decision ends closed",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.closePull(REPO, t.pr);
      await t.raise();
      expect(mergeRows(t.b.dir)[0]).toMatchObject({
        state: "superseded",
        supersededReason: "closed",
      });
    },
    SLOW,
  );

  test(
    "no merge ceiling on the active deployment: no decision is raised",
    async () => {
      const t = await steward({ ceiling: { maxDays: 30 } });
      expect(await t.raise()).toEqual({ raised: 0, superseded: 0, submitted: 0 });
      expect(mergeRows(t.b.dir)).toEqual([]);
      expect(readActionDecisions(t.b.dir).state).toBe("absent");
    },
    SLOW,
  );

  test(
    "a draft pull request gets no decision",
    async () => {
      const t = await steward({ draft: true });
      expect(t.b.fake.pullOf(REPO, t.pr)).toMatchObject({ draft: true });
      expect(await t.raise()).toMatchObject({ raised: 0 });
      expect(mergeRows(t.b.dir)).toEqual([]);
    },
    SLOW,
  );
});

/** A pending merge decision for this item at a revision the test names. */
async function plantDecision(t: Steward, revision: string) {
  const opened = await openActionDecision(t.b.dir, {
    kind: "merge",
    subject: { ref: `${HRN}/work/${t.wi}`, revision },
    requiredClass: "maintainer",
    proposedBy: "sys:outcomes",
    now: Date.now(),
  });
  if (!opened.ok) throw new Error(opened.reason);
  return opened.row;
}

describe("a failing held-out check refuses", () => {
  test(
    "a seeded failing held-out command on the merge result: no merge, the line says so, and a person can still merge",
    async () => {
      const t = await steward({ heldOut: [["false"]] });
      ruleOf(await enable(t));
      await t.raise();
      const summary = await apply(t);
      expect(summary).toMatchObject({ decided: 0, refused: 1 });
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({
        outcome: "fail",
        reason: "checks_failed",
      });
      // The declared check passed and the held-out one failed, on the merge result.
      const held = readWorkspaces(t.b.dir).get(t.wi)?.heldOut;
      expect([...(held?.values() ?? [])][0]?.results).toEqual([
        { k: 0, exit: 0 },
        { k: 1, exit: 1 },
      ]);
      expect(existsSync(join(t.b.dir, `.crewhaus/run/control/work/checks/${t.wi}`))).toBe(true);
      // A person decides and merges: the same executor, a person's grant, one PUT.
      const [row] = mergeRows(t.b.dir);
      const granted = await t.r.service.decisions.resolve({
        harnessDir: t.b.dir,
        ref: row?.id as string,
        choice: "grant",
        actor: OWNER_LOCAL,
      } as never);
      expect(granted).toMatchObject({ outcome: "decided" });
      const submitted = await t.r.service.commands.submit({
        kind: "work.merge",
        target: `${HRN}/decision/${row?.id}`,
        ledger: { harness: t.b.dir },
        via: "cli",
        idempotency: mintId("cmd"),
      });
      expect(submitted).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      expect(merges(t)).toHaveLength(1);
      expect(t.b.fake.commentsOn(REPO, t.pr)).toEqual(["Merged from CrewHaus Home.\n"]);
      // Spent once: a second try finds nothing to act on.
      const again = await t.r.service.commands.submit({
        kind: "work.merge",
        target: `${HRN}/decision/${row?.id}`,
        ledger: { harness: t.b.dir },
        via: "cli",
        idempotency: mintId("cmd"),
      });
      expect(again).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );
});

describe("every other gate fails closed", () => {
  const cases: readonly [string, Parameters<typeof steward>[0], string, string, string][] = [
    [
      "a failing rollup",
      { headChecks: [{ status: "completed", conclusion: "failure" }] },
      "host",
      "fail",
      "checks_failed",
    ],
    ["a pending rollup", { headChecks: [{ status: "in_progress" }] }, "host", "pending", ""],
    [
      "a skipped rollup",
      { headChecks: [{ status: "completed", conclusion: "skipped" }] },
      "host",
      "fail",
      "checks_missing",
    ],
    ["no checks at all", { headChecks: [] }, "host", "fail", "checks_missing"],
    [
      "a touched CI workflow",
      { change: { ".github/workflows/ci.yml": "on: push\n" } },
      "scope",
      "fail",
      "protected_path",
    ],
    [
      "no sandbox and no agreement line",
      { checkRunner: null },
      "held_out",
      "not-run",
      "no_evidence",
    ],
  ];
  for (const [name, over, gate, outcome, reason] of cases) {
    test(
      `${name}: refused, nothing merged`,
      async () => {
        const t = await steward(over);
        ruleOf(await enable(t));
        await t.raise();
        await apply(t);
        expect(merges(t)).toHaveLength(0);
        expect(gateOf(t.b.dir, gate)).toMatchObject({
          outcome,
          ...(reason !== "" ? { reason } : {}),
        });
        expect(mergeRows(t.b.dir)[0]?.state).toBe("pending");
      },
      SLOW,
    );
  }

  test(
    "the code host says a review is required: refused, review_required",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "host")).toMatchObject({ outcome: "fail", reason: "review_required" });
    },
    SLOW,
  );

  test(
    "a change over the rule's limits: refused, over_limit",
    async () => {
      const t = await steward({ change: { "src/a.ts": "a\n", "src/b.ts": "b\n" } });
      ruleOf(await enable(t, { scope: { max_files: 1 } }));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "over_limit" });
    },
    SLOW,
  );

  test(
    "an acceptance verdict for another commit: someone pushed to the branch, and nothing merges",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      const moved = t.b.fake.commitOnBranch(
        REPO,
        (t.b.fake.pullOf(REPO, t.pr)?.["head"] as { ref: string }).ref,
        "A push",
      );
      t.b.fake.addCheckRun(REPO, moved, { status: "completed", conclusion: "success" });
      // The producer asks for nothing at a head this harness did not publish.
      expect(await t.raise()).toMatchObject({ raised: 0 });
      // A decision bound to that head anyway: its acceptance gate refuses.
      await plantDecision(t, mergeRevisionOf(t.b.fake.branchSha(REPO, "main") as string, moved));
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "acceptance")).toMatchObject({ outcome: "fail" });
    },
    SLOW,
  );
});

describe("a revision is checked where it is merged", () => {
  test(
    "the base moves after the held-out checks: re-checked on the new base, never merged on the old verdict",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      await t.raise();
      t.b.fake.commitOnBranch(REPO, "main", "Someone else's change");
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "fail", reason: "stale" });
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(readWorkspaces(t.b.dir).get(t.wi)?.heldOut.size).toBe(1);
    },
    SLOW,
  );

  test(
    "the head moves at the call: a 409 spends the grant, and nothing merges at another SHA",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      await t.raise();
      t.b.fake.refuseNext("/merge", 409);
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      // The grant is spent on that head; nothing is asked at another SHA.
      expect(mergeRows(t.b.dir).map((r) => r.state)).toEqual(["consumed"]);
      expect(lastRefusal(t.b.dir)).toMatchObject({ event: "refused", reason: "effect-failed" });
      expect(t.b.fake.pullOf(REPO, t.pr)).toMatchObject({ merged: false });
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a second merge into a base whose first has no check result yet waits",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      // A second item, published from the same harness to the same base.
      const engine = t.b.engine({ bindings: () => t.b.bindings });
      const wi2 = await t.b.item({ title: "Fix the CSV header" });
      const opened = await engine.open(wi2, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      t.b.write(opened.worktree, "src/header.ts", "export const header = 1;\n");
      const second = await t.b.publish(engine, wi2);
      if (!second.ok) throw new Error(second.message);
      const head2 = (t.b.fake.pullOf(REPO, second.pr as number)?.["head"] as { sha: string }).sha;
      t.b.fake.addCheckRun(REPO, head2, { status: "completed", conclusion: "success" });
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      // The base moved with the first merge: the second is asked again at the new base, and
      // waits while the first merge's commit has no check result.
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(gateOf(t.b.dir, "one_at_a_time")).toMatchObject({ outcome: "pending" });
      const first = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      t.b.fake.addCheckRun(REPO, first, { status: "completed", conclusion: "success" });
      await apply(t);
      expect(merges(t)).toHaveLength(2);
    },
    SLOW,
  );
});

describe("[FC-17] a crash after the host merged", () => {
  test(
    "the reconciler records acted and the watch opens, with no second merge",
    async () => {
      const t = await steward();
      const rule = ruleOf(await enable(t));
      await t.raise();
      const [row] = mergeRows(t.b.dir);
      if (row === undefined) throw new Error("no decision");
      // Decided under the rule, the claim written and the grant spent: then the host merged
      // and the process stopped before it wrote what it did.
      const resolved = await t.r.service.decisions.resolveDelegated({
        harnessDir: t.b.dir,
        ref: row.id,
        delegation: { rule, revision: 1 },
        appliedBy: "sys:scheduler",
      });
      expect(resolved.outcome).toBe("decided");
      const cmd = mintId("cmd");
      plantReceipt(commandsLedgerOf(t.b.dir), {
        id: cmd,
        kind: "work.merge",
        target: `${HRN}/decision/${row.id}`,
        actor: "sys:executor",
        via: "system",
        state: "running",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        authority: { kind: "delegation", rule, revision: 1 },
        retry: { retryable: true, safety: "reconcile-first" },
      } as never);
      const plan = { kind: "revert", binding: "app", pr: t.pr, base: "main", method: "squash" };
      for (const event of ["planned", "decided"] as const) {
        await appendDelegationLog(t.b.dir, {
          v: 1,
          at: new Date().toISOString(),
          event,
          rule,
          revision: 1,
          decision: row.id,
          subject: row.subject,
          ...(event === "planned" ? { plan } : { cmd }),
          appliedBy: "sys:scheduler",
        });
      }
      const merged = await fetch(`${t.b.fake.url}/repos/${REPO}/pulls/${t.pr}/merge`, {
        method: "PUT",
        headers: { authorization: `Bearer ${t.b.token}`, "content-type": "application/json" },
        body: JSON.stringify({ sha: t.head, merge_method: "squash" }),
      });
      expect(merged.status).toBe(200);
      await t.r.service.commands.recover({ harness: t.b.dir });
      await apply(t);
      const lines = readDelegationLog(t.b.dir);
      const evs = lines.state === "present" ? lines.lines.map((l) => [l.event, l.cmd]) : [];
      expect(evs.filter(([e]) => e === "acted")).toEqual([["acted", cmd]]);
      expect(evs.filter(([e]) => e === "watch-started")).toEqual([["watch-started", cmd]]);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );
});

describe("a regression rolls the merge back", () => {
  async function mergedUnderRule(t: Steward) {
    const rule = ruleOf(await enable(t));
    await t.raise();
    await apply(t);
    const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
    expect(mergeSha).toMatch(/^[0-9a-f]{40}$/);
    return { rule, mergeSha };
  }

  test(
    "a failing check on the merge commit: a revert opened and merged, the rule suspended",
    async () => {
      const t = await steward();
      const { rule, mergeSha } = await mergedUnderRule(t);
      const before = t.b.fake.branchSha(REPO, "main");
      t.b.fake.addCheckRun(REPO, mergeSha, {
        status: "completed",
        conclusion: "failure",
        name: "ci",
      });
      const summary = await apply(t);
      expect(summary).toMatchObject({ rolledBack: 1 });
      expect(merges(t)).toHaveLength(2);
      const revert = t.b.fake.pullOf(REPO, t.pr + 1);
      expect(revert).toMatchObject({ merged: true, title: `Revert #${t.pr}` });
      expect(String(revert?.["body"])).toContain(t.wi);
      expect(String(revert?.["body"])).toContain("`ci`");
      expect(t.b.fake.branchSha(REPO, "main")).not.toBe(before);
      expect(readDelegations(t.b.dir)).toMatchObject({
        rows: expect.arrayContaining([
          expect.objectContaining({ id: rule, state: "suspended", reason: "rolled-back" }),
        ]),
      });
      expect(events(t.b.dir)).toContain("rolled-back");
    },
    SLOW,
  );

  test(
    "a revert that cannot merge is rollback-failed, attempted once",
    async () => {
      const t = await steward();
      const { rule, mergeSha } = await mergedUnderRule(t);
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      // The code host refuses to merge the revert.
      const merging = t.b.fake.requests().length;
      t.b.fake.refuseNext(`/pulls/${t.pr + 1}/merge`, 405);
      const summary = await apply(t);
      expect(summary).toMatchObject({ rollbackFailed: 1 });
      expect(t.b.fake.requests().length).toBeGreaterThan(merging);
      expect(readDelegations(t.b.dir)).toMatchObject({
        rows: expect.arrayContaining([
          expect.objectContaining({ id: rule, state: "suspended", reason: "rollback-failed" }),
        ]),
      });
      const after = merges(t).length;
      await apply(t);
      expect(merges(t)).toHaveLength(after);
    },
    SLOW,
  );

  test(
    "a revert that conflicts with the base is rollback-failed, and nothing is pushed for it",
    async () => {
      const t = await steward();
      const { mergeSha } = await mergedUnderRule(t);
      // The base changes the same line after the merge: the revert cannot apply.
      t.b.fake.writeOnBranch(
        REPO,
        "main",
        { "src/dates.ts": "export const parse = 3;\n" },
        "Later",
      );
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      const summary = await apply(t);
      expect(summary).toMatchObject({ rollbackFailed: 1 });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toBeUndefined();
    },
    SLOW,
  );

  test(
    "revoked in the window: no new merge, and the open watch still reverts; keep ends a watch",
    async () => {
      const t = await steward();
      const { rule, mergeSha } = await mergedUnderRule(t);
      const revoked = await t.r.service.delegations.revoke(t.harness, {
        rule,
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
      expect(revoked.ok).toBe(true);
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      const summary = await apply(t);
      expect(summary).toMatchObject({ rolledBack: 1 });

      const kept = await steward();
      const second = await mergedUnderRule(kept);
      const watch = readDelegationLog(kept.b.dir);
      const cmd =
        watch.state === "present"
          ? watch.lines.find((l) => l.event === "watch-started")?.cmd
          : undefined;
      const answer = await kept.r.service.delegations.keepWatch(kept.harness, {
        watch: cmd as string,
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
      expect(answer.ok).toBe(true);
      kept.b.fake.addCheckRun(REPO, second.mergeSha, {
        status: "completed",
        conclusion: "failure",
      });
      expect(await apply(kept)).toMatchObject({ rolledBack: 0 });
      expect(merges(kept)).toHaveLength(1);
    },
    SLOW,
  );
});

describe("no agent tool merges", () => {
  test(
    "gh pr merge through Bash still parks for a person while a merge rule is live",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      const parked = await park(
        t.b.dir,
        "Bash",
        { command: "gh pr merge 12" },
        { actionClass: "ship", requiredClass: "maintainer" },
      );
      await t.raise();
      await apply(t);
      const approvals = foldReadOnly(join(t.b.dir, ".crewhaus", "sessions")).records;
      const still = approvals.find((r) => r.id === parked.id);
      expect(still).toBeDefined();
      expect(still?.decision).toBeUndefined();
      expect(still).not.toHaveProperty("resolvedBy");
    },
    SLOW,
  );
});

function ruleOf(answer: Awaited<ReturnType<typeof enable>>): string {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.reason}`);
  return answer.rule?.id as string;
}

describe("only the running build's bindings act", () => {
  test(
    "a boot without a repositories block leaves none: Home's publish and a delegated merge refuse",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      // A start clears what the last build wrote; a build with no block writes nothing back.
      expect(clearWorkspaceBindings(t.b.dir)).toEqual({ ok: true, removed: true });
      const plan = workspaceCommands().publish(
        { harnessDir: t.b.dir, harness: HRN, target: "cli" } as never,
        { role: "person" },
        t.wi,
      );
      expect(plan).toMatchObject({ ok: false, refusal: { reason: "no_bindings" } });
      expect(await t.raise()).toMatchObject({ raised: 0 });
      await plantDecision(t, mergeRevisionOf(t.b.fake.branchSha(REPO, "main") as string, t.head));
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      // A boot with the block writes them again.
      writeBindings(t.b.dir, t.b.bindings);
      expect(clearWorkspaceBindings(t.b.dir)).toEqual({ ok: true, removed: true });
      expect(clearWorkspaceBindings(t.b.dir)).toEqual({ ok: true, removed: false });
    },
    SLOW,
  );
});
