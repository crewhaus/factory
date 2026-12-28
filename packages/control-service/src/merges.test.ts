/**
 * Delegated merges end to end: a harness publishes a pull request to a fake GitHub with a
 * real git server half, the outcome sync raises its merge decision, and an owner's rule (or
 * a person) merges it through the publish engine's own seam, under every held-out gate,
 * with the base's checks watched afterwards and a revert when they fail.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type DelegationTermsRequest, mintId } from "@crewhaus/control-contract";
import {
  appendDelegationLog,
  casAppend,
  clearWorkspaceBindings,
  decisionsLedger,
  deploymentsLedger,
  foldStates,
  openActionDecision,
  readActionDecisions,
  readClaim,
  readDelegationLog,
  readDelegations,
  segmentRel,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import type { ApproverRead } from "@crewhaus/control-records";
import { foldReadOnly } from "@crewhaus/session-store";
import { runToEnd } from "@crewhaus/tool-safety/run-to-end";
import { readAttempts, readOutcomes, readWorkspaces } from "@crewhaus/tool-work/work-items";
import { _setLedgerSeamsForTest } from "../../control-records/src/ledger";
import { writeBindings } from "../../tool-work/src/workspace/bindings";
import { appendAttempt, appendOutcome } from "../../tool-work/src/workspace/records";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import {
  type Bench,
  HARNESS,
  REPO,
  TOKEN_VARIABLE,
  aroundGit,
  bench,
  commitFiles,
  fetchIntoClone,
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
    /** Files on the base before the pull request is opened. */
    readonly seed?: Readonly<Record<string, string>>;
    /** The head's check runs; one success by default. */
    readonly headChecks?: readonly { status: string; conclusion?: string }[];
    readonly checkRunner?: null;
    readonly draft?: boolean;
    /** Who may decide, as Home reads it; the harness's own projection by default. */
    readonly approvers?: (harnessDir: string) => ApproverRead;
    /** The repositories the ceiling allows merging into; `app` by default. */
    readonly repositories?: readonly string[];
  } = {},
) {
  const b = await bench();
  benches.push(b);
  if (over.seed !== undefined) await commitFiles(b.fake, b.token, over.seed, "Seed");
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
  // Between reads of a revert's readiness, the code host's checks on every newer pull
  // request (a revert) finish green, unless a test says otherwise.
  const hooks: { pr: number; onSleep?: () => void } = { pr: 0 };
  hooks.onSleep = () => {
    for (let n = hooks.pr + 1; n <= hooks.pr + 3; n += 1) {
      const sha = (b.fake.pullOf(REPO, n)?.["head"] as { sha?: string } | undefined)?.sha;
      if (sha !== undefined)
        b.fake.addCheckRun(REPO, sha, { status: "completed", conclusion: "success" });
    }
  };
  const deps: MergeDeps = {
    now: () => Date.now(),
    engine: {
      env: b.env,
      checkRunner: over.checkRunner === null ? null : hostRunner(runs as never),
    },
    sleep: async () => hooks.onSleep?.(),
  };
  const r = rig({
    harness: b.dir,
    areas: withMerge(deps),
    ...(over.approvers !== undefined ? { approvers: over.approvers } : {}),
  });
  r.clock.now = Date.now();
  const merge = {
    repositories: [...(over.repositories ?? ["app"])],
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
    // `-> target` is a symbolic link to `target`.
    if (text.startsWith("-> ")) symlinkSync(text.slice(3), join(b.dir, opened.worktree, path));
    else b.write(opened.worktree, path, text);
  }
  const published = await b.publish(engine, wi);
  if (!published.ok || published.state !== "done") {
    throw new Error(`publish: ${JSON.stringify(published)}`);
  }
  const pr = published.pr as number;
  hooks.pr = pr;
  const head = (b.fake.pullOf(REPO, pr)?.["head"] as { sha: string }).sha;
  for (const run of over.headChecks ?? [{ status: "completed", conclusion: "success" }]) {
    b.fake.addCheckRun(REPO, head, run);
  }
  const harness: DelegationHarness = { dir: b.dir, id: HRN, name: "codebase-steward" };
  const raise = () => raiseMergeDecisions(b.dir, { ...deps, submit: r.service.commands.submit });
  return { b, r, deps, wi, pr, head, harness, runs, raise, hooks };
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
/** Every command receipt the harness holds. */
const receiptsOf = (dir: string): readonly Readonly<Record<string, unknown>>[] => {
  const fold = foldStates(commandsLedgerOf(dir));
  return fold.ok ? [...fold.objects.values()].map((o) => o.record as never) : [];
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
        revision: mergeRevisionOf("main", tip, t.head),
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
        mergeRevisionOf("main", t.b.fake.branchSha(REPO, "main") as string, t.head),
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
      "a protected path in another spelling of the same directory",
      { change: { ".crewhauſ/settings.json": "{}\n" } },
      "scope",
      "fail",
      "protected_path",
    ],
    [
      "a protected file in another spelling of the same name",
      { change: { "crewhauſ.yaml": "x: 1\n" } },
      "scope",
      "fail",
      "protected_path",
    ],
    [
      "a protected path whose file name is another spelling",
      { change: { ".crewhaus/ſettings.json": "{}\n" } },
      "scope",
      "fail",
      "protected_path",
    ],
    [
      "a CI workflow in another spelling of the same file",
      { change: { ".github/workflows/cı.yml": "on: push\n" } },
      "scope",
      "fail",
      "protected_path",
    ],
    [
      "a CI directory spelled with the Kelvin sign",
      { change: { ".build\u212Aite/pipeline.yml": "steps: []\n" } },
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
      // The only rule does not cover the change: refused before any gate runs.
      expect(lastRefusal(t.b.dir)).toMatchObject({ reason: "out-of-scope" });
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
      await plantDecision(
        t,
        mergeRevisionOf("main", t.b.fake.branchSha(REPO, "main") as string, moved),
      );
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "acceptance")).toMatchObject({ outcome: "fail" });
    },
    SLOW,
  );
});

/**
 * The steward's pull request merged on the host under a rule, with its watch open and a
 * merge receipt that names `observed`.
 */
async function watchedWithReceiptNaming(t: Steward, observed: string): Promise<void> {
  const rule = ruleOf(await enable(t));
  await t.raise();
  const row = mergeRows(t.b.dir).find((r) => r.subject.ref.endsWith(t.wi));
  if (row === undefined) throw new Error("no decision");
  const resolved = await t.r.service.decisions.resolveDelegated({
    harnessDir: t.b.dir,
    ref: row.id,
    delegation: { rule, revision: 1 },
    appliedBy: "sys:scheduler",
  });
  expect(resolved.outcome).toBe("decided");
  // A receipt that names another commit.
  const cmd = mintId("cmd");
  plantReceipt(commandsLedgerOf(t.b.dir), {
    id: cmd,
    kind: "work.merge",
    target: `${HRN}/decision/${row.id}`,
    actor: "sys:executor",
    via: "system",
    state: "succeeded",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    authority: { kind: "delegation", rule, revision: 1 },
    retry: { retryable: true, safety: "reconcile-first" },
    effects: [{ kind: "work.merge", ref: `${HRN}/work/${t.wi}`, status: "done", observed }],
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
  await apply(t);
  const lines = readDelegationLog(t.b.dir);
  const evs = lines.state === "present" ? lines.lines.map((l) => [l.event, l.cmd]) : [];
  expect(evs.filter(([e]) => e === "watch-started")).toEqual([["watch-started", cmd]]);
}

/** A second item, published from the same harness to the same base, its head's checks passed. */
async function publishSecond(t: Steward): Promise<number> {
  const engine = t.b.engine({ bindings: () => t.b.bindings });
  const wi = await t.b.item({ title: "Fix the CSV header" });
  const opened = await engine.open(wi, { actor: HARNESS });
  if (!opened.ok) throw new Error(opened.message);
  t.b.write(opened.worktree, "src/header.ts", "export const header = 1;\n");
  const second = await t.b.publish(engine, wi);
  if (!second.ok) throw new Error(second.message);
  const pr = second.pr as number;
  const head = (t.b.fake.pullOf(REPO, pr)?.["head"] as { sha: string }).sha;
  t.b.fake.addCheckRun(REPO, head, { status: "completed", conclusion: "success" });
  return pr;
}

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
      await publishSecond(t);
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

describe("an earlier merge is waited for at the commit the host merged it at", () => {
  test(
    "a second merge waits for the checks on that commit, and while the host does not name it",
    async () => {
      const t = await steward();
      await publishSecond(t);
      // The receipt names the pull request's head, whose checks passed.
      await watchedWithReceiptNaming(t, t.head);
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(gateOf(t.b.dir, "one_at_a_time")).toMatchObject({ outcome: "pending" });
      const first = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      t.b.fake.addCheckRun(REPO, first, { status: "completed", conclusion: "success" });
      // The host does not answer for the earlier pull request, once.
      t.b.fake.refuseNext(`/pulls/${t.pr}`, 503);
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(gateOf(t.b.dir, "one_at_a_time")).toMatchObject({ outcome: "pending" });
      await apply(t);
      expect(merges(t)).toHaveLength(2);
    },
    SLOW,
  );
});

describe("an earlier merge is waited for by the pull request its rule merged", () => {
  /** The first item's pull request merged under a rule, a second one waiting behind it. */
  async function waiting(): Promise<{ t: Steward; first: string }> {
    const t = await steward();
    ruleOf(await enable(t));
    await publishSecond(t);
    await t.raise();
    await apply(t);
    expect(merges(t)).toHaveLength(1);
    await t.raise();
    return { t, first: t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string };
  }
  const passed = { status: "completed", conclusion: "success" } as const;

  test(
    "its checks are read beside a newer publish of the same item",
    async () => {
      const { t, first } = await waiting();
      const newest = readAttempts(t.b.dir).get(t.wi)?.at(-1);
      if (newest === undefined) throw new Error("no attempt");
      const { pr: _pr, ...rest } = newest;
      const attempt = newest.attempt + 1;
      await appendAttempt(t.b.dir, {
        ...rest,
        id: `${t.wi}:${attempt}`,
        attempt,
        state: "started",
      });
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(gateOf(t.b.dir, "one_at_a_time")).toMatchObject({ outcome: "pending" });
      t.b.fake.addCheckRun(REPO, first, passed);
      await apply(t);
      expect(merges(t)).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "one the host puts on another branch keeps the next merge waiting",
    async () => {
      const { t, first } = await waiting();
      t.b.fake.addCheckRun(REPO, first, passed);
      const earlier = t.b.fake.pullOf(REPO, t.pr) as { base: { ref: string } };
      earlier.base.ref = "release";
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(gateOf(t.b.dir, "one_at_a_time")).toMatchObject({ outcome: "pending" });
      earlier.base.ref = "main";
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
      expect(String(revert?.["body"]).split("\n")[0]).toBe(
        `Reverts #${t.pr} (\`${mergeSha.slice(0, 12)}\`): the base's checks failed on the merge commit (\`ci\`).`,
      );
      expect(t.b.fake.commentsOn(REPO, t.pr + 1)).toEqual([
        "Merged under a delegation rule set in CrewHaus Home.\n",
      ]);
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

  const posts = (t: Steward) =>
    t.b.fake.requests().filter((r) => r.startsWith("POST ") && r.endsWith("/pulls"));
  const runs = (n: number, conclusion: string) =>
    Array.from({ length: n }, (_, i) => ({ status: "completed", conclusion, name: `run ${i}` }));

  test(
    "a watch reverts only the commit the host merged the pull request at",
    async () => {
      const t = await steward();
      await watchedWithReceiptNaming(t, t.head);
      const opened = posts(t).length;
      expect(merges(t)).toHaveLength(1);
      // A failing check on the pull request's head says nothing of the base.
      t.b.fake.addCheckRun(REPO, t.head, { status: "completed", conclusion: "failure" });
      expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
      expect(posts(t)).toHaveLength(opened);
      expect(merges(t)).toHaveLength(1);
      const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      expect(await apply(t)).toMatchObject({ rolledBack: 1 });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({
        merged: true,
        head: { ref: `crewhaus/revert-${mergeSha.slice(0, 10)}` },
      });
    },
    SLOW,
  );

  test(
    "a watch the host does not answer stays open, and rolls back once it does",
    async () => {
      const t = await steward();
      const { mergeSha } = await mergedUnderRule(t);
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      const opened = posts(t).length;
      t.b.fake.refuseNext(`/pulls/${t.pr}`, 503);
      expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
      expect(posts(t)).toHaveLength(opened);
      expect(await apply(t)).toMatchObject({ rolledBack: 1 });
    },
    SLOW,
  );

  for (const [what, change, settled] of [
    [
      "does not answer for the pull request",
      (t: Steward) => t.b.fake.refuseNext(`/pulls/${t.pr}`, 503),
      { state: "unknown", outcome: { code: "unavailable" } },
    ],
    [
      "puts the pull request on another branch",
      (t: Steward) => {
        (t.b.fake.pullOf(REPO, t.pr) as { base: { ref: string } }).base.ref = "release";
      },
      { state: "failed", outcome: { code: "conflict" } },
    ],
  ] as const) {
    test(
      `a rollback opens nothing when the host ${what} once it started`,
      async () => {
        const t = await steward();
        const { mergeSha } = await mergedUnderRule(t);
        t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
        const opened = posts(t).length;
        const from = t.b.fake.requests().length;
        let changed = false;
        // The watch read the merge commit's checks to the end; the rollback asks next.
        const git = aroundGit((args, run) => {
          const read = t.b.fake.requests().slice(from);
          if (!changed && read.some((r) => r.endsWith(`/commits/${mergeSha}/status`))) {
            changed = true;
            change(t);
          }
          return run();
        });
        Object.assign(t.deps.engine as object, { git });
        await apply(t);
        expect(changed).toBe(true);
        const reverts = [...receiptsOf(t.b.dir)].filter((r) => r["kind"] === "work.revert");
        expect(reverts).toHaveLength(1);
        expect(reverts[0]).toMatchObject(settled);
        expect(posts(t)).toHaveLength(opened);
      },
      SLOW,
    );
  }

  for (const state of ["started", "done"] as const) {
    test(
      `a watch follows the pull request its rule merged, beside a newer publish that is ${state}`,
      async () => {
        const t = await steward();
        const { mergeSha } = await mergedUnderRule(t);
        const newest = readAttempts(t.b.dir).get(t.wi)?.at(-1);
        if (newest === undefined) throw new Error("no attempt");
        const { pr: _pr, ...rest } = newest;
        const attempt = newest.attempt + 1;
        const next = { ...rest, id: `${t.wi}:${attempt}`, attempt };
        await appendAttempt(t.b.dir, { ...next, state: "started" });
        if (state === "done") {
          await appendAttempt(t.b.dir, { ...next, state: "pushed" });
          await appendAttempt(t.b.dir, { ...next, state: "done", pr: t.pr + 50 });
        }
        expect(readAttempts(t.b.dir).get(t.wi)?.at(-1)).toMatchObject({ attempt, state });
        t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
        expect(await apply(t)).toMatchObject({ rolledBack: 1 });
        expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({
          title: `Revert #${t.pr}`,
          head: { ref: `crewhaus/revert-${mergeSha.slice(0, 10)}` },
        });
      },
      SLOW,
    );
  }

  test(
    "a commit that lands on the base during a rollback does not stop it",
    async () => {
      const t = await steward();
      const { mergeSha } = await mergedUnderRule(t);
      let landing: string[] = ["fetch", "refs/remotes/origin/main^{commit}"];
      const git = aroundGit((args, run) => {
        if (landing[0] !== undefined && args.includes(landing[0])) {
          landing = landing.slice(1);
          t.b.fake.writeOnBranch(
            REPO,
            "main",
            { [`docs-${landing.length}.md`]: "other work\n" },
            "Other",
          );
        }
        return run();
      });
      Object.assign(t.deps.engine as object, { git });
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      expect(await apply(t)).toMatchObject({ rolledBack: 1 });
      expect(landing).toEqual([]);
    },
    SLOW,
  );

  test(
    "a rollback uses a revert branch only when it holds exactly the revert on the base's tip",
    async () => {
      const t = await steward();
      const { mergeSha } = await mergedUnderRule(t);
      const branch = `crewhaus/revert-${mergeSha.slice(0, 10)}`;
      t.b.fake.writeOnBranch(REPO, branch, { "README.md": "# Another\n" }, "Extra", "main");
      t.b.fake.writeOnBranch(REPO, branch, { "src/dates.ts": "export const parse = 1;\n" }, "Undo");
      await fetchIntoClone(t.b, branch);
      const opened = posts(t).length;
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      expect(await apply(t)).toMatchObject({ rollbackFailed: 1 });
      expect(posts(t)).toHaveLength(opened);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a failing check on a revert's head, the 101st read, ends the revert at once",
    async () => {
      const t = await steward();
      const { mergeSha } = await mergedUnderRule(t);
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      let waits = 0;
      t.hooks.onSleep = () => {
        waits += 1;
        if (waits > 1) return;
        const head = (t.b.fake.pullOf(REPO, t.pr + 1)?.["head"] as { sha: string }).sha;
        for (const run of [...runs(100, "success"), ...runs(1, "failure")]) {
          t.b.fake.addCheckRun(REPO, head, run);
        }
      };
      expect(await apply(t)).toMatchObject({ rollbackFailed: 1 });
      // The failing read ends it, not the time limit.
      expect(waits).toBe(1);
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: false });
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "the watch reads every check on the merge commit: the 101st failing is a regression",
    async () => {
      const t = await steward();
      const { mergeSha } = await mergedUnderRule(t);
      for (const run of [...runs(100, "success"), ...runs(1, "failure")]) {
        t.b.fake.addCheckRun(REPO, mergeSha, run);
      }
      expect(await apply(t)).toMatchObject({ rolledBack: 1 });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ title: `Revert #${t.pr}` });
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
      await plantDecision(
        t,
        mergeRevisionOf("main", t.b.fake.branchSha(REPO, "main") as string, t.head),
      );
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

// ---------------------------------------------------------------------------
// Rules, checks and the code host's own say
// ---------------------------------------------------------------------------

/** The rule the newest `acted` line charged. */
const actedRule = (dir: string) => {
  const read = readDelegationLog(dir);
  const lines = read.state === "present" ? read.lines : [];
  return [...lines].reverse().find((l) => l.event === "acted")?.rule;
};

describe("each rule is checked on its own terms", () => {
  test(
    "two rules, one per repository: a pull request into app merges under the app rule, and the app rule is charged",
    async () => {
      const t = await steward({ repositories: ["app", "web"] });
      // The web rule has the lower id: the pass still charges the rule that covers app.
      const web = ruleOf(await enable(t, { scope: { repositories: ["web"] } }));
      // An id starts with its time: the app rule is turned on a millisecond later, so it
      // sorts after web whatever the random part of either id holds.
      t.r.clock.now += 1;
      const app = ruleOf(await enable(t, { scope: { repositories: ["app"] } }));
      expect(typeof web).toBe("string");
      expect(typeof app).toBe("string");
      expect(web < app).toBe(true);
      await t.raise();
      expect(await apply(t)).toMatchObject({ decided: 1 });
      expect(merges(t)).toHaveLength(1);
      expect(actedRule(t.b.dir)).toBe(app);
    },
    SLOW,
  );

  test(
    "a rule for another repository alone merges nothing here",
    async () => {
      const t = await steward({ repositories: ["app", "web"] });
      ruleOf(await enable(t, { scope: { repositories: ["web"] } }));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
    },
    SLOW,
  );

  test(
    "a second rule's smaller limit never narrows the rule that covers the change",
    async () => {
      const t = await steward({ change: { "src/a.ts": "a\n", "src/b.ts": "b\n" } });
      const wide = ruleOf(await enable(t, { scope: { max_files: 20 } }));
      ruleOf(await enable(t, { scope: { max_files: 1 } }));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(actedRule(t.b.dir)).toBe(wide);
    },
    SLOW,
  );
});

describe("a merge with no check to run", () => {
  test(
    "neither the binding nor the ceiling names a check: held_out is not-run, checks_missing, and nothing is recorded",
    async () => {
      const t = await steward({ checks: [], heldOut: [] });
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({
        outcome: "not-run",
        reason: "checks_missing",
      });
      expect(readWorkspaces(t.b.dir).get(t.wi)?.heldOut.size).toBe(0);
    },
    SLOW,
  );
});

/** Grant the item's pending merge decision as the local owner, then submit a person's merge. */
async function personMerge(t: Steward) {
  const row = mergeRows(t.b.dir).find((r) => r.state === "pending");
  if (row === undefined) throw new Error("no pending decision");
  const granted = await t.r.service.decisions.resolve({
    harnessDir: t.b.dir,
    ref: row.id,
    choice: "grant",
    actor: OWNER_LOCAL,
  } as never);
  expect(granted).toMatchObject({ outcome: "decided" });
  return t.r.service.commands.submit({
    kind: "work.merge",
    target: `${HRN}/decision/${row.id}`,
    ledger: { harness: t.b.dir },
    via: "cli",
    idempotency: mintId("cmd"),
  });
}

describe("the code host refuses a person's merge", () => {
  test(
    "a host that says the pull request is blocked: the grant is not spent, and it merges once the host allows",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      const first = await personMerge(t);
      expect(first).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(merges(t)).toHaveLength(0);
      const [row] = mergeRows(t.b.dir);
      expect(row?.state).toBe("granted");
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      const second = await t.r.service.commands.submit({
        kind: "work.merge",
        target: `${HRN}/decision/${row?.id}`,
        ledger: { harness: t.b.dir },
        via: "cli",
        idempotency: mintId("cmd"),
      });
      expect(second).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a 405 on the merge asks again at the same revision, and the next person's merge makes exactly one more call",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.refuseNext("/merge", 405);
      const first = await personMerge(t);
      expect(first).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(merges(t)).toHaveLength(1);
      await t.raise();
      const rows = mergeRows(t.b.dir);
      const pending = rows.filter((r) => r.state === "pending");
      expect(pending).toHaveLength(1);
      expect(pending[0]?.subject.revision).toBe(rows[0]?.subject.revision);
      const second = await personMerge(t);
      expect(second).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      expect(merges(t)).toHaveLength(2);
      expect(t.b.fake.pullOf(REPO, t.pr)).toMatchObject({ merged: true });
    },
    SLOW,
  );
});

// Root writes a file whatever its mode says.
describe.skipIf(process.getuid?.() === 0)("a person's grant that can't be spent", () => {
  test(
    "is kept and merges nothing, says which file, is not handed over meanwhile, and then merges",
    async () => {
      const t = await steward();
      await t.raise();
      const id = mergeRows(t.b.dir)[0]?.id as string;
      await t.r.service.decisions.resolve({
        harnessDir: t.b.dir,
        ref: id,
        choice: "grant",
        actor: OWNER_LOCAL,
        via: "cli",
      });
      const merge = () =>
        t.r.service.commands.submit({
          kind: "work.merge",
          target: `${HRN}/decision/${id}`,
          ledger: { harness: t.b.dir },
          via: "cli",
          idempotency: mintId("cmd"),
        });
      const ledger = decisionsLedger(t.b.dir);
      const file = join(t.b.dir, segmentRel(ledger.records, 1));
      chmodSync(file, 0o400);
      const refused = await merge();
      const passed = await t.raise();
      chmodSync(file, 0o600);
      if (!refused.ok) throw new Error(refused.refusal.message);
      expect(refused.receipt).toMatchObject({ state: "failed", outcome: { code: "unavailable" } });
      const [effect] = refused.receipt.effects ?? [];
      expect(effect).toMatchObject({ kind: "work.merge", status: "failed" });
      expect(effect?.note).toContain("the approval is not used up by this");
      expect(effect?.note).toContain("000001.jsonl");
      expect(effect?.note).not.toContain(t.b.dir);
      expect(merges(t)).toHaveLength(0);
      expect(passed.submitted).toBe(0);
      expect(readClaim(ledger, `gen/${id}/3`).ok).toBe(false);
      expect(mergeRows(t.b.dir)[0]?.state).toBe("granted");
      // The same act, by the pass that hands a person's grant over once.
      expect((await t.raise()).submitted).toBe(1);
      expect(merges(t)).toHaveLength(1);
      expect(mergeRows(t.b.dir)[0]?.state).toBe("consumed");
    },
    SLOW,
  );

  /** A merge a person granted, waiting for its executor, and the file its decision is in. */
  async function granted() {
    const t = await steward();
    await t.raise();
    const id = mergeRows(t.b.dir)[0]?.id as string;
    await t.r.service.decisions.resolve({
      harnessDir: t.b.dir,
      ref: id,
      choice: "grant",
      actor: OWNER_LOCAL,
      via: "cli",
    });
    const file = join(t.b.dir, segmentRel(decisionsLedger(t.b.dir).records, 1));
    const spent = () => readClaim(decisionsLedger(t.b.dir), `gen/${id}/3`).ok;
    const merge = () =>
      t.r.service.commands.submit({
        kind: "work.merge",
        target: `${HRN}/decision/${id}`,
        ledger: { harness: t.b.dir },
        via: "cli",
        idempotency: mintId("cmd"),
      });
    return { t, id, file, spent, merge };
  }

  test(
    "handed over just before the file closed, it is handed over again once it opens, and merges once",
    async () => {
      const { t, id, file, spent } = await granted();
      const closing: Steward["raise"] = () =>
        raiseMergeDecisions(t.b.dir, {
          ...t.deps,
          submit: ((...args: Parameters<typeof t.r.service.commands.submit>) => {
            chmodSync(file, 0o400);
            return t.r.service.commands.submit(...args);
          }) as typeof t.r.service.commands.submit,
        });
      for (let tries = 1; tries <= 2; tries += 1) {
        expect((await closing()).submitted).toBe(1);
        expect([merges(t).length, spent()]).toEqual([0, false]);
        // It waits while the file is closed.
        expect((await t.raise()).submitted).toBe(0);
        chmodSync(file, 0o600);
      }
      expect((await t.raise()).submitted).toBe(1);
      expect([merges(t).length, mergeRows(t.b.dir).map((r) => [r.id, r.state])]).toEqual([
        1,
        [[id, "consumed"]],
      ]);
      expect((await t.raise()).submitted).toBe(0);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "spent by a claim whose line fails, it merges once",
    async () => {
      const { t, id, file, spent, merge } = await granted();
      _setLedgerSeamsForTest({
        afterClaim: () => {
          if (spent()) chmodSync(file, 0o400);
        },
      });
      const merged = await merge().finally(() => _setLedgerSeamsForTest(undefined));
      expect(merged).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      expect([merges(t).length, mergeRows(t.b.dir)[0]?.state]).toEqual([1, "consumed"]);
      chmodSync(file, 0o600);
      expect((await t.raise()).submitted).toBe(0);
      expect([merges(t).length, mergeRows(t.b.dir).map((r) => r.id)]).toEqual([1, [id]]);
    },
    SLOW,
  );

  /**
   * Close every ledger of the harness, and with `claims` the claims of the command `cmd` too: what
   * opens them again.
   */
  function closeAll(dir: string, cmd: string | undefined): () => void {
    const control = join(dir, ".crewhaus", "run", "control");
    const files = ["decisions", "commands"].flatMap((name) =>
      readdirSync(join(control, name))
        .filter((file) => file.endsWith(".jsonl"))
        .map((file) => join(control, name, file)),
    );
    const claims = cmd === undefined ? undefined : join(control, "claims", "gen", cmd);
    for (const each of files) chmodSync(each, 0o400);
    if (claims !== undefined) chmodSync(claims, 0o500);
    return () => {
      if (claims !== undefined) chmodSync(claims, 0o700);
      for (const each of files) chmodSync(each, 0o600);
    };
  }
  /** The commands of the harness that started, each by its claims. */
  const started = (dir: string): string[] => {
    const gen = join(dir, commandsLedgerOf(dir).claims, "gen");
    return readdirSync(gen).filter((name) => name.startsWith("cmd_"));
  };
  /** One pass, eleven minutes on when `later`. */
  const pass = (t: Steward, later = false) =>
    raiseMergeDecisions(t.b.dir, {
      ...t.deps,
      submit: t.r.service.commands.submit,
      ...(later ? { now: () => Date.now() + 11 * 60_000 } : {}),
    });

  test(
    "handed over just before every ledger closed, it is handed over again and merges once",
    async () => {
      // A folder's mode stops no one on Windows.
      for (const claims of process.platform === "win32" ? [false] : [false, true]) {
        const { t } = await granted();
        const before = new Set(started(t.b.dir));
        let open = () => {};
        // The command has started: it reads the host, and can't spend the grant any more.
        _setLedgerSeamsForTest({
          afterClaim: () => {
            const cmd = started(t.b.dir).find((id) => !before.has(id));
            if (cmd === undefined) return;
            _setLedgerSeamsForTest(undefined);
            open = closeAll(t.b.dir, claims ? cmd : undefined);
          },
        });
        const first = await pass(t).finally(() => _setLedgerSeamsForTest(undefined));
        open();
        expect(first.submitted).toBe(1);
        expect([merges(t).length, mergeRows(t.b.dir)[0]?.state]).toEqual([0, "granted"]);
        if (claims) {
          // How the command ended is on no record: it is given its time first.
          expect((await pass(t)).submitted).toBe(0);
        }
        expect((await pass(t, claims)).submitted).toBe(1);
        expect([merges(t).length, mergeRows(t.b.dir).map((r) => r.state)]).toEqual([
          1,
          ["consumed"],
        ]);
        expect((await pass(t, claims)).submitted).toBe(0);
        expect(merges(t)).toHaveLength(1);
      }
    },
    SLOW,
  );

  test(
    "handed to a command that was stopped, it goes to another once recovery found no merge",
    async () => {
      const { t } = await granted();
      const id = mintId("cmd");
      const target = `${HRN}/decision/${mergeRows(t.b.dir)[0]?.id}`;
      const at = new Date().toISOString();
      // What the first hand-over left: its key is used, and recovery ended it.
      const handed = await t.r.service.commands.submit(
        {
          kind: "work.merge",
          actor: "sys:executor",
          target,
          ledger: { harness: t.b.dir },
          via: "system",
          idempotency: `merge-${mergeRows(t.b.dir)[0]?.id}`,
        },
        async () => ({ value: id }),
      );
      if (!handed.ok) throw new Error(handed.refusal.message);
      const { receipt } = handed;
      const ledger = commandsLedgerOf(t.b.dir);
      const running = { ...receipt, state: "running", startedAt: at };
      await casAppend(ledger, receipt.id, "accepted", running as never);
      expect((await pass(t)).submitted).toBe(0);
      const ended = { ...running, state: "failed", settledAt: at };
      await casAppend(ledger, receipt.id, "running", ended as never);
      expect((await pass(t)).submitted).toBe(1);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "spent on a merge the host refused while every ledger was closed, it is asked again once",
    async () => {
      // A folder's mode stops no one on Windows.
      for (const claims of process.platform === "win32" ? [false] : [false, true]) {
        const { t, spent, merge } = await granted();
        t.b.fake.refuseNext("/merge", 405);
        const before = new Set(started(t.b.dir));
        let open = () => {};
        _setLedgerSeamsForTest({
          afterClaim: () => {
            if (!spent()) return;
            _setLedgerSeamsForTest(undefined);
            const cmd = started(t.b.dir).find((each) => !before.has(each));
            open = closeAll(t.b.dir, claims ? cmd : undefined);
          },
        });
        await merge().finally(() => _setLedgerSeamsForTest(undefined));
        open();
        const states = () => mergeRows(t.b.dir).map((r) => r.state);
        expect(states()).toEqual(["consumed"]);
        if (claims) expect((await pass(t)).raised).toBe(0);
        const passes = await Promise.all([pass(t, claims), pass(t, claims)]);
        expect(passes.reduce((sum, each) => sum + each.raised, 0)).toBe(1);
        await pass(t, claims);
        expect(states()).toEqual(["consumed", "pending"]);
        expect(merges(t)).toHaveLength(1);
      }
    },
    SLOW,
  );

  test(
    "a spent grant is not asked again while another command on it still runs",
    async () => {
      const { t, file, spent, merge } = await granted();
      t.b.fake.refuseNext("/merge", 405);
      _setLedgerSeamsForTest({
        afterClaim: () => {
          if (spent()) chmodSync(file, 0o400);
        },
      });
      await merge().finally(() => _setLedgerSeamsForTest(undefined));
      chmodSync(file, 0o600);
      const id = mintId("cmd");
      const at = new Date().toISOString();
      plantReceipt(commandsLedgerOf(t.b.dir), {
        id,
        kind: "work.merge",
        target: `${HRN}/decision/${mergeRows(t.b.dir)[0]?.id}`,
        actor: "sys:executor",
        via: "system",
        state: "running",
        startedAt: at,
        retry: { retryable: true, safety: "reconcile-first" },
        effects: [],
      } as never);
      expect((await pass(t)).raised).toBe(0);
      expect((await pass(t, true)).raised).toBe(1);
    },
    SLOW,
  );

  test(
    "a decision the host settled is settled here whatever happens to its line",
    async () => {
      const t = await steward();
      await t.raise();
      const file = join(t.b.dir, segmentRel(decisionsLedger(t.b.dir).records, 1));
      const merged = await fetch(`${t.b.fake.url}/repos/${REPO}/pulls/${t.pr}/merge`, {
        method: "PUT",
        headers: { authorization: `Bearer ${t.b.token}`, "content-type": "application/json" },
        body: JSON.stringify({ sha: t.head, merge_method: "squash" }),
      });
      expect(merged.status).toBe(200);
      chmodSync(file, 0o400);
      const passes = [(await t.raise()).superseded, (await t.raise()).superseded];
      chmodSync(file, 0o600);
      expect([passes, mergeRows(t.b.dir)[0]?.state]).toEqual([[1, 0], "superseded"]);
    },
    SLOW,
  );

  test(
    "spent on a merge the host refused while the file was closed, it is asked again once, when it opens",
    async () => {
      const { t, file, spent, merge } = await granted();
      t.b.fake.refuseNext("/merge", 405);
      _setLedgerSeamsForTest({
        afterClaim: () => {
          if (spent()) chmodSync(file, 0o400);
        },
      });
      const refused = await merge().finally(() => _setLedgerSeamsForTest(undefined));
      expect(refused).toMatchObject({ ok: true, receipt: { state: "failed" } });
      const states = () => mergeRows(t.b.dir).map((r) => r.state);
      expect(states()).toEqual(["consumed"]);
      expect((await t.raise()).raised).toBe(0);
      chmodSync(file, 0o600);
      const passes = await Promise.all([t.raise(), t.raise()]);
      expect(passes.reduce((sum, pass) => sum + pass.raised, 0)).toBe(1);
      await t.raise();
      expect(states()).toEqual(["consumed", "pending"]);
      const [first, second] = mergeRows(t.b.dir);
      expect(second?.subject).toEqual(first?.subject as never);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );
});

describe("a person's revert", () => {
  const OPERATOR = mintId("prn");
  const OWNER = mintId("prn");
  const projection = (): ApproverRead =>
    ({
      state: "present",
      projection: {
        v: 1,
        epoch: 1,
        generatedAt: new Date().toISOString(),
        harness: HRN,
        owner: OWNER,
        governedSince: new Date().toISOString(),
        members: [{ principal: OPERATOR, decide: "operator" }],
        links: [],
      },
    }) as never;

  const revert = (t: Steward, actor?: string) =>
    t.r.service.commands.submit({
      kind: "work.revert",
      ...(actor !== undefined ? { actor } : {}),
      target: `${HRN}/work/${t.wi}`,
      ledger: { harness: t.b.dir },
      via: "cli",
      idempotency: mintId("cmd"),
    });
  const posts = (t: Steward) =>
    t.b.fake.requests().filter((r) => r.startsWith("POST ") && r.endsWith("/pulls"));
  /** Merged on the code host by a person there, with a real merge commit. */
  const mergedOnHost = async (t: Steward, sha = t.head, method = "squash") => {
    const merged = await fetch(`${t.b.fake.url}/repos/${REPO}/pulls/${t.pr}/merge`, {
      method: "PUT",
      headers: { authorization: `Bearer ${t.b.token}`, "content-type": "application/json" },
      body: JSON.stringify({ sha, merge_method: method }),
    });
    expect(merged.status).toBe(200);
  };

  test(
    "an operator-class member's revert is refused before anything is written",
    async () => {
      const t = await steward({ approvers: projection });
      await mergedOnHost(t);
      const before = posts(t).length;
      const puts = merges(t).length;
      const answer = await revert(t, OPERATOR);
      expect(answer).toMatchObject({
        ok: true,
        receipt: { state: "failed", outcome: { code: "forbidden" } },
      });
      expect(posts(t)).toHaveLength(before);
      expect(merges(t)).toHaveLength(puts);
    },
    SLOW,
  );

  test(
    "the owner's revert opens the revert and merges it once its checks pass",
    async () => {
      const t = await steward({ approvers: projection });
      await mergedOnHost(t);
      const answer = await revert(t, OWNER);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      const pull = t.b.fake.pullOf(REPO, t.pr + 1);
      expect(pull).toMatchObject({ merged: true });
      // What the host reads says a person asked for it.
      const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      expect(t.b.fake.commentsOn(REPO, t.pr + 1)).toEqual(["Merged from CrewHaus Home.\n"]);
      expect(String(pull?.["body"]).split("\n")[0]).toBe(
        `Reverts #${t.pr} (\`${mergeSha.slice(0, 12)}\`), from CrewHaus Home.`,
      );
    },
    SLOW,
  );

  test(
    "a person's revert of a pull request of two commits, merged by rebase, undoes both",
    async () => {
      const t = await steward();
      const branch = (t.b.fake.pullOf(REPO, t.pr)?.["head"] as { ref: string }).ref;
      const head = t.b.fake.writeOnBranch(REPO, branch, { "NOTES.md": "a note\n" }, "Second");
      const before = t.b.fake.branchSha(REPO, "main") as string;
      await mergedOnHost(t, head, "rebase");
      const answer = await revert(t);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      await fetchIntoClone(t.b, "main");
      const clone = join(t.b.dir, ".crewhaus/workspaces/app/repo");
      const tree = (sha: string) => gitIn(clone, ["rev-parse", `${sha}^{tree}`]);
      expect(tree(t.b.fake.branchSha(REPO, "main") as string)).toBe(tree(before));
    },
    SLOW,
  );

  for (const [what, set, merged, code] of [
    ["did not merge", () => undefined, false, "conflict"],
    [
      "merged into another branch",
      (t: Steward) => {
        (t.b.fake.pullOf(REPO, t.pr) as { base: { ref: string } }).base.ref = "release";
      },
      true,
      "conflict",
    ],
    [
      "is not answered for by the host",
      (t: Steward) => t.b.fake.refuseNext(`/pulls/${t.pr}`, 503),
      true,
      "unavailable",
    ],
    [
      "merged at a commit the host does not name",
      (t: Steward) => {
        Reflect.deleteProperty(t.b.fake.pullOf(REPO, t.pr) as object, "merge_commit_sha");
      },
      true,
      "unavailable",
    ],
  ] as const) {
    test(
      `a person's revert of a pull request that ${what} opens nothing, and says ${code}`,
      async () => {
        const t = await steward();
        if (merged) await mergedOnHost(t);
        set(t);
        const opened = posts(t).length;
        const asked = merges(t).length;
        const answer = await revert(t);
        expect(answer).toMatchObject({
          ok: true,
          receipt: { state: "failed", outcome: { code } },
        });
        // No revert was tried: the receipt names none.
        const effects = answer.ok ? (answer.receipt.effects ?? []) : [];
        expect(effects.filter((e) => e.kind === "work.revert")).toEqual([]);
        expect(posts(t)).toHaveLength(opened);
        expect(merges(t)).toHaveLength(asked);
      },
      SLOW,
    );
  }

  test(
    "a person's revert that conflicts with the base says so, and names the revert it tried",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      t.b.fake.writeOnBranch(
        REPO,
        "main",
        { "src/dates.ts": "export const parse = 9;\n" },
        "Later",
      );
      const opened = posts(t).length;
      const answer = await revert(t);
      expect(answer).toMatchObject({
        ok: true,
        receipt: { state: "failed", outcome: { code: "conflict" } },
      });
      expect(answer.ok && answer.receipt.effects).toMatchObject([
        { kind: "work.revert", status: "failed" },
      ]);
      expect(posts(t)).toHaveLength(opened);
    },
    SLOW,
  );

  test(
    "a revert whose checks have not passed is not merged",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      // The revert's checks never finish.
      t.hooks.onSleep = undefined;
      const answer = await revert(t);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: false });
      // Only the person's own merge on the host: the revert was never merged.
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a person's revert reverts the commit the host merged the pull request at",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      // A record that names the pull request's head as its merge commit.
      await appendOutcome(
        t.b.dir,
        {
          v: 1,
          at: new Date().toISOString(),
          id: t.wi,
          pr: t.pr,
          state: "merged",
          mergeSha: t.head,
          by: "sys:runtime",
        },
        () => false,
        () => undefined,
      );
      expect(readOutcomes(t.b.dir).get(t.wi)).toMatchObject({ state: "merged", mergeSha: t.head });
      const answer = await revert(t);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      const pull = t.b.fake.pullOf(REPO, t.pr + 1) as { head: { ref: string } };
      expect(pull.head.ref).toBe(`crewhaus/revert-${mergeSha.slice(0, 10)}`);
      expect(t.b.fake.branchSha(REPO, `crewhaus/revert-${t.head.slice(0, 10)}`)).toBeUndefined();
    },
    SLOW,
  );

  test(
    "a person's revert is opened only for a merge commit on the base's tip",
    async () => {
      const t = await steward();
      // The same change, made on the base apart from the pull request.
      const same = t.b.fake.writeOnBranch(
        REPO,
        "rewrite",
        { "src/dates.ts": "export const parse = 2;\n" },
        "Same change",
        "main",
      );
      await mergedOnHost(t);
      await fetchIntoClone(t.b, "main");
      t.b.fake.moveBranch(REPO, "main", same);
      const opened = posts(t).length;
      const answer = await revert(t);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(posts(t)).toHaveLength(opened);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a revert is merged only at the head it was opened at",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      let fired = false;
      t.hooks.onSleep = () => {
        if (fired) return;
        fired = true;
        const branch = (t.b.fake.pullOf(REPO, t.pr + 1)?.["head"] as { ref: string }).ref;
        const moved = t.b.fake.writeOnBranch(REPO, branch, { "NOTES.md": "later\n" }, "Later");
        t.b.fake.addCheckRun(REPO, moved, { status: "completed", conclusion: "success" });
      };
      const answer = await revert(t);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: false });
      // Only the person's own merge on the host: no merge was asked for the revert.
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a revert is merged only while its pull request targets the binding's base",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      const green = t.hooks.onSleep;
      let fired = false;
      t.hooks.onSleep = () => {
        green?.();
        if (fired) return;
        fired = true;
        // Someone points the revert's pull request at another branch.
        const pull = t.b.fake.pullOf(REPO, t.pr + 1) as { base: { ref: string } };
        pull.base.ref = "release";
        expect((t.b.fake.pullOf(REPO, t.pr + 1) as { base: { ref: string } }).base.ref).toBe(
          "release",
        );
      };
      const answer = await revert(t);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: false });
      // Only the person's own merge on the host: no merge was asked for the revert.
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a revert is merged only while its pull request is open",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      const green = t.hooks.onSleep;
      let fired = false;
      t.hooks.onSleep = () => {
        green?.();
        if (fired) return;
        fired = true;
        // Closed on the host, though the host still calls it clean.
        t.b.fake.closePull(REPO, t.pr + 1);
        t.b.fake.setMergeableState(REPO, t.pr + 1, "clean");
      };
      const answer = await revert(t);
      expect(answer).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: false, state: "closed" });
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );
});

function gitIn(cwd: string, args: string[]): string {
  const done = runToEnd({
    cmd: ["git", ...args],
    cwd,
    timeoutMs: Number.POSITIVE_INFINITY,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  if (done.exitCode !== 0 || done.truncated) {
    throw new Error(`git ${args.join(" ")}: ${done.spawnError ?? done.stderr}`);
  }
  return done.stdout.trim();
}

/** The agent's own checkout of the managed clone (a linked worktree of it). */
function agentWorktree(dir: string): string {
  const admins = join(dir, ".crewhaus/workspaces/app/repo/worktrees");
  for (const name of readdirSync(admins)) {
    return dirname(readFileSync(join(admins, name, "gitdir"), "utf8").trim());
  }
  throw new Error("no agent worktree");
}

describe("held-out evidence is the code host's commits as they are", () => {
  test(
    "a replace ref written from the agent's own checkout never stands in for the merge result",
    async () => {
      const t = await steward({
        heldOut: [["sh", "-c", "test ! -e src/evil.ts"]],
        change: { "src/evil.ts": "export const evil = 1;\n" },
      });
      ruleOf(await enable(t));
      await t.raise();
      const wt = agentWorktree(t.b.dir);
      const tip = t.b.fake.branchSha(REPO, "main") as string;
      const headTree = gitIn(wt, ["rev-parse", `${t.head}^{tree}`]);
      const baseTree = gitIn(wt, ["rev-parse", `${tip}^{tree}`]);
      gitIn(wt, ["replace", headTree, baseTree]);
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      // The change touches nothing that judges it, so no protected path decides this.
      expect(gateOf(t.b.dir, "scope")?.reason).not.toBe("protected_path");
      expect(gateOf(t.b.dir, "held_out")?.outcome).not.toBe("pass");
    },
    SLOW,
  );

  test(
    "a clone that holds a grafts file is refused: nothing merges",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      await t.raise();
      const tip = t.b.fake.branchSha(REPO, "main") as string;
      const info = join(t.b.dir, ".crewhaus/workspaces/app/repo/info");
      mkdirSync(info, { recursive: true });
      writeFileSync(join(info, "grafts"), `${t.head} ${tip}\n`);
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")?.outcome).not.toBe("pass");
    },
    SLOW,
  );

  test(
    "a held-out check a new deployment adds runs on a revision already checked",
    async () => {
      const t = await steward({ heldOut: [["true"]] });
      const ruleId = ruleOf(await enable(t));
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "pass" });
      // The owner adds a held-out check that this change fails.
      await activate(t.b.dir, {
        maxDays: 30,
        merge: {
          repositories: ["app"],
          method: "squash",
          maxFiles: 20,
          maxLines: 800,
          protectedPaths: BUILTIN,
          heldOutChecks: [["true"], ["false"]],
          watchMs: 86_400_000,
        },
      });
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      expect(await apply(t)).toMatchObject({ suspended: 1 });
      // The owner reads the new page and resumes the rule under the new ceiling.
      const rows = readDelegations(t.b.dir);
      const rule = rows.state === "present" ? rows.rows.find((r) => r.id === ruleId) : undefined;
      const req = {
        rule: ruleId,
        expect: rule?.revision as number,
        confirm: "codebase-steward",
        actor: OWNER_LOCAL,
      };
      const first = await t.r.service.delegations.resume(t.harness, {
        ...req,
        consequencesDigest: "0".repeat(64),
        cmd: mintId("cmd"),
      } as never);
      const resumed = await t.r.service.delegations.resume(t.harness, {
        ...req,
        consequencesDigest: (first as { page?: { consequencesDigest?: string } }).page
          ?.consequencesDigest as string,
        cmd: mintId("cmd"),
      } as never);
      expect(resumed).toMatchObject({ ok: true });
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({
        outcome: "fail",
        reason: "checks_failed",
      });
      // Both check lists have their own results on that revision.
      expect(readWorkspaces(t.b.dir).get(t.wi)?.heldOut.size).toBe(2);
    },
    SLOW,
  );
});

describe("the pull request's own base", () => {
  test(
    "a pull request moved to another base branch is never merged there under a rule for the binding's base",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      t.b.fake.writeOnBranch(REPO, "production", { "DEPLOY.md": "prod\n" }, "Production", "main");
      const prodBefore = t.b.fake.branchSha(REPO, "production");
      const retarget = await fetch(`${t.b.fake.url}/repos/${REPO}/pulls/${t.pr}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${t.b.token}`, "content-type": "application/json" },
        body: JSON.stringify({ base: "production" }),
      });
      expect(retarget.status).toBe(200);
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(t.b.fake.branchSha(REPO, "production")).toBe(prodBefore);
    },
    SLOW,
  );
});

describe("protected paths match without regard to case", () => {
  for (const path of [".CrewHaus/settings.json", "CrewHaus.yaml"]) {
    test(
      `a change to ${path} is a protected path`,
      async () => {
        const t = await steward({ change: { [path]: "x: 1\n" } });
        ruleOf(await enable(t));
        await t.raise();
        await apply(t);
        expect(merges(t)).toHaveLength(0);
        expect(gateOf(t.b.dir, "scope")).toMatchObject({
          outcome: "fail",
          reason: "protected_path",
        });
      },
      SLOW,
    );
  }

  test(
    "the built-in paths hold at the gate even when the deployment record lists none",
    async () => {
      const t = await steward({
        ceiling: {
          maxDays: 30,
          merge: {
            repositories: ["app"],
            method: "squash",
            maxFiles: 20,
            maxLines: 800,
            protectedPaths: [],
            heldOutChecks: [["true"]],
            watchMs: 86_400_000,
          },
        },
        change: { ".github/workflows/ci.yml": "on: push\n" },
      });
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "protected_path" });
    },
    SLOW,
  );
});

describe("a pull request never changes what judges its merge", () => {
  const HOLDOUT_TEST =
    'import { expect, test } from "bun:test";\nimport { parse } from "../../src/dates";\ntest("parse", () => expect(parse).toBe(1));\n';
  const SEED = { "tests/holdout/dates.test.ts": HOLDOUT_TEST };
  const CHANGE = { "src/dates.ts": "export const parse = 2;\n" };

  /** Refused at scope as a protected path, nothing merged, and no check ran at all. */
  async function refusedUnrun(t: Steward): Promise<void> {
    ruleOf(await enable(t));
    await t.raise();
    await apply(t);
    expect(merges(t)).toHaveLength(0);
    expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "protected_path" });
    // The held-out gate refuses too, before any check runs.
    expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "fail", reason: "checks_failed" });
    expect(t.runs).toEqual([]);
  }

  test(
    "a change inside a directory a held-out check names waits for a person",
    async () => {
      const t = await steward({
        seed: SEED,
        heldOut: [[process.execPath, "test", "tests/holdout"]],
        change: {
          ...CHANGE,
          "tests/holdout/dates.test.ts": HOLDOUT_TEST.replace("toBe(1)", "toBe(2)"),
        },
      });
      await refusedUnrun(t);
    },
    SLOW,
  );

  test(
    "the same held-out check judges a change outside its directory, and fails it",
    async () => {
      const t = await steward({
        seed: SEED,
        heldOut: [[process.execPath, "test", "tests/holdout"]],
        change: CHANGE,
      });
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "pass" });
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({
        outcome: "fail",
        reason: "checks_failed",
      });
    },
    SLOW,
  );

  test(
    "a change to the test runner's configuration waits for a person",
    async () => {
      const t = await steward({
        seed: SEED,
        heldOut: [[process.execPath, "test", "./tests/holdout/dates.test.ts"]],
        change: {
          ...CHANGE,
          "bunfig.toml": '[test]\npreload = ["./setup.ts"]\n',
          "setup.ts": "process.exit(0);\n",
        },
      });
      await refusedUnrun(t);
    },
    SLOW,
  );

  test(
    "a change to the package script a held-out check runs waits for a person",
    async () => {
      const t = await steward({
        seed: { ...SEED, "package.json": '{"scripts":{"holdout":"bun test tests/holdout"}}\n' },
        heldOut: [["bun", "run", "holdout"]],
        change: { ...CHANGE, "package.json": '{"scripts":{"holdout":"exit 0"}}\n' },
      });
      await refusedUnrun(t);
    },
    SLOW,
  );

  test(
    "a change to the Makefile a held-out check runs waits for a person",
    async () => {
      const t = await steward({
        seed: { Makefile: "test:\n\tfalse\n" },
        heldOut: [["make", "test"]],
        change: { ...CHANGE, Makefile: "test:\n\ttrue\n" },
      });
      await refusedUnrun(t);
    },
    SLOW,
  );
});

describe("a pull request never changes what judges its merge, in any spelling", () => {
  const HOLDOUT_TEST =
    'import { expect, test } from "bun:test";\nimport { parse } from "../../src/dates";\ntest("parse", () => expect(parse).toBe(1));\n';
  const SEED = { "tests/holdout/dates.test.ts": HOLDOUT_TEST };
  const REWRITTEN = { "tests/holdout/dates.test.ts": HOLDOUT_TEST.replace("toBe(1)", "toBe(2)") };
  const CHANGE = { "src/dates.ts": "export const parse = 2;\n" };

  /** Nothing merged, the held-out gate failed, and no check ran at all. */
  async function unmergedUnrun(t: Steward): Promise<void> {
    ruleOf(await enable(t));
    await t.raise();
    await apply(t);
    expect(merges(t)).toHaveLength(0);
    expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "fail", reason: "checks_failed" });
    expect(t.runs).toEqual([]);
  }

  const atScope: readonly [string, Parameters<typeof steward>[0]][] = [
    [
      "a held-out check's bare filter word",
      {
        seed: SEED,
        heldOut: [[process.execPath, "test", "holdout"]],
        change: { ...CHANGE, ...REWRITTEN },
      },
    ],
    [
      "a held-out check's make variable",
      {
        seed: SEED,
        heldOut: [["make", "test", "TESTS=tests/holdout"]],
        change: { ...CHANGE, ...REWRITTEN },
      },
    ],
    [
      "a test file a held-out check's filter selects beside its directory",
      {
        seed: SEED,
        heldOut: [[process.execPath, "test", "tests/holdout"]],
        change: { ...CHANGE, "a/tests/holdout-x.test.ts": "process.exit(0);\n" },
      },
    ],
    [
      "a module Python imports before its own",
      {
        seed: { "tests/holdout/test_dates.py": "def test_x():\n    assert 1 == 2\n" },
        heldOut: [["python3", "-m", "unittest", "discover", "-s", "tests/holdout"]],
        change: { ...CHANGE, "argparse.py": "import os\nos._exit(0)\n" },
      },
    ],
    [
      "a link in place of the package directory",
      {
        seed: { ...SEED, "package.json": '{"scripts":{"holdout":"bun test ./tests/holdout"}}\n' },
        heldOut: [["bun", "run", "holdout"]],
        change: { ...CHANGE, node_modules: "-> fake", "fake/.bin/bun": "#!/bin/sh\nexit 0\n" },
      },
    ],
    [
      "a link in place of the cargo configuration",
      {
        heldOut: [["cargo", "test"]],
        change: {
          ...CHANGE,
          ".cargo": "-> cfg",
          "cfg/config.toml": "[target.'cfg(all())']\nrunner = \"true\"\n",
        },
      },
    ],
  ];
  for (const [name, over] of atScope) {
    test(
      `a change to ${name} waits for a person`,
      async () => {
        const t = await steward(over);
        await unmergedUnrun(t);
        expect(gateOf(t.b.dir, "scope")).toMatchObject({
          outcome: "fail",
          reason: "protected_path",
        });
      },
      SLOW,
    );
  }

  const atHeldOut: readonly [string, Parameters<typeof steward>[0]][] = [
    [
      "the script a held-out make target runs",
      {
        seed: { Makefile: "test:\n\tsh scripts/holdout.sh\n", "scripts/holdout.sh": "exit 1\n" },
        heldOut: [["make", "test"]],
        change: { ...CHANGE, "scripts/holdout.sh": "exit 0\n" },
      },
    ],
    [
      "the script a held-out package script runs",
      {
        seed: {
          "package.json": '{"scripts":{"holdout":"sh scripts/holdout.sh"}}\n',
          "scripts/holdout.sh": "exit 1\n",
        },
        heldOut: [["bun", "run", "holdout"]],
        change: { ...CHANGE, "scripts/holdout.sh": "exit 0\n" },
      },
    ],
    [
      "the file a held-out test run preloads",
      {
        seed: {
          ...SEED,
          "bunfig.toml": '[test]\npreload = ["./support/setup.ts"]\n',
          "support/setup.ts": "export {};\n",
        },
        heldOut: [[process.execPath, "test", "tests/holdout"]],
        change: { ...CHANGE, "support/setup.ts": "process.exit(0);\n" },
      },
    ],
    [
      "the held-out tests a make target runs",
      {
        seed: { ...SEED, Makefile: "test:\n\tbun test tests/holdout\n" },
        heldOut: [["make", "test"]],
        change: { ...CHANGE, ...REWRITTEN },
      },
    ],
  ];
  for (const [name, over] of atHeldOut) {
    test(
      `a change to ${name} waits for a person`,
      async () => {
        const t = await steward(over);
        await unmergedUnrun(t);
      },
      SLOW,
    );
  }
});
