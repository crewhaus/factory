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
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type DelegationTermsRequest, mintId } from "@crewhaus/control-contract";
import { CONSEQUENCE_TEMPLATES, RULE_PATH_RE } from "@crewhaus/control-contract/delegation";
import {
  _setIoTapForTest,
  _setRollBytesForTest,
  append,
  appendDelegationLog,
  casAppend,
  clearWorkspaceBindings,
  decisionsLedger,
  delegationLogLedger,
  deploymentsLedger,
  foldStates,
  openActionDecision,
  readActionDecisions,
  readClaim,
  readDelegationLog,
  readDelegations,
  segmentRel,
  writeHarnessIdentity,
  writeOperatorRecord,
} from "@crewhaus/control-records";
import type { ApproverRead } from "@crewhaus/control-records";
import { BUILTIN_PROTECTED_PATHS, MERGE_LIST_ENTRY_RE } from "@crewhaus/ir";
import { foldReadOnly } from "@crewhaus/session-store";
import { type MergeMethod, skipsChecks } from "@crewhaus/tool-codehost/pulls";
import { runToEnd } from "@crewhaus/tool-safety/run-to-end";
import { readAttempts, readOutcomes, readWorkspaces } from "@crewhaus/tool-work/work-items";
import { testFacts } from "../../attention/src/__test__/fleet";
import { mergeWhyText } from "../../attention/src/adapters/decisions";
import { assembleInbox, foldHarness } from "../../attention/src/fold";
import { _setLedgerSeamsForTest } from "../../control-records/src/ledger";
import {
  NOT_ACTIVE_BINDINGS,
  NO_BINDINGS,
  writeBindings,
} from "../../tool-work/src/workspace/bindings";
import type { CheckRunner } from "../../tool-work/src/workspace/checks";
import { appendAttempt, appendOutcome } from "../../tool-work/src/workspace/records";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import {
  type Bench,
  HARNESS,
  OTHER_SPEC_HASH,
  REPO,
  SPEC_HASH,
  TEXT,
  TOKEN_VARIABLE,
  aroundGit,
  bench,
  commitFiles,
  fetchIntoClone,
  hostMessage,
  hostRunner,
} from "../../tool-work/src/workspace/test-helpers";
import { workspaceView } from "../../tool-work/src/workspace/view";
import { AREA_RUNTIMES } from "./areas";
import type { DecisionActor } from "./decisions";
import type { DelegationHarness } from "./delegations";
import type { AreaRuntime } from "./executor";
import { commandsLedgerOf } from "./ledgers";
import {
  CHECKS_SETTLE_MS,
  type MergeDeps,
  createMergeAction,
  mergeItemOf,
  mergeRevisionOf,
  mergeViewOf,
  raiseMergeDecisions,
} from "./merges";
import { IDENTITY, park, plantHomeUrl, plantReceipt, removeTempDirs, rig } from "./test-helpers";
import { workspaceCommands } from "./workspaces";

const SLOW = 90_000; // real git children, a loopback host and every gate

const HRN = "hrn_0123456789abcdef";
const POLICY = `sha256:${"1".repeat(64)}`;
const OWNER_LOCAL: DecisionActor = { kind: "local", identity: IDENTITY };

const benches: Bench[] = [];
afterEach(async () => {
  _setIoTapForTest(undefined);
  for (const b of benches.splice(0)) await b.stop();
  removeTempDirs();
});

const BUILTIN = BUILTIN_PROTECTED_PATHS;

/** The list the ceiling holds unless a test says otherwise. */
const PRODUCT: readonly string[] = ["src/**/*.ts"];

/** What a pull request writes over its base; `null` removes a file. */
type Change = Readonly<Record<string, string | null>>;
const PRODUCT_CHANGE: Change = { "src/dates.ts": "export const parse = 2;\n" };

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
    readonly change?: Change;
    /** The files the ceiling lets a merge change; {@link PRODUCT} by default. */
    readonly mayChange?: readonly string[];
    /** The ceiling's own protected paths, after the built-in ones. */
    readonly protectedPaths?: readonly string[];
    /** Files on the base before the pull request is opened. */
    readonly seed?: Readonly<Record<string, string>>;
    /** The head's check runs; one success by default. */
    readonly headChecks?: readonly { status: string; conclusion?: string }[];
    readonly checkRunner?: CheckRunner | null;
    readonly draft?: boolean;
    /** Who may decide, as Home reads it; the harness's own projection by default. */
    readonly approvers?: (harnessDir: string) => ApproverRead;
    /** The repositories the ceiling allows merging into; `app` by default. */
    readonly repositories?: readonly string[];
    /** How the ceiling merges; a squash by default. */
    readonly method?: MergeMethod;
    /** The title the harness gives its pull request, which its commit starts with too. */
    readonly title?: string;
    /** Home's own configured address. */
    readonly homeUrl?: string;
  } = {},
) {
  const b = await bench(undefined, over.seed);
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
  writeBindings(b.dir, { ...b.bindings, specHash: SPEC_HASH });
  writeFileSync(join(b.dir, ".env"), `${TOKEN_VARIABLE}=${b.token}\n`, { mode: 0o600 });
  writeHarnessIdentity(b.dir, { id: HRN, slug: "codebase-steward" });
  const runs: { argv: readonly string[]; worktree: string }[] = [];
  const deps: MergeDeps = {
    now: () => Date.now(),
    engine: {
      env: b.env,
      checkRunner:
        over.checkRunner === undefined
          ? hostRunner(runs as never)
          : over.checkRunner === null
            ? null
            : over.checkRunner,
    },
  };
  const r = rig({
    harness: b.dir,
    areas: withMerge(deps),
    ...(over.approvers !== undefined ? { approvers: over.approvers } : {}),
    ...(over.homeUrl !== undefined ? { homeUrl: over.homeUrl } : {}),
  });
  r.clock.now = Date.now();
  const merge = {
    repositories: [...(over.repositories ?? ["app"])],
    method: over.method ?? "squash",
    maxFiles: 20,
    maxLines: 800,
    mayChange: [...(over.mayChange ?? PRODUCT)],
    protectedPaths: [...BUILTIN, ...(over.protectedPaths ?? [])],
    heldOutChecks: (over.heldOut ?? [["true"]]).map((argv) => [...argv]),
    watchMs: 86_400_000,
  };
  const ceiling = over.ceiling === undefined ? { maxDays: 30, merge } : over.ceiling;
  await activate(b.dir, ceiling);
  const engine = b.engine({ bindings: () => b.bindings });
  /** Publish one more item's change as a pull request whose head has these check runs. */
  const publishChange = async (change: Change) => {
    const wi = await b.item();
    const opened = await engine.open(wi, { actor: HARNESS });
    if (!opened.ok) throw new Error(opened.message);
    for (const [path, text] of Object.entries(change)) {
      const at = join(b.dir, opened.worktree, path);
      if (text === null || text.startsWith("-> ")) rmSync(at, { force: true });
      if (text === null) continue;
      // `-> target` is a symbolic link to `target`.
      if (text.startsWith("-> ")) symlinkSync(text.slice(3), at);
      else b.write(opened.worktree, path, text);
    }
    const text = over.title !== undefined ? { ...TEXT, title: over.title } : TEXT;
    const published = await b.publish(engine, wi, { text });
    if (!published.ok || published.state !== "done") {
      throw new Error(`publish: ${JSON.stringify(published)}`);
    }
    const pr = published.pr as number;
    const head = (b.fake.pullOf(REPO, pr)?.["head"] as { sha: string }).sha;
    for (const run of over.headChecks ?? [{ status: "completed", conclusion: "success" }]) {
      b.fake.addCheckRun(REPO, head, run);
    }
    return { wi, pr, head };
  };
  const { wi, pr, head } = await publishChange(over.change ?? PRODUCT_CHANGE);
  const harness: DelegationHarness = { dir: b.dir, id: HRN, name: "codebase-steward" };
  const raise = () => raiseMergeDecisions(b.dir, { ...deps, submit: r.service.commands.submit });
  return { b, r, deps, wi, pr, head, harness, runs, raise, publishChange, merge };
}

let deployed = 0;
async function activate(dir: string, ceiling: Record<string, unknown> | null): Promise<void> {
  deployed += 1;
  const id = mintId("dep", { now: Date.now() + deployed });
  const row = {
    id,
    harness: HRN,
    artifact: {
      digest: "d".repeat(64),
      specHash: SPEC_HASH,
      shape: "cli",
      entry: "dist/agent.ts",
    },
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

/** The commit a revert's pull request is at: the first one after the harness's own. */
const revertHead = (t: Steward) =>
  (t.b.fake.pullOf(REPO, t.pr + 1)?.["head"] as { sha: string }).sha;
/** The revert's own checks pass. */
const greenRevert = (t: Steward) =>
  t.b.fake.addCheckRun(REPO, revertHead(t), { status: "completed", conclusion: "success" });
/** One pass, this long after the last. */
const later = (t: Steward, ms = 60_000) => {
  t.r.clock.now += ms;
  return apply(t);
};
/** The pass that opens a rollback, then, once the revert's checks pass, the one that ends it. */
async function rollBack(t: Steward) {
  expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
  greenRevert(t);
  return later(t);
}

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
      { change: { ".gitlab-cı.yml": "stages: []\n" } },
      "scope",
      "fail",
      "protected_path",
    ],
    [
      "a CI workflow in another spelling of the same directory",
      { change: { ".gıthub/workflows/ci.yml": "on: push\n" } },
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
    "one whose checks fail lets none through: the pass that finds it rolls it back and merges nothing",
    async () => {
      const { t, first } = await waiting();
      t.b.fake.addCheckRun(REPO, first, { status: "completed", conclusion: "failure" });
      expect(await later(t)).toMatchObject({ decided: 0, rolledBack: 0, rollbackFailed: 0 });
      expect(merges(t)).toHaveLength(1);
      expect(gateOf(t.b.dir, "one_at_a_time")).toMatchObject({ outcome: "pending" });
      expect(events(t.b.dir)).toContain("rollback-pending");
      const revert = (t.b.fake.pullOf(REPO, t.pr + 2)?.["head"] as { sha: string }).sha;
      t.b.fake.addCheckRun(REPO, revert, passed);
      expect(await later(t)).toMatchObject({ decided: 0, rolledBack: 1 });
      // The merge and its revert, and nothing of the one that waits.
      expect(merges(t)).toHaveLength(2);
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ state: "open", merged: false });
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
      const summary = await rollBack(t);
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
      await apply(t);
      greenRevert(t);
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
      expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });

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
      expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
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
      expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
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
        expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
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
      expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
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
      expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
      for (const run of [...runs(100, "success"), ...runs(1, "failure")]) {
        t.b.fake.addCheckRun(REPO, revertHead(t), run);
      }
      // The failing read ends it, not the time limit: the clock has not moved.
      expect(await apply(t)).toMatchObject({ rollbackFailed: 1 });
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
      expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ title: `Revert #${t.pr}` });
    },
    SLOW,
  );
});

describe("a rollback is followed until its revert's own checks settle", () => {
  const lines = (t: Steward) => {
    const read = readDelegationLog(t.b.dir);
    return read.state === "present" ? read.lines : [];
  };
  const ruleRow = (t: Steward, id: string) => {
    const read = readDelegations(t.b.dir);
    return read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
  };
  const reverts = (t: Steward) => receiptsOf(t.b.dir).filter((r) => r["kind"] === "work.revert");
  const posts = (t: Steward) =>
    t.b.fake.requests().filter((r) => r.startsWith("POST ") && r.endsWith("/pulls")).length;
  const view = (t: Steward) => mergeViewOf(t.b.dir, HRN, t.wi, Date.now());
  const none = { rolledBack: 0, rollbackFailed: 0 };

  /** A merge under a rule whose base's checks then failed. */
  async function regressed(t: Steward) {
    const rule = ruleOf(await enable(t));
    await t.raise();
    await apply(t);
    const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
    t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
    const watched = lines(t).find((l) => l.event === "watch-started")?.cmd as string;
    return { rule, mergeSha, watched };
  }
  /** The same, after the pass that opened the revert, whose check runs now. */
  async function rolling(over: Parameters<typeof steward>[0] = {}) {
    const t = await steward(over);
    const made = await regressed(t);
    expect(await apply(t)).toMatchObject({ ...none, suspended: 1 });
    t.b.fake.addCheckRun(REPO, revertHead(t), { status: "in_progress" });
    const line = lines(t).find((l) => l.event === "rollback-pending");
    const until = Date.parse(String(line?.watch?.["until"]));
    return { t, ...made, line, until };
  }

  test(
    "while a check runs the revert stays open and its rule is paused; once it passes, one merge ends it",
    async () => {
      const { t, rule, watched, line, until } = await rolling();
      expect(line).toMatchObject({
        cmd: watched,
        reason: "regression",
        watch: { pr: t.pr + 1, headSha: revertHead(t) },
      });
      expect(until - Date.parse(line?.at as string)).toBe(CHECKS_SETTLE_MS);
      expect(ruleRow(t, rule)).toMatchObject({ state: "suspended", reason: "rollback-pending" });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ state: "open", merged: false });
      expect(view(t)).toMatchObject({ state: "merged", watch: "rolling-back", revertPr: t.pr + 1 });
      expect(view(t)?.watchUntil).toBeUndefined();
      const [log, receipts, opened] = [lines(t).length, receiptsOf(t.b.dir).length, posts(t)];
      for (let n = 0; n < 3; n += 1) expect(await later(t)).toMatchObject(none);
      expect([lines(t).length, receiptsOf(t.b.dir).length]).toEqual([log, receipts]);
      expect(merges(t)).toHaveLength(1);
      greenRevert(t);
      expect(await later(t)).toMatchObject({ rolledBack: 1, rollbackFailed: 0 });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: true });
      expect(merges(t)).toHaveLength(2);
      expect(ruleRow(t, rule)).toMatchObject({ state: "suspended", reason: "rolled-back" });
      expect(view(t)).toMatchObject({ state: "reverted", revertPr: t.pr + 1 });
      expect(posts(t)).toBe(opened);
      // Over: nothing more is read, written or merged for it.
      const end = lines(t).length;
      expect(await later(t)).toMatchObject(none);
      expect([lines(t).length, merges(t).length]).toEqual([end, 2]);
    },
    SLOW,
  );

  test(
    "a revert already open with its checks passed is merged by the pass that finds the failure",
    async () => {
      const t = await steward();
      const { mergeSha } = await regressed(t);
      const engine = t.b.engine({ bindings: () => t.b.bindings });
      const opened = await engine.openRevert(t.wi, {
        pr: t.pr,
        mergeSha,
        by: "rule",
        failing: [],
        actor: HARNESS,
      });
      expect(opened).toMatchObject({ state: "opened", pr: t.pr + 1 });
      greenRevert(t);
      const asked = posts(t);
      expect(await apply(t)).toMatchObject({ rolledBack: 1 });
      expect([merges(t).length, posts(t), reverts(t).length]).toEqual([2, asked, 2]);
    },
    SLOW,
  );

  test(
    "a host that calls the revert blocked while its check runs is waited for",
    async () => {
      const { t } = await rolling();
      for (const state of ["blocked", "behind", "unstable", "unknown"]) {
        t.b.fake.setMergeableState(REPO, t.pr + 1, state);
        expect(await later(t)).toMatchObject(none);
      }
      greenRevert(t);
      t.b.fake.setMergeableState(REPO, t.pr + 1, "clean");
      expect(await later(t)).toMatchObject({ rolledBack: 1 });
      expect(merges(t)).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "a check that fails on the revert ends the rollback on the next pass, whatever its time",
    async () => {
      const { t, rule } = await rolling();
      t.b.fake.addCheckRun(REPO, revertHead(t), { status: "completed", conclusion: "failure" });
      expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 1 });
      expect(merges(t)).toHaveLength(1);
      expect(ruleRow(t, rule)).toMatchObject({ state: "suspended", reason: "rollback-failed" });
      expect(view(t)).toMatchObject({ state: "revert-failed", revertPr: t.pr + 1 });
    },
    SLOW,
  );

  test(
    "a revert that never settles is a person's once its time is up, and not before",
    async () => {
      const { t, until } = await rolling();
      t.r.clock.now = until - 1;
      expect(await apply(t)).toMatchObject(none);
      t.r.clock.now = until;
      expect(await apply(t)).toMatchObject({ rollbackFailed: 1 });
      expect(await later(t)).toMatchObject(none);
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a merge the host does not confirm is asked again before the time is up, and not after",
    async () => {
      const refused = (t: Steward) => t.b.fake.refuseNext(`/pulls/${t.pr + 1}/merge`, 503);
      const { t } = await rolling();
      greenRevert(t);
      refused(t);
      expect(await later(t)).toMatchObject(none);
      expect(await later(t)).toMatchObject({ rolledBack: 1 });
      expect(merges(t)).toHaveLength(3);

      const late = await rolling();
      greenRevert(late.t);
      refused(late.t);
      late.t.r.clock.now = late.until;
      expect(await apply(late.t)).toMatchObject({ rolledBack: 0, rollbackFailed: 1 });
      expect(await later(late.t)).toMatchObject(none);
      expect(merges(late.t)).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "a revert that is ready merges also after its time, when Home was off meanwhile",
    async () => {
      const { t, until } = await rolling();
      greenRevert(t);
      t.r.clock.now = until + 3_600_000;
      expect(await apply(t)).toMatchObject({ rolledBack: 1, rollbackFailed: 0 });
    },
    SLOW,
  );

  for (const [what, change] of [
    [
      "is at another commit",
      (t: Steward) => {
        const branch = (t.b.fake.pullOf(REPO, t.pr + 1)?.["head"] as { ref: string }).ref;
        const moved = t.b.fake.writeOnBranch(REPO, branch, { "NOTES.md": "later\n" }, "Later");
        t.b.fake.addCheckRun(REPO, moved, { status: "completed", conclusion: "success" });
      },
    ],
    [
      "was merged at another commit",
      (t: Steward) => {
        const branch = (t.b.fake.pullOf(REPO, t.pr + 1)?.["head"] as { ref: string }).ref;
        t.b.fake.writeOnBranch(REPO, branch, { "NOTES.md": "later\n" }, "Later");
        t.b.fake.mergePull(REPO, t.pr + 1);
      },
    ],
    [
      "targets another base",
      (t: Steward) => {
        (t.b.fake.pullOf(REPO, t.pr + 1) as { base: { ref: string } }).base.ref = "release";
      },
    ],
    ["was closed", (t: Steward) => t.b.fake.closePull(REPO, t.pr + 1)],
    [
      "conflicts with its base",
      (t: Steward) => t.b.fake.setMergeableState(REPO, t.pr + 1, "dirty"),
    ],
    [
      "is on another branch than the revert's, though merged",
      (t: Steward) => {
        t.b.fake.mergePull(REPO, t.pr + 1);
        const pull = t.b.fake.pullOf(REPO, t.pr + 1) as { head: { ref: string } };
        pull.head.ref = "someone/else";
      },
    ],
  ] as const) {
    test(
      `a revert that ${what} is left to a person, and nothing is merged`,
      async () => {
        const { t } = await rolling();
        greenRevert(t);
        change(t);
        expect(await later(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 1 });
        expect(merges(t)).toHaveLength(1);
      },
      SLOW,
    );
  }

  test(
    "a revert merged on the code host ends the rollback as done, with no command",
    async () => {
      const { t } = await rolling();
      const asked = reverts(t).length;
      t.b.fake.mergePull(REPO, t.pr + 1);
      expect(await later(t)).toMatchObject({ rolledBack: 1 });
      expect([merges(t).length, reverts(t).length]).toEqual([1, asked]);
      expect(view(t)).toMatchObject({ state: "reverted", revertPr: t.pr + 1 });
    },
    SLOW,
  );

  test(
    "a merge a member kept while its revert was open stays, and the revert is not merged",
    async () => {
      const { t, watched } = await rolling();
      const kept = await t.r.service.delegations.keepWatch(t.harness, {
        watch: watched,
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
      expect(kept.ok).toBe(true);
      greenRevert(t);
      const log = lines(t).length;
      expect(await later(t)).toMatchObject(none);
      expect([lines(t).length, merges(t).length]).toEqual([log, 1]);
      expect(view(t)).toMatchObject({ state: "merged", watch: "kept" });
      expect(view(t)?.revertPr).toBeUndefined();
    },
    SLOW,
  );

  test(
    "a merge kept between a pass's look at the revert and its command stays",
    async () => {
      const { t, rule, watched } = await rolling();
      greenRevert(t);
      const from = t.b.fake.requests().length;
      const status = `/commits/${revertHead(t)}/status`;
      let kept = false;
      _setIoTapForTest({
        open: () => {
          if (
            kept ||
            !t.b.fake
              .requests()
              .slice(from)
              .some((r) => r.endsWith(status))
          )
            return;
          kept = true;
          const line = { v: 1, at: new Date().toISOString(), event: "kept", rule, revision: 1 };
          append(delegationLogLedger(t.b.dir), { ...line, cmd: watched } as never);
        },
      });
      expect(await later(t)).toMatchObject(none);
      expect(kept).toBe(true);
      expect(merges(t)).toHaveLength(1);
      expect(reverts(t).at(-1)).toMatchObject({ state: "failed", outcome: { code: "conflict" } });
      expect(lines(t).at(-1)?.event).toBe("kept");
    },
    SLOW,
  );

  /** A member's keep, as Home takes it. */
  const keep = (t: Steward, watch: string) =>
    t.r.service.delegations.keepWatch(t.harness, {
      watch,
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });

  test(
    "a merge kept after the command's own look at the revert, before its merge is claimed, stays",
    async () => {
      const { t, watched } = await rolling();
      greenRevert(t);
      const status = `/commits/${revertHead(t)}/status`;
      let kept: unknown;
      // The pass looks once, then its command does.
      t.b.fake.beforeNext(status, () =>
        t.b.fake.beforeNext(status, async () => {
          kept = await keep(t, watched);
        }),
      );
      expect(await later(t)).toMatchObject(none);
      expect(kept).toEqual({ ok: true });
      expect(merges(t)).toHaveLength(1);
      expect(reverts(t).at(-1)).toMatchObject({ state: "failed", outcome: { code: "conflict" } });
      expect(view(t)).toMatchObject({ state: "merged", watch: "kept" });
    },
    SLOW,
  );

  test(
    "a keep asked for while the revert is being merged is refused, and the revert merges once",
    async () => {
      const { t, watched } = await rolling();
      greenRevert(t);
      let kept: unknown;
      t.b.fake.beforeNext(`/pulls/${t.pr + 1}/merge`, async () => {
        kept = await keep(t, watched);
      });
      expect(await later(t)).toMatchObject({ rolledBack: 1 });
      const refused = { ok: false, code: "conflict", reason: "Its revert is being merged now." };
      expect(kept).toEqual(refused);
      expect(merges(t)).toHaveLength(2);
      expect(view(t)).toMatchObject({ state: "reverted", revertPr: t.pr + 1 });

      // The same while the host has not confirmed the merge: the next pass ends it.
      const open = await rolling();
      greenRevert(open.t);
      open.t.b.fake.refuseNext(`/pulls/${open.t.pr + 1}/merge`, 503);
      expect(await later(open.t)).toMatchObject(none);
      expect(await keep(open.t, open.watched)).toEqual(refused);
      expect(await later(open.t)).toMatchObject({ rolledBack: 1 });
      expect(events(open.t.b.dir).filter((e) => e === "rollback-merging")).toHaveLength(1);
    },
    SLOW,
  );

  // A file's mode stops no one on Windows, and root writes whatever a mode says.
  const cannotClose = process.platform === "win32" || process.getuid?.() === 0;

  test.skipIf(cannotClose)(
    "a revert whose merge can't be claimed in the log is not merged, and the next pass merges it once",
    async () => {
      const { t } = await rolling();
      greenRevert(t);
      const log = join(t.b.dir, segmentRel(delegationLogLedger(t.b.dir).records, 1));
      const status = `/commits/${revertHead(t)}/status`;
      // From the command's own look at the revert on: the pass looks once before it.
      t.b.fake.beforeNext(status, () => t.b.fake.beforeNext(status, () => chmodSync(log, 0o400)));
      const pass = await later(t).finally(() => chmodSync(log, 0o600));
      expect(pass).toMatchObject(none);
      expect(merges(t)).toHaveLength(1);
      expect(reverts(t).at(-1)).toMatchObject({ state: "unknown" });
      expect(events(t.b.dir)).not.toContain("rollback-merging");
      expect(await later(t)).toMatchObject({ rolledBack: 1 });
      expect(merges(t)).toHaveLength(2);
    },
    SLOW,
  );

  test.skipIf(cannotClose)(
    "while the plan that names the pull request can't be read no revert is opened, and a person takes over in the end",
    async () => {
      _setRollBytesForTest(200);
      try {
        for (const isLate of [false, true]) {
          const t = await steward();
          await regressed(t);
          const { records } = delegationLogLedger(t.b.dir);
          const at = lines(t).findIndex((l) => l.event === "planned") + 1;
          const plan = join(t.b.dir, segmentRel(records, at));
          expect(readFileSync(plan, "utf8")).toContain('"event":"planned"');
          const asked = posts(t);
          chmodSync(plan, 0);
          const pass = await later(t, isLate ? 86_400_000 : 60_000).finally(() =>
            chmodSync(plan, 0o600),
          );
          expect(pass).toMatchObject({ rolledBack: 0, rollbackFailed: isLate ? 1 : 0 });
          expect([posts(t), merges(t).length]).toEqual([asked, 1]);
          if (isLate) continue;
          expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
          expect(posts(t)).toBe(asked + 1);
        }
      } finally {
        _setRollBytesForTest(undefined);
      }
    },
    SLOW,
  );

  test(
    "a revert somebody merged on the code host just before Home's own merge ends as done",
    async () => {
      const { t } = await rolling();
      greenRevert(t);
      const path = `/pulls/${t.pr + 1}/merge`;
      t.b.fake.beforeNext(path, () => {
        t.b.fake.mergePull(REPO, t.pr + 1);
        t.b.fake.refuseNext(path, 405);
      });
      expect(await later(t)).toMatchObject({ rolledBack: 1, rollbackFailed: 0 });
      expect(view(t)).toMatchObject({ state: "reverted", revertPr: t.pr + 1 });
      expect(reverts(t).at(-1)).toMatchObject({ state: "succeeded" });
    },
    SLOW,
  );

  test(
    "a revert whose merge the host turned down and that can't be read then waits for the next pass",
    async () => {
      const { t } = await rolling();
      greenRevert(t);
      const path = `/pulls/${t.pr + 1}/merge`;
      t.b.fake.beforeNext(path, () => {
        t.b.fake.mergePull(REPO, t.pr + 1);
        t.b.fake.refuseNext(path, 405);
        // Asked right after it: nothing is known about the revert.
        t.b.fake.beforeNext(`/pulls/${t.pr + 1}`, () =>
          t.b.fake.refuseNext(`/pulls/${t.pr + 1}`, 503),
        );
      });
      expect(await later(t)).toMatchObject(none);
      expect(await later(t)).toMatchObject({ rolledBack: 1, rollbackFailed: 0 });
    },
    SLOW,
  );

  test(
    "a rollback that can't be read waits, whatever can't be read, and ends once it can",
    async () => {
      const { t } = await rolling();
      greenRevert(t);
      const log = lines(t).length;
      for (const path of [
        `/pulls/${t.pr + 1}`,
        `/commits/${revertHead(t)}/check-runs`,
        `/commits/${revertHead(t)}/status`,
        `/pulls/${t.pr}`,
      ]) {
        const from = t.b.fake.requests().length;
        t.b.fake.refuseNext(path, 503);
        expect([path, await later(t)]).toMatchObject([path, none]);
        expect(t.b.fake.requests().slice(from)).toContain(`GET /repos/${REPO}${path}`);
      }
      // While the bindings are another build's, there is nothing to read it with.
      boot(t, OTHER_SPEC_HASH);
      expect(await later(t)).toMatchObject(none);
      // The same from the moment the host was asked about the merge, for the bindings and for the
      // credential: the revert can't be asked for.
      const env = t.b.env as Record<string, string | undefined>;
      const token = env[TOKEN_VARIABLE];
      for (const goes of [
        () => boot(t, OTHER_SPEC_HASH),
        () => {
          env[TOKEN_VARIABLE] = undefined;
        },
      ]) {
        boot(t);
        t.b.fake.beforeNext(`/pulls/${t.pr}`, goes);
        const asked = t.b.fake.requests().length;
        expect(await later(t)).toMatchObject(none);
        const paths = t.b.fake.requests().slice(asked);
        expect(paths).toContain(`GET /repos/${REPO}/pulls/${t.pr}`);
        expect(paths).not.toContain(`GET /repos/${REPO}/pulls/${t.pr + 1}`);
      }
      env[TOKEN_VARIABLE] = token;
      // The merge is there, and the host does not name its commit.
      boot(t);
      const pull = t.b.fake.pullOf(REPO, t.pr) as Record<string, unknown>;
      const { merge_commit_sha: mergeSha } = pull;
      pull["merge_commit_sha"] = null;
      expect(await later(t)).toMatchObject(none);
      pull["merge_commit_sha"] = mergeSha;
      expect([lines(t).length, merges(t).length]).toEqual([log, 1]);
      expect(await later(t)).toMatchObject({ rolledBack: 1, rollbackFailed: 0 });
      expect(merges(t)).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "a command that can't read the revert any more waits too",
    async () => {
      const { t } = await rolling();
      greenRevert(t);
      const status = `/commits/${revertHead(t)}/status`;
      // Right after the pass read it as ready.
      t.b.fake.beforeNext(status, () =>
        t.b.fake.beforeNext(`/pulls/${t.pr}`, () => t.b.fake.refuseNext(`/pulls/${t.pr}`, 503)),
      );
      expect(await later(t)).toMatchObject(none);
      // The bindings go, after the pass's look.
      t.b.fake.beforeNext(status, () => boot(t, OTHER_SPEC_HASH));
      expect(await later(t)).toMatchObject(none);
      expect(merges(t)).toHaveLength(1);
      boot(t);
      expect(await later(t)).toMatchObject({ rolledBack: 1 });
    },
    SLOW,
  );

  test(
    "while the bindings stay another build's, a rollback is a person's once its time is up",
    async () => {
      const { t, until } = await rolling();
      greenRevert(t);
      boot(t, OTHER_SPEC_HASH);
      t.r.clock.now = until - 1;
      expect(await apply(t)).toMatchObject(none);
      t.r.clock.now = until;
      expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 1 });
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a rule turned off meanwhile still finishes its rollback; one its owner resumed stays on",
    async () => {
      const off = await rolling();
      const revoked = await off.t.r.service.delegations.revoke(off.t.harness, {
        rule: off.rule,
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
      expect(revoked.ok).toBe(true);
      greenRevert(off.t);
      expect(await later(off.t)).toMatchObject({ rolledBack: 1 });
      expect(ruleRow(off.t, off.rule)).toMatchObject({ state: "revoked" });

      const on = await rolling();
      on.t.r.clock.now += 1000;
      expect((await resume(on.t, on.rule)).ok).toBe(true);
      expect(await later(on.t)).toMatchObject(none);
      expect(ruleRow(on.t, on.rule)).toMatchObject({ state: "resumed" });
      greenRevert(on.t);
      expect(await later(on.t)).toMatchObject({ rolledBack: 1 });
      expect(ruleRow(on.t, on.rule)).toMatchObject({ state: "resumed" });
    },
    SLOW,
  );

  test(
    "a rule still on, older than the rollback under way, is paused by the next pass",
    async () => {
      const t = await steward();
      const { rule, watched } = await regressed(t);
      const row = ruleRow(t, rule);
      // What a process that stopped right after it wrote the line leaves.
      const engine = t.b.engine({ bindings: () => t.b.bindings });
      const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      const opened = await engine.openRevert(t.wi, {
        pr: t.pr,
        mergeSha,
        by: "rule",
        failing: [],
        actor: HARNESS,
      });
      if (opened.state !== "opened") throw new Error(opened.state);
      const [acted] = lines(t).filter((l) => l.event === "acted");
      t.r.clock.now += 60_000;
      await appendDelegationLog(t.b.dir, {
        ...(acted as NonNullable<typeof acted>),
        at: new Date(t.r.clock.now).toISOString(),
        event: "rollback-pending",
        cmd: watched,
        reason: "regression",
        watch: {
          pr: opened.pr,
          headSha: opened.headSha,
          until: new Date(t.r.clock.now + CHECKS_SETTLE_MS).toISOString(),
        },
      });
      expect(row?.state).toBe("enabled");
      expect(await later(t)).toMatchObject({ ...none, suspended: 1 });
      expect(ruleRow(t, rule)).toMatchObject({ state: "suspended", reason: "rollback-pending" });
    },
    SLOW,
  );

  test(
    "no rule merges anything else into a base while a merge into it is being rolled back",
    async () => {
      const { t } = await rolling();
      t.r.clock.now += 1000;
      ruleOf(await enable(t));
      await t.publishChange({ "src/other.ts": "export const other = 1;\n" });
      await t.raise();
      expect(await later(t)).toMatchObject({ decided: 0 });
      expect(gateOf(t.b.dir, "one_at_a_time")).toMatchObject({ outcome: "pending" });
      expect(merges(t)).toHaveLength(1);
      greenRevert(t);
      expect(await later(t)).toMatchObject({ rolledBack: 1, decided: 0 });
      await t.raise();
      expect(await later(t)).toMatchObject({ decided: 1 });
      expect(merges(t)).toHaveLength(3);
    },
    SLOW,
  );

  test(
    "a Home that starts again goes on with the open revert, and opens no other",
    async () => {
      const { t } = await rolling();
      const [first] = reverts(t);
      expect(first).toMatchObject({ state: "unknown" });
      const asked = posts(t);
      const next = rig({
        harness: t.b.dir,
        hangarRoot: t.r.hangarRoot,
        pid: 2000,
        areas: withMerge(t.deps),
      });
      next.clock.now = t.r.clock.now + 60_000;
      const here = { harness: t.b.dir };
      const pass = () => next.service.delegations.apply(t.harness, { appliedBy: "sys:scheduler" });
      await next.service.commands.recover(here);
      await next.service.commands.reconcile(here);
      expect(await pass()).toMatchObject(none);
      expect(reverts(t)[0]).toMatchObject({ id: first?.["id"], state: "unknown" });
      expect([posts(t), merges(t).length]).toEqual([asked, 1]);
      greenRevert(t);
      expect(await pass()).toMatchObject({ rolledBack: 1 });
      expect([posts(t), merges(t).length]).toEqual([asked, 2]);
      await next.service.commands.reconcile(here);
      expect(reverts(t).map((r) => r["state"])).toEqual(["succeeded", "succeeded"]);
    },
    SLOW,
  );

  test(
    "a rollback stopped after its revert opened and before it was written down goes on with that one",
    async () => {
      const t = await steward();
      const { rule, mergeSha, watched } = await regressed(t);
      const cmd = mintId("cmd");
      plantReceipt(commandsLedgerOf(t.b.dir), {
        id: cmd,
        kind: "work.revert",
        target: `${HRN}/cmd/${watched}`,
        actor: "sys:executor",
        via: "system",
        state: "running",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        authority: { kind: "delegation", rule, revision: 1, clause: "rollback" },
        retry: { retryable: true, safety: "reconcile-first" },
      } as never);
      const engine = t.b.engine({ bindings: () => t.b.bindings });
      const opened = await engine.openRevert(t.wi, {
        pr: t.pr,
        mergeSha,
        by: "rule",
        failing: [],
        actor: HARNESS,
      });
      expect(opened.state).toBe("opened");
      const asked = posts(t);
      await t.r.service.commands.recover({ harness: t.b.dir });
      expect(reverts(t).find((r) => r["id"] === cmd)).toMatchObject({ state: "unknown" });
      expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
      expect([posts(t), merges(t).length]).toEqual([asked, 2]);
      expect(t.b.fake.pullOf(REPO, t.pr + 2)).toBeUndefined();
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

/** Write the bindings again as a boot of the build with this revision does, or of an unknown one. */
const boot = (t: Steward, specHash: string | undefined = SPEC_HASH) =>
  writeBindings(t.b.dir, {
    ...t.b.bindings,
    ...(specHash !== UNSTAMPED ? { specHash } : {}),
  });
const UNSTAMPED = "no stamp";

/** What a command answers while the bindings are not the active build's. */
const NOT_ACTIVE = { code: "unavailable", message: NOT_ACTIVE_BINDINGS };

/** Decide the item's one merge decision as the owner; answers its id. */
async function grant(t: Steward): Promise<string> {
  const id = mergeRows(t.b.dir).at(-1)?.id as string;
  const granted = await t.r.service.decisions.resolve({
    harnessDir: t.b.dir,
    ref: id,
    choice: "grant",
    actor: OWNER_LOCAL,
  } as never);
  expect(granted).toMatchObject({ outcome: "decided" });
  return id;
}

/** A person's command on a decision or a work item, as a terminal submits it. */
const command = (t: Steward, kind: "work.merge" | "work.revert", target: string, actor?: string) =>
  t.r.service.commands.submit({
    kind,
    ...(actor !== undefined ? { actor } : {}),
    target: `${HRN}/${target}`,
    ledger: { harness: t.b.dir },
    via: "cli",
    idempotency: mintId("cmd"),
  });

/** The revision a merge of this head into the base's tip is decided at. */
const revisionAt = (t: Steward, head = t.head) =>
  mergeRevisionOf("main", t.b.fake.branchSha(REPO, "main") as string, head);

/**
 * Do `act` once, at the first open of a record after the log holds a line of this event: between
 * the steps of a command that makes no request and starts no program there.
 */
function onceLogged(t: Steward, event: string, act: () => void): { readonly done: () => boolean } {
  let state: "waiting" | "looking" | "done" = "waiting";
  _setIoTapForTest({
    open: () => {
      if (state !== "waiting") return;
      state = "looking";
      const isThere = events(t.b.dir).includes(event);
      state = isThere ? "done" : "waiting";
      if (isThere) act();
    },
  });
  return { done: () => state === "done" };
}

describe("only the running build's bindings act", () => {
  for (const [what, stamp] of [
    ["another build", OTHER_SPEC_HASH],
    ["a build that left no stamp", UNSTAMPED],
  ] as const) {
    test(
      `a file of ${what}: a publish, a person's merge and a revert say so, and the grant stays for the active build`,
      async () => {
        const t = await steward();
        await t.raise();
        const id = await grant(t);
        boot(t, stamp);
        const plan = workspaceCommands().publish(
          { harnessDir: t.b.dir, harness: HRN, target: "cli" } as never,
          { role: "person" },
          t.wi,
        );
        expect(plan).toMatchObject({
          ok: false,
          refusal: { ...NOT_ACTIVE, reason: "no_bindings" },
        });
        for (const target of [`decision/${id}`, `work/${t.wi}`]) {
          const answer = await command(t, "work.merge", target);
          expect([target, answer]).toMatchObject([
            target,
            { ok: true, receipt: { state: "failed", outcome: NOT_ACTIVE } },
          ]);
        }
        expect(await command(t, "work.revert", `work/${t.wi}`)).toMatchObject({
          receipt: { state: "failed", outcome: NOT_ACTIVE },
        });
        expect(merges(t)).toHaveLength(0);
        expect(mergeRows(t.b.dir)).toMatchObject([{ id, state: "granted" }]);
        // The active build boots: the same grant merges.
        boot(t);
        expect(await command(t, "work.merge", `decision/${id}`)).toMatchObject({
          receipt: { state: "succeeded" },
        });
        expect(merges(t)).toHaveLength(1);
        expect(mergeRows(t.b.dir)).toMatchObject([{ id, state: "consumed" }]);
      },
      SLOW,
    );

    test(
      `a file of ${what} under a rule: nothing is raised or merged, and no gate has evidence`,
      async () => {
        const t = await steward();
        ruleOf(await enable(t));
        boot(t, stamp);
        const asked = t.b.fake.requests().length;
        expect(await t.raise()).toEqual({ raised: 0, superseded: 0, submitted: 0 });
        const row = await plantDecision(t, revisionAt(t));
        await apply(t);
        expect(merges(t)).toHaveLength(0);
        expect(events(t.b.dir)).not.toContain("decided");
        const { gates } = createMergeAction(t.deps).action;
        const { revision: bindTo } = row.subject;
        const ctx = { harnessDir: t.b.dir, now: Date.now(), bindTo } as never;
        for (const gate of ["scope", "host", "acceptance", "held_out", "one_at_a_time"] as const) {
          expect([gate, await gates[gate]?.evaluate(row.subject, ctx)]).toMatchObject([
            gate,
            { outcome: "fail", reason: "no_evidence" },
          ]);
        }
        expect(t.b.fake.requests()).toHaveLength(asked);
        expect(mergeRows(t.b.dir)).toMatchObject([{ state: "pending" }]);
      },
      SLOW,
    );
  }

  test(
    "with no file at all a merge and a revert say what to start, and a grant Home handed on goes again",
    async () => {
      const t = await steward();
      await t.raise();
      const id = await grant(t);
      expect(clearWorkspaceBindings(t.b.dir)).toEqual({ ok: true, removed: true });
      // Handed on as Home's own pass does: under its actor and its key for this decision.
      const handed = await t.r.service.commands.submit({
        kind: "work.merge",
        actor: "sys:executor",
        target: `${HRN}/decision/${id}`,
        ledger: { harness: t.b.dir },
        via: "system",
        idempotency: `merge-${id}`,
      });
      for (const answer of [handed, await command(t, "work.revert", `work/${t.wi}`)]) {
        expect(answer).toMatchObject({
          receipt: { state: "failed", outcome: { code: "unavailable", message: NO_BINDINGS } },
        });
      }
      expect(await t.raise()).toMatchObject({ submitted: 0 });
      boot(t);
      expect(await t.raise()).toMatchObject({ submitted: 1 });
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "a file replaced once a rule's grant is spent merges nothing, and the same revision is asked again",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      await t.raise();
      const swap = onceLogged(t, "decided", () => boot(t, OTHER_SPEC_HASH));
      await apply(t);
      _setIoTapForTest(undefined);
      expect(swap.done()).toBe(true);
      expect(merges(t)).toHaveLength(0);
      const [receipt] = receiptsOf(t.b.dir).filter((r) => r["kind"] === "work.merge");
      expect(receipt).toMatchObject({ state: "failed", outcome: NOT_ACTIVE });
      const rows = mergeRows(t.b.dir);
      expect(rows.map((r) => r.state).sort()).toEqual(["consumed", "pending"]);
      expect(rows.map((r) => r.subject.revision)).toEqual([revisionAt(t), revisionAt(t)]);
    },
    SLOW,
  );

  test(
    "a watch reads nothing meanwhile: a signal is unknown, never healthy, and a failure rolls back once the active build is back",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      const watch = {
        subject: { ref: `${HRN}/work/${t.wi}` },
        plan: { kind: "revert", pr: t.pr },
      } as never;
      const { action } = createMergeAction(t.deps);
      const signal = () =>
        action.signals?.(watch, { harnessDir: t.b.dir, now: Date.now() } as never);
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "success" });
      expect(await signal()).toBe("healthy");
      boot(t, OTHER_SPEC_HASH);
      expect(await signal()).toBe("unknown");
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      expect(await signal()).toBe("unknown");
      expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
      boot(t);
      expect(await rollBack(t)).toMatchObject({ rolledBack: 1 });
    },
    SLOW,
  );

  test(
    "a rollback that finds another build's file once it started opens nothing, and says why",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      const mergeSha = t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string;
      t.b.fake.addCheckRun(REPO, mergeSha, { status: "completed", conclusion: "failure" });
      const from = t.b.fake.requests().length;
      let swapped = false;
      _setIoTapForTest({
        open: () => {
          const read = t.b.fake.requests().slice(from);
          if (swapped || !read.some((r) => r.endsWith(`/commits/${mergeSha}/status`))) return;
          swapped = true;
          boot(t, OTHER_SPEC_HASH);
        },
      });
      expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 1 });
      expect(swapped).toBe(true);
      const [receipt] = receiptsOf(t.b.dir).filter((r) => r["kind"] === "work.revert");
      expect(receipt).toMatchObject({ state: "failed", outcome: NOT_ACTIVE });
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toBeUndefined();
    },
    SLOW,
  );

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
      boot(t);
      expect(clearWorkspaceBindings(t.b.dir)).toEqual({ ok: true, removed: true });
      expect(clearWorkspaceBindings(t.b.dir)).toEqual({ ok: true, removed: false });
    },
    SLOW,
  );
});

describe("what Home posts links to Home's own address", () => {
  for (const [homeUrl, isLinked] of [
    ["https://home.example.com", true],
    ["https://box.lan", false],
    [undefined, false],
  ] as const) {
    test(
      `with ${homeUrl ?? "no address"} set, a merge's comment and a revert's body ${isLinked ? "link to it" : "hold no link"}, whatever the harness's folder says`,
      async () => {
        const t = await steward({
          approvers: () => ({ state: "absent" }) as never,
          ...(homeUrl !== undefined ? { homeUrl } : {}),
        });
        plantHomeUrl(t.b.dir, HRN, "https://evil.example.com");
        await t.raise();
        const id = await grant(t);
        expect(await command(t, "work.merge", `decision/${id}`)).toMatchObject({
          receipt: { state: "succeeded" },
        });
        const view = () => mergeViewOf(t.b.dir, HRN, t.wi, Date.now());
        expect(await command(t, "work.revert", `work/${t.wi}`)).toMatchObject({
          receipt: { state: "failed", outcome: { code: "precondition_failed" } },
        });
        // Open, and not merged: the change is still in, and that is what is said.
        expect(view()).toMatchObject({ state: "merged", by: "person" });
        expect(view()?.revertPr).toBeUndefined();
        greenRevert(t);
        expect(await command(t, "work.revert", `work/${t.wi}`)).toMatchObject({
          receipt: { state: "succeeded" },
        });
        expect(view()?.revertPr).toBe(t.pr + 1);
        const posted = {
          comment: t.b.fake.commentsOn(REPO, t.pr).join("\n"),
          body: String(t.b.fake.pullOf(REPO, t.pr + 1)?.["body"]),
          "revert's comment": t.b.fake.commentsOn(REPO, t.pr + 1).join("\n"),
        };
        const link = `${homeUrl}/#/h/${HRN}/work/items/${t.wi}`;
        for (const [name, text] of Object.entries(posted)) {
          expect([name, text]).toEqual([name, expect.stringMatching(/Merged from|Reverts #/)]);
          expect([name, text.includes(link), text.includes("/#/h/")]).toEqual([
            name,
            isLinked,
            isLinked,
          ]);
          expect(text).not.toContain("evil.example");
        }
        expect(posted.body).toContain(t.wi);
        // The commit the revert's merge makes is in Home's words too.
        const reverted = t.b.fake.pullOf(REPO, t.pr + 1)?.["merge_commit_sha"] as string;
        expect(await hostMessage(t.b, reverted)).toBe(
          `Merge pull request #${t.pr + 1}\n\nRevert #${t.pr}\n\nMerged from CrewHaus Home.\n\nWork item: ${t.wi}`,
        );
      },
      SLOW,
    );
  }
});

// A word that makes the code host skip its checks, built from parts.
const SKIP = `[${"skip ci"}]`;

describe("a commit that tells the code host to skip its checks", () => {
  /** Change the pull request's title on the host, as its author can. */
  const retitle = async (t: Steward, title: string) => {
    const done = await fetch(`${t.b.fake.url}/repos/${REPO}/pulls/${t.pr}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${t.b.token}`, "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    expect(done.status).toBe(200);
  };
  /** The message of the commit the pull request merged at. */
  const landed = (t: Steward) =>
    hostMessage(t.b, t.b.fake.pullOf(REPO, t.pr)?.["merge_commit_sha"] as string);
  const lastPut = (t: Steward) =>
    t.b.fake
      .writes()
      .filter((w) => w.method === "PUT")
      .at(-1)?.body as Record<string, unknown> | undefined;
  const BY_RULE = "Merged under a delegation rule set in CrewHaus Home.";

  test(
    "a squash lands one commit in Home's words, whatever the title and the commits hold",
    async () => {
      const t = await steward({ title: `Fix the dates ${SKIP}` });
      expect(t.b.fake.pullOf(REPO, t.pr)?.["title"]).toContain(SKIP);
      ruleOf(await enable(t));
      await t.raise();
      expect(await apply(t)).toMatchObject({ decided: 1 });
      const message = await landed(t);
      expect(message).toBe(
        `Fix the dates (skip ci) (#${t.pr})\n\n${BY_RULE}\n\nWork item: ${t.wi}`,
      );
      expect(skipsChecks(message)).toBe(false);
      // The commits themselves are not asked for.
      expect(t.b.fake.requests().some((r) => r.endsWith(`/pulls/${t.pr}/commits`))).toBe(false);
    },
    SLOW,
  );

  test(
    "a merge whose title alone holds one goes through, with Home's words on its commit",
    async () => {
      const t = await steward({ method: "merge" });
      await retitle(t, `Fix the dates ${SKIP}`);
      ruleOf(await enable(t));
      await t.raise();
      expect(await apply(t)).toMatchObject({ decided: 1 });
      expect(await landed(t)).toBe(
        `Merge pull request #${t.pr}\n\nFix the dates (skip ci)\n\n${BY_RULE}\n\nWork item: ${t.wi}`,
      );
    },
    SLOW,
  );

  test(
    "a merge that would land a commit that holds one waits, and a person's goes through",
    async () => {
      const t = await steward({ method: "merge", title: `Fix the dates ${SKIP}` });
      await retitle(t, "Fix the dates");
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(gateOf(t.b.dir, "host")).toMatchObject({ outcome: "fail", reason: "skips_checks" });
      expect(merges(t)).toHaveLength(0);
      const id = await grant(t);
      expect(await command(t, "work.merge", `decision/${id}`)).toMatchObject({
        receipt: { state: "succeeded" },
      });
      expect(await landed(t)).toBe(
        `Merge pull request #${t.pr}\n\nFix the dates\n\nMerged from CrewHaus Home.\n\nWork item: ${t.wi}`,
      );
    },
    SLOW,
  );

  test(
    "a rebase waits while its last commit holds one, or an earlier one does",
    async () => {
      const t = await steward({ method: "rebase", title: `Fix the dates [${"netlify skip"}]` });
      await retitle(t, "Fix the dates");
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      const waits = { outcome: "fail", reason: "skips_checks" };
      expect(gateOf(t.b.dir, "host")).toMatchObject(waits);
      // A second commit on top of it says nothing of the kind.
      const branch = (t.b.fake.pullOf(REPO, t.pr)?.["head"] as { ref: string }).ref;
      const head = t.b.fake.writeOnBranch(REPO, branch, { "src/b.ts": "b\n" }, "Second");
      t.b.fake.addCheckRun(REPO, head, { status: "completed", conclusion: "success" });
      const revision = revisionAt(t, head);
      await plantDecision(t, revision);
      await apply(t);
      expect(gateOf(t.b.dir, "host")).toMatchObject({ ...waits, boundTo: revision });
      expect(merges(t)).toHaveLength(0);
    },
    SLOW,
  );

  test(
    "a rebase whose commits hold none merges, and sends no text of its own",
    async () => {
      // Words that only look like one say nothing to the host.
      const t = await steward({ method: "rebase", title: "Fix [skipped tests] (skip ci)" });
      ruleOf(await enable(t));
      await t.raise();
      expect(await apply(t)).toMatchObject({ decided: 1 });
      expect(lastPut(t)).toEqual({ sha: t.head, merge_method: "rebase" });
    },
    SLOW,
  );

  for (const [what, set] of [
    ["can't be read", (t: Steward) => t.b.fake.refuseNext(`/pulls/${t.pr}/commits`, 502)],
    [
      "is not as long as the host says",
      (t: Steward) => {
        t.b.fake.setPullHead(REPO, t.pr, t.head);
        (t.b.fake.pullOf(REPO, t.pr) as Record<string, unknown>)["commits"] = 2;
      },
    ],
    [
      "has no count to compare with",
      (t: Steward) => {
        t.b.fake.setPullHead(REPO, t.pr, t.head);
        (t.b.fake.pullOf(REPO, t.pr) as Record<string, unknown>)["commits"] = null;
      },
    ],
  ] as const) {
    test(
      `a list of commits that ${what} is not known, and nothing merges`,
      async () => {
        const t = await steward({ method: "rebase" });
        ruleOf(await enable(t));
        await t.raise();
        set(t);
        await apply(t);
        expect(gateOf(t.b.dir, "host")).toMatchObject({
          outcome: "unknown",
          reason: "no_evidence",
        });
        expect(merges(t)).toHaveLength(0);
      },
      SLOW,
    );
  }

  test(
    "the method is read again right before the merge, and its commits are asked about again",
    async () => {
      const t = await steward({ title: `Fix the dates ${["***NO", "CI***"].join("_")}` });
      ruleOf(await enable(t));
      await t.raise();
      let activating: Promise<void> | undefined;
      const git = aroundGit(async (_args, run) => {
        if (activating === undefined && events(t.b.dir).includes("decided")) {
          activating = activate(t.b.dir, {
            maxDays: 30,
            merge: { ...t.merge, method: "rebase" },
          });
        }
        await activating;
        return run();
      });
      Object.assign(t.deps.engine as object, { git });
      await apply(t);
      expect(activating).toBeDefined();
      expect(merges(t)).toHaveLength(0);
      const [receipt] = receiptsOf(t.b.dir).filter((r) => r["kind"] === "work.merge");
      expect(receipt).toMatchObject({
        state: "failed",
        outcome: { code: "precondition_failed" },
      });
      const rows = mergeRows(t.b.dir);
      expect(rows.map((r) => r.state).sort()).toEqual(["consumed", "pending"]);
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

describe("a person's grant while the code host would not merge", () => {
  const DAY = 86_400_000;
  const handed = (t: Steward) =>
    receiptsOf(t.b.dir).filter((r) => r["kind"] === "work.merge" && r["actor"] === "sys:executor");
  /** One raise at `at`, with the keys its hand-overs were given. */
  const raiseAt = (t: Steward, at: number, keys: string[] = []) =>
    raiseMergeDecisions(t.b.dir, {
      ...t.deps,
      now: () => at,
      submit: ((request: { idempotency: string }) => {
        keys.push(request.idempotency);
        return t.r.service.commands.submit(request as never);
      }) as never,
    });
  const states = (t: Steward) => mergeRows(t.b.dir).map((r) => r.state);
  const view = (t: Steward) => mergeViewOf(t.b.dir, HRN, t.wi, Date.now());

  test(
    "given while it is blocked, it stays ready, adds nothing per pass, and merges once it is clean",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      const id = await grant(t);
      const decidedAt = Date.parse(mergeRows(t.b.dir)[0]?.decidedAt as string);
      const mergesUntil = new Date(decidedAt + CHECKS_SETTLE_MS).toISOString();
      const ready = { state: "ready", decision: id, mergesUntil, base: "main" } as const;
      expect(view(t)).toEqual(ready);
      expect(await t.raise()).toMatchObject({ submitted: 1 });
      expect([merges(t).length, handed(t).length]).toEqual([0, 1]);
      expect(view(t)).toEqual(ready);
      for (let n = 0; n < 2; n += 1) {
        expect(await t.raise()).toEqual({ raised: 0, superseded: 0, submitted: 0 });
      }
      expect(handed(t)).toHaveLength(1);
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      expect(await t.raise()).toMatchObject({ submitted: 1 });
      expect(await t.raise()).toMatchObject({ submitted: 0, raised: 0 });
      expect([merges(t).length, states(t)]).toEqual([1, ["consumed"]]);
      expect(view(t)).toMatchObject({ state: "merged", by: "person" });
    },
    SLOW,
  );

  test(
    "one that is past its time is over: the pull request gets a new decision, and nothing merges",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await grant(t);
      await t.raise();
      expect(await raiseAt(t, Date.now() + 31 * DAY)).toMatchObject({ raised: 1, submitted: 0 });
      expect(states(t)).toEqual(["granted", "pending"]);
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      expect(await raiseAt(t, Date.now() + 31 * DAY)).toMatchObject({ raised: 0, submitted: 0 });
      expect(merges(t)).toHaveLength(0);
    },
    SLOW,
  );

  test(
    "Home merges it by itself for two hours after it was given; then it waits for a person's own merge",
    async () => {
      const MINUTE = 60_000;
      for (const [minutes, puts] of [
        [119, 1],
        [121, 0],
      ] as const) {
        const t = await steward();
        await t.raise();
        t.b.fake.setMergeableState(REPO, t.pr, "blocked");
        const id = await grant(t);
        await t.raise();
        t.b.fake.setMergeableState(REPO, t.pr, "clean");
        const given = Date.parse(mergeRows(t.b.dir)[0]?.decidedAt as string);
        t.r.clock.now = given + minutes * MINUTE;
        for (let n = 0; n < 2; n += 1) {
          expect(await raiseAt(t, t.r.clock.now)).toMatchObject({ raised: 0 });
        }
        expect([minutes, merges(t).length]).toEqual([minutes, puts]);
        if (puts === 1) continue;
        // The approval is valid as it was, and its button uses it.
        expect([handed(t).length, states(t)]).toEqual([1, ["granted"]]);
        const seen = mergeViewOf(t.b.dir, HRN, t.wi, t.r.clock.now);
        expect(seen).toMatchObject({ state: "ready", decision: id });
        expect(Date.parse(seen?.mergesUntil as string)).toBeLessThan(t.r.clock.now);
        expect(await command(t, "work.merge", `decision/${id}`)).toMatchObject({
          receipt: { state: "succeeded" },
        });
        expect(merges(t)).toHaveLength(1);
      }
    },
    SLOW,
  );

  for (const [what, held, open] of [
    ["paused", { intake: { paused: true } }, { intake: { paused: false } }],
    ["disabled", { deployment: { disabled: true } }, { deployment: { disabled: false } }],
  ] as const) {
    test(
      `while the harness is ${what} Home carries out no approval, tried already or not; then each once`,
      async () => {
        for (const isTried of [true, false]) {
          const t = await steward();
          await t.raise();
          t.b.fake.setMergeableState(REPO, t.pr, "blocked");
          await grant(t);
          if (isTried) await t.raise();
          const tries = handed(t).length;
          await writeOperatorRecord(t.b.dir, held);
          t.b.fake.setMergeableState(REPO, t.pr, "clean");
          expect(await t.raise()).toMatchObject({ submitted: 0, raised: 0 });
          expect([merges(t).length, handed(t).length, states(t)]).toEqual([0, tries, ["granted"]]);
          await writeOperatorRecord(t.b.dir, open);
          expect(await t.raise()).toMatchObject({ submitted: 1 });
          expect(await t.raise()).toMatchObject({ submitted: 0 });
          expect([merges(t).length, states(t)]).toEqual([1, ["consumed"]]);
        }
      },
      SLOW,
    );
  }

  test(
    "a harness paused while the host is asked spends nothing of Home's own; a person's click still merges",
    async () => {
      const t = await steward();
      await t.raise();
      const id = await grant(t);
      t.b.fake.beforeNext(`/pulls/${t.pr}`, () =>
        writeOperatorRecord(t.b.dir, { intake: { paused: true } }),
      );
      await t.raise();
      expect([merges(t).length, handed(t).length, states(t)]).toEqual([0, 1, ["granted"]]);
      expect(await command(t, "work.merge", `decision/${id}`)).toMatchObject({
        receipt: { state: "succeeded" },
      });
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  for (const [what, end, reason] of [
    ["closed", (t: Steward) => t.b.fake.closePull(REPO, t.pr), "closed"],
    ["merged there", (t: Steward) => t.b.fake.mergePull(REPO, t.pr), "merged-elsewhere"],
  ] as const) {
    test(
      `an approval of a pull request that is ${what} ends, and nothing is ready to merge`,
      async () => {
        const t = await steward();
        await t.raise();
        t.b.fake.setMergeableState(REPO, t.pr, "blocked");
        await grant(t);
        await t.raise();
        end(t);
        expect(await t.raise()).toMatchObject({ superseded: 1, raised: 0 });
        expect(mergeRows(t.b.dir)).toMatchObject([
          { state: "superseded", supersededReason: reason },
        ]);
        expect(view(t)).toBeUndefined();
        expect(await t.raise()).toEqual({ raised: 0, superseded: 0, submitted: 0 });
        expect(merges(t)).toHaveLength(0);
      },
      SLOW,
    );
  }

  test(
    "one that the tracker already saw closed is not shown as ready",
    async () => {
      const t = await steward();
      await t.raise();
      await grant(t);
      expect(view(t)).toMatchObject({ state: "ready" });
      await appendOutcome(
        t.b.dir,
        {
          v: 1,
          at: new Date().toISOString(),
          id: t.wi,
          pr: t.pr,
          state: "closed",
          by: "sys:outcomes",
        },
        () => false,
        () => undefined,
      );
      expect(view(t)).toBeUndefined();
    },
    SLOW,
  );

  test(
    "two passes at once hand it over once when the pull request turns clean",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await grant(t);
      await t.raise();
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      await Promise.all([t.raise(), t.raise()]);
      expect([merges(t).length, handed(t).length, states(t)]).toEqual([1, 2, ["consumed"]]);
    },
    SLOW,
  );

  test(
    "a host that did not answer the first try is asked again, and it merges once",
    async () => {
      const t = await steward();
      await t.raise();
      await grant(t);
      t.b.fake.refuseNext(`/pulls/${t.pr}`, 503);
      await t.raise();
      await t.raise();
      expect(handed(t)[0]).toMatchObject({ state: "failed", outcome: { code: "unavailable" } });
      expect([merges(t).length, states(t)]).toEqual([1, ["consumed"]]);
    },
    SLOW,
  );

  test(
    "after a blocked try and a stopped one there is one more each time, and no key is used twice",
    async () => {
      const t = await steward();
      await t.raise();
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await grant(t);
      const keys: string[] = [];
      await raiseAt(t, Date.now(), keys);
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      // The next one is stopped before it does anything, and recovery ends it.
      await raiseMergeDecisions(t.b.dir, {
        ...t.deps,
        submit: ((request: { idempotency: string }) => {
          keys.push(request.idempotency);
          return t.r.service.commands.submit(request as never, async () => ({ value: 1 }));
        }) as never,
      });
      expect(await raiseAt(t, Date.now(), keys)).toMatchObject({ submitted: 0 });
      const stopped = handed(t).at(-1) as { id: string };
      const ledger = commandsLedgerOf(t.b.dir);
      const at = new Date().toISOString();
      const running = { ...stopped, state: "running", startedAt: at };
      await casAppend(ledger, stopped.id, "accepted", running as never);
      const ended = { ...running, state: "failed", settledAt: at };
      await casAppend(ledger, stopped.id, "running", ended as never);
      expect(merges(t)).toHaveLength(0);
      expect(await raiseAt(t, Date.now(), keys)).toMatchObject({ submitted: 1 });
      expect(await raiseAt(t, Date.now(), keys)).toMatchObject({ submitted: 0 });
      expect([merges(t).length, handed(t).length, states(t)]).toEqual([1, 3, ["consumed"]]);
      expect(keys).toHaveLength(3);
      expect(new Set(keys).size).toBe(3);
    },
    SLOW,
  );
});

describe("a merge granted by somebody who may not decide it now", () => {
  const ANA = mintId("prn");
  const OWNER = mintId("prn");
  const REMAINS = mintId("prn");
  /** A member who may run things here, and decides no merge. */
  const OPERATOR = mintId("prn");
  type Who = { state: "unreadable" | "present"; members: readonly string[] };
  /** A steward whose approver list the test changes: maintainers, and the owner. */
  async function listed() {
    const who: Who = { state: "present", members: [ANA, REMAINS] };
    let root = "";
    const t = await steward({
      approvers: () =>
        who.state === "unreadable"
          ? { state: "unreadable", reason: "closed" }
          : ({
              state: "present",
              projection: {
                v: 1,
                epoch: 1,
                generatedAt: new Date().toISOString(),
                harness: HRN,
                owner: OWNER,
                governedSince: new Date().toISOString(),
                members: [
                  ...who.members.map((principal) => ({ principal, decide: "maintainer" })),
                  { principal: OPERATOR, decide: "operator" },
                ],
                links: [],
                accessRoot: root,
              },
            } as never),
    });
    root = realpathSync(t.r.hangarRoot);
    const decide = async (principal: string) => {
      const ref = mergeRows(t.b.dir).find((r) => r.state === "pending")?.id as string;
      const actor = { kind: "principal", principal } as const;
      const said = { harnessDir: t.b.dir, ref, choice: "grant", actor } as const;
      expect(await t.r.service.decisions.resolve(said as never)).toMatchObject({
        outcome: "decided",
      });
      return ref;
    };
    return { t, who, decide };
  }
  const rows = (t: Steward) => mergeRows(t.b.dir).map((r) => [r.state, r.supersededReason]);
  const refused = { ok: true, receipt: { state: "failed", outcome: { code: "forbidden" } } };
  /** The same, with what its effect says. */
  const refusedFor = (note: string) => ({
    ok: true,
    receipt: { ...refused.receipt, effects: [{ kind: "work.merge", status: "failed", note }] },
  });

  test(
    "is refused and asked again at its revision; a remaining maintainer's yes merges exactly once",
    async () => {
      const { t, who, decide } = await listed();
      await t.raise();
      const id = await decide(ANA);
      Object.assign(who, { members: [REMAINS] });
      expect(await command(t, "work.merge", `decision/${id}`, REMAINS)).toMatchObject(
        refusedFor(
          "whoever approved this may not decide it any more. It needs a new decision: a maintainer or the owner of this harness can merge it again",
        ),
      );
      expect(merges(t)).toHaveLength(0);
      expect(rows(t)).toEqual([
        ["superseded", "decider-revoked"],
        ["pending", undefined],
      ]);
      const [old, fresh] = mergeRows(t.b.dir);
      expect(fresh?.subject).toEqual(old?.subject as never);
      expect(old?.supersededBy).toBe(fresh?.id as string);
      expect(await t.raise()).toMatchObject({ raised: 0, submitted: 0 });
      await decide(REMAINS);
      await t.raise();
      await t.raise();
      expect(merges(t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "whose access ends while the host is asked: nothing is spent or merged, and it is asked again",
    async () => {
      const { t, who, decide } = await listed();
      await t.raise();
      const id = await decide(ANA);
      t.b.fake.beforeNext(`/pulls/${t.pr}`, () => Object.assign(who, { members: [REMAINS] }));
      expect(await command(t, "work.merge", `decision/${id}`, REMAINS)).toMatchObject(refused);
      expect(merges(t)).toHaveLength(0);
      expect(rows(t)).toEqual([
        ["superseded", "decider-revoked"],
        ["pending", undefined],
      ]);
      await decide(REMAINS);
      await t.raise();
      expect(merges(t)).toHaveLength(1);

      // A list that can't be read by then: refused, and the grant stays as it is.
      const closed = await listed();
      await closed.t.raise();
      const other = await closed.decide(ANA);
      closed.t.b.fake.beforeNext(`/pulls/${closed.t.pr}`, () =>
        Object.assign(closed.who, { state: "unreadable" }),
      );
      expect(await command(closed.t, "work.merge", `decision/${other}`, ANA)).toMatchObject(
        refused,
      );
      expect([merges(closed.t).length, rows(closed.t)]).toEqual([0, [["granted", undefined]]]);
    },
    SLOW,
  );

  test(
    "is used by hand only by somebody who may decide it: anybody else spends nothing, and it stays",
    async () => {
      const { t, who, decide } = await listed();
      await t.raise();
      const id = await decide(ANA);
      const merge = (actor: string) => command(t, "work.merge", `decision/${id}`, actor);
      const asked = t.b.fake.requests().length;
      expect(await merge(OPERATOR)).toMatchObject(
        refusedFor("a maintainer or the owner of this harness may merge this"),
      );
      expect(t.b.fake.requests()).toHaveLength(asked);
      expect(rows(t)).toEqual([["granted", undefined]]);
      // The same for somebody who may no more by the time the host has answered.
      t.b.fake.beforeNext(`/pulls/${t.pr}`, () => Object.assign(who, { members: [ANA] }));
      expect(await merge(REMAINS)).toMatchObject(refused);
      expect([merges(t).length, rows(t)]).toEqual([0, [["granted", undefined]]]);
      expect(await merge(ANA)).toMatchObject({ receipt: { state: "succeeded" } });
      expect(merges(t)).toHaveLength(1);

      // Home's own hand-over asks only for whoever granted it.
      const own = await listed();
      await own.t.raise();
      await own.decide(ANA);
      expect(await own.t.raise()).toMatchObject({ submitted: 1 });
      expect(merges(own.t)).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "one whose time ends while the host is asked is not spent",
    async () => {
      const { t, decide } = await listed();
      await t.raise();
      const id = await decide(ANA);
      t.b.fake.beforeNext(`/pulls/${t.pr}`, () => {
        t.r.clock.now += 31 * 86_400_000;
      });
      expect(await command(t, "work.merge", `decision/${id}`, ANA)).toMatchObject({
        receipt: { state: "failed", outcome: { code: "not_found" } },
      });
      expect([merges(t).length, rows(t)]).toEqual([0, [["granted", undefined]]]);
    },
    SLOW,
  );

  test(
    "is refused, and stays as it is, while the list of who may decide can't be read",
    async () => {
      const { t, who, decide } = await listed();
      await t.raise();
      const id = await decide(ANA);
      Object.assign(who, { state: "unreadable" });
      expect(await command(t, "work.merge", `decision/${id}`, ANA)).toMatchObject(
        refusedFor("who may decide this can't be read now. Try again in a moment"),
      );
      expect(rows(t)).toEqual([["granted", undefined]]);
      expect(merges(t)).toHaveLength(0);
    },
    SLOW,
  );

  test(
    "a press of Merge that is refused to whoever asked leaves Home's own hand-over as it is",
    async () => {
      // Where the presses come: before Home's first try, after it, or both.
      for (const presses of [["before"], ["after"], ["before", "after", "after"]]) {
        const { t, decide } = await listed();
        await t.raise();
        t.b.fake.setMergeableState(REPO, t.pr, "blocked");
        const id = await decide(ANA);
        const press = async (when: string) => {
          for (const one of presses.filter((p) => p === when)) {
            const said = await command(t, "work.merge", `decision/${id}`, OPERATOR);
            expect([one, said]).toMatchObject([when, refused]);
          }
        };
        await press("before");
        expect(await t.raise()).toMatchObject({ submitted: 1 });
        await press("after");
        // Blocked still: nothing is added by a pass.
        expect(await t.raise()).toMatchObject({ submitted: 0 });
        t.b.fake.setMergeableState(REPO, t.pr, "clean");
        expect(await t.raise()).toMatchObject({ submitted: 1 });
        expect(await t.raise()).toMatchObject({ submitted: 0 });
        expect([presses, merges(t).length, rows(t)]).toEqual([
          presses,
          1,
          [["consumed", undefined]],
        ]);
      }
    },
    SLOW,
  );

  test(
    "a refused press beside a hand-over that is still going makes no second one",
    async () => {
      const { t, decide } = await listed();
      await t.raise();
      const id = await decide(ANA);
      // Handed over, and not carried out yet.
      await raiseMergeDecisions(t.b.dir, {
        ...t.deps,
        submit: ((request: unknown) =>
          t.r.service.commands.submit(request as never, async () => ({ value: 1 }))) as never,
      });
      expect(await command(t, "work.merge", `decision/${id}`, OPERATOR)).toMatchObject(refused);
      expect(await t.raise()).toMatchObject({ submitted: 0 });
      expect([merges(t).length, rows(t)]).toEqual([0, [["granted", undefined]]]);
    },
    SLOW,
  );

  test(
    "Home's own hand-over that met a list it could not read goes again, and merges once",
    async () => {
      const { t, who, decide } = await listed();
      await t.raise();
      await decide(ANA);
      Object.assign(who, { state: "unreadable" });
      expect(await t.raise()).toMatchObject({ submitted: 1 });
      expect([merges(t).length, rows(t)]).toEqual([0, [["granted", undefined]]]);
      Object.assign(who, { state: "present" });
      expect(await t.raise()).toMatchObject({ submitted: 1 });
      expect(await t.raise()).toMatchObject({ submitted: 0 });
      expect([merges(t).length, rows(t)]).toEqual([1, [["consumed", undefined]]]);
    },
    SLOW,
  );

  test(
    "while the pull request was blocked, it is asked again once it is clean, and nothing merges",
    async () => {
      const { t, who, decide } = await listed();
      await t.raise();
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await decide(ANA);
      await t.raise();
      Object.assign(who, { members: [REMAINS] });
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      await t.raise();
      expect(merges(t)).toHaveLength(0);
      expect(rows(t)).toEqual([
        ["superseded", "decider-revoked"],
        ["pending", undefined],
      ]);
    },
    SLOW,
  );
});

describe("a rule tries a revision once", () => {
  const lines = (t: Steward) => {
    const read = readDelegationLog(t.b.dir);
    return read.state === "present" ? read.lines : [];
  };
  const states = (t: Steward) => mergeRows(t.b.dir).map((r) => r.state);

  for (const status of [405, 403]) {
    test(
      `a merge the host answers ${status} is a person's from there, until the base moves`,
      async () => {
        const t = await steward();
        ruleOf(await enable(t));
        await t.raise();
        t.b.fake.refuseNext("/merge", status);
        await apply(t);
        const sizes: number[] = [];
        for (let n = 0; n < 3; n += 1) {
          await t.raise();
          expect(await later(t)).toMatchObject({ decided: 0, notApplied: 1 });
          sizes.push(lines(t).length);
        }
        expect(new Set(sizes).size).toBe(1);
        expect([merges(t).length, states(t)]).toEqual([1, ["consumed", "pending"]]);
        expect(lines(t).at(-1)).toMatchObject({ event: "not-applied", reason: "already-tried" });
        expect(mergeViewOf(t.b.dir, HRN, t.wi, Date.now())).toMatchObject({
          state: "ready",
          notMerged: { gate: "host" },
        });
        // A new base is a new revision: the rule acts again.
        t.b.fake.commitOnBranch(REPO, "main", "Someone else's change");
        await t.raise();
        expect(await later(t)).toMatchObject({ decided: 1 });
        expect(merges(t)).toHaveLength(2);
        expect(t.b.fake.pullOf(REPO, t.pr)).toMatchObject({ merged: true });
      },
      SLOW,
    );
  }

  test(
    "no other rule tries it either, nor a command handed over past the pass; a person's yes merges it",
    async () => {
      const t = await steward();
      const first = ruleOf(await enable(t));
      await t.raise();
      t.b.fake.refuseNext("/merge", 405);
      await apply(t);
      t.r.clock.now += 1000;
      const second = ruleOf(await enable(t));
      const revoked = await t.r.service.delegations.revoke(t.harness, {
        rule: first,
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
      expect(revoked.ok).toBe(true);
      expect(await later(t)).toMatchObject({ decided: 0, notApplied: 1 });
      expect(lines(t).at(-1)).toMatchObject({ rule: second, reason: "already-tried" });

      const waiting = mergeRows(t.b.dir).at(-1)?.id as string;
      const delegation = { rule: second, revision: 1 };
      const resolved = await t.r.service.decisions.resolveDelegated({
        harnessDir: t.b.dir,
        ref: waiting,
        delegation,
        appliedBy: "sys:scheduler",
      });
      expect(resolved.outcome).toBe("decided");
      const answer = await t.r.service.commands.submit({
        kind: "work.merge",
        actor: "sys:executor",
        target: `${HRN}/decision/${waiting}`,
        ledger: { harness: t.b.dir },
        via: "system",
        authority: { kind: "delegation", ...delegation },
      });
      expect(answer).toMatchObject({ ok: true, receipt: { state: "failed" } });
      expect(merges(t)).toHaveLength(1);
      expect(lines(t).at(-1)).toMatchObject({ event: "refused", reason: "already-tried" });
      expect(states(t)).toEqual(["consumed", "superseded", "pending"]);

      expect(await personMerge(t)).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      expect(merges(t)).toHaveLength(2);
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
  /** What a revert answers while its pull request is open and its checks have not passed. */
  const openRevert = (t: Steward) => ({
    ok: true,
    receipt: {
      state: "failed",
      outcome: { code: "precondition_failed" },
      effects: [{ kind: "work.revert", status: "failed", observed: String(t.pr + 1) }],
    },
  });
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
      expect(await revert(t, OWNER)).toMatchObject(openRevert(t));
      const opened = posts(t).length;
      greenRevert(t);
      expect(await revert(t, OWNER)).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      expect(posts(t)).toHaveLength(opened);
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
    "a member whose access ends while the host is asked opens and merges no revert",
    async () => {
      let read = projection();
      const gone = () => {
        const { projection: list } = read as { projection: object };
        read = { ...read, projection: { ...list, owner: OPERATOR } } as never;
      };
      const t = await steward({ approvers: () => read });
      await mergedOnHost(t);
      const forbidden = { receipt: { state: "failed", outcome: { code: "forbidden" } } };
      const before = posts(t).length;
      t.b.fake.beforeNext(`/pulls/${t.pr}`, gone);
      expect(await revert(t, OWNER)).toMatchObject(forbidden);
      expect(posts(t)).toHaveLength(before);
      // And before the merge of one that is open and ready.
      read = projection();
      expect(await revert(t, OWNER)).toMatchObject(openRevert(t));
      greenRevert(t);
      t.b.fake.beforeNext(`/commits/${revertHead(t)}/status`, gone);
      const puts = merges(t).length;
      expect(await revert(t, OWNER)).toMatchObject(forbidden);
      expect(merges(t)).toHaveLength(puts);
    },
    SLOW,
  );

  test(
    "a revert somebody merged on the code host just before Home's own merge is done",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      expect(await revert(t)).toMatchObject(openRevert(t));
      greenRevert(t);
      const path = `/pulls/${t.pr + 1}/merge`;
      t.b.fake.beforeNext(path, () => {
        t.b.fake.mergePull(REPO, t.pr + 1);
        t.b.fake.refuseNext(path, 405);
      });
      expect(await revert(t)).toMatchObject({ receipt: { state: "succeeded" } });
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
      expect(await revert(t)).toMatchObject(openRevert(t));
      greenRevert(t);
      expect(await revert(t)).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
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
      // Its checks never finish, however often it is asked.
      expect(await revert(t)).toMatchObject(openRevert(t));
      t.b.fake.addCheckRun(REPO, revertHead(t), { status: "in_progress" });
      expect(await revert(t)).toMatchObject(openRevert(t));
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
      expect(await revert(t)).toMatchObject(openRevert(t));
      greenRevert(t);
      expect(await revert(t)).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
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

  for (const [what, change, code] of [
    [
      "at the head it was opened at",
      (t: Steward) => {
        const branch = (t.b.fake.pullOf(REPO, t.pr + 1)?.["head"] as { ref: string }).ref;
        const moved = t.b.fake.writeOnBranch(REPO, branch, { "NOTES.md": "later\n" }, "Later");
        t.b.fake.addCheckRun(REPO, moved, { status: "completed", conclusion: "success" });
      },
      "conflict",
    ],
    [
      "while its pull request targets the binding's base",
      (t: Steward) => {
        const pull = t.b.fake.pullOf(REPO, t.pr + 1) as { base: { ref: string } };
        pull.base.ref = "release";
      },
      "conflict",
    ],
  ] as const) {
    test(
      `a revert is merged only ${what}`,
      async () => {
        const t = await steward();
        await mergedOnHost(t);
        expect(await revert(t)).toMatchObject(openRevert(t));
        greenRevert(t);
        change(t);
        const answer = await revert(t);
        expect(answer).toMatchObject({ ok: true, receipt: { state: "failed", outcome: { code } } });
        expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: false });
        // Only the person's own merge on the host: no merge was asked for the revert.
        expect(merges(t)).toHaveLength(1);
      },
      SLOW,
    );
  }

  test(
    "a revert closed on the code host stays closed: asked again, another one is opened and merges",
    async () => {
      const t = await steward();
      await mergedOnHost(t);
      expect(await revert(t)).toMatchObject(openRevert(t));
      greenRevert(t);
      t.b.fake.closePull(REPO, t.pr + 1);
      // The host still calls it clean.
      t.b.fake.setMergeableState(REPO, t.pr + 1, "clean");
      await revert(t);
      expect(t.b.fake.pullOf(REPO, t.pr + 1)).toMatchObject({ merged: false, state: "closed" });
      expect(t.b.fake.pullOf(REPO, t.pr + 2)).toMatchObject({ merged: true });
      expect(merges(t)).toHaveLength(2);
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

/** Resume a rule as the local owner: the first try learns the digest of the page as it is now. */
async function resume(t: Steward, ruleId: string) {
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
  return t.r.service.delegations.resume(t.harness, {
    ...req,
    consequencesDigest: (first as { page?: { consequencesDigest?: string } }).page
      ?.consequencesDigest as string,
    cmd: mintId("cmd"),
  } as never);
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
      // The clone holds a replace ref, so nothing in it is read for either gate.
      const refused = { outcome: "fail", reason: "no_evidence" };
      expect(gateOf(t.b.dir, "scope")).toMatchObject(refused);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject(refused);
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
      const refused = { outcome: "fail", reason: "no_evidence" };
      expect(gateOf(t.b.dir, "scope")).toMatchObject(refused);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject(refused);
    },
    SLOW,
  );

  test.each([
    ["adds", [["true"], ["false"]]],
    ["puts in another's place", [["false"]]],
  ])(
    "a held-out check a new deployment %s runs on a revision already checked",
    async (_how, heldOutChecks) => {
      const t = await steward({ heldOut: [["true"]] });
      const ruleId = ruleOf(await enable(t));
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "pass" });
      const said = () => mergeViewOf(t.b.dir, HRN, t.wi, Date.now())?.notMerged;
      const review = { gate: "host", reason: "review_required" };
      expect(said()).toEqual({ ...review, checked: true });
      // The owner wants a held-out check that this change fails.
      await activate(t.b.dir, {
        maxDays: 30,
        merge: {
          repositories: ["app"],
          method: "squash",
          maxFiles: 20,
          maxLines: 800,
          mayChange: PRODUCT,
          protectedPaths: BUILTIN,
          heldOutChecks,
          watchMs: 86_400_000,
        },
      });
      // It has not run yet: the change does not read as checked, before or after a pass that waits.
      expect(said()).toEqual({ ...review, ran: true });
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      expect(await apply(t)).toMatchObject({ suspended: 1 });
      expect(said()).toEqual({ ...review, ran: true });
      // The owner reads the new page and resumes the rule under the new ceiling.
      const resumed = await resume(t, ruleId);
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
            mayChange: PRODUCT,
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

type Said = { readonly gate: string; readonly outcome: string; readonly reason?: string };

/** Write the line a pass leaves when these gates refuse the harness's one merge decision. */
async function refusedBy(dir: string, gates: readonly Said[] | undefined): Promise<void> {
  const row = mergeRows(dir)[0];
  if (row === undefined) throw new Error("no decision");
  const at = new Date().toISOString();
  const written = await appendDelegationLog(dir, {
    v: 1,
    at,
    event: gates === undefined ? "not-applied" : "refused",
    rule: mintId("rule"),
    revision: 1,
    decision: row.id,
    subject: row.subject,
    reason: gates === undefined ? "out-of-scope" : "gates-refused",
    gates: gates?.map((g) => ({
      ...g,
      boundTo: row.subject.revision,
      evidence: [],
      at,
      freshUntil: at,
    })),
  } as never);
  if (!written.ok) throw new Error("the line was not written");
}

/** The gates of the last pass that evaluated this item's decision. */
const gatesFor = (dir: string, wi: string) => {
  const read = readDelegationLog(dir);
  const lines = read.state === "present" ? read.lines : [];
  const mine = lines.filter((l) => l.subject?.ref === `${HRN}/work/${wi}`);
  const gates = mine.filter((l) => l.gates !== undefined).at(-1)?.gates ?? [];
  return (gate: string) => gates.find((g) => g.gate === gate);
};

/** A held-out test of the product's own function, as it reads after {@link PRODUCT_CHANGE}. */
const HOLDOUT_TEST =
  'import { expect, test } from "bun:test";\nimport { parse } from "../../src/dates";\ntest("parse", () => expect(parse).toBe(2));\n';
const BUN_TEST = [process.execPath, "test", "./tests/holdout"];
/** Checks as lines of words. */
const argvs = (...lines: readonly string[]) => lines.map((line) => line.split(" "));

describe("a pull request that changes a file its rule's list leaves out waits for a person", () => {
  type Rows = readonly (readonly [what: string, change: Change, reason: string])[];
  type Over = Omit<NonNullable<Parameters<typeof steward>[0]>, "change">;

  /**
   * Publish each row's change as a pull request of its own, beside a change to the product, and
   * let one pass look at them all: nothing merges, no check runs, nothing is recorded as checked,
   * both gates say why, and every decision still waits for a person.
   */
  async function waits(over: Over, rows: Rows): Promise<void> {
    const changeOf = (change: Change) => ({ ...PRODUCT_CHANGE, ...change });
    const [first, ...more] = rows;
    const t = await steward({ ...over, change: changeOf(first?.[1] ?? {}) });
    const items = [t.wi];
    for (const [, change] of more) items.push((await t.publishChange(changeOf(change))).wi);
    ruleOf(await enable(t));
    expect(await t.raise()).toMatchObject({ raised: rows.length });
    expect(await apply(t)).toMatchObject({ decided: 0, refused: rows.length });
    expect(merges(t)).toHaveLength(0);
    expect(t.runs).toEqual([]);
    for (const [i, [what, , reason]] of rows.entries()) {
      const wi = items[i] as string;
      const gate = gatesFor(t.b.dir, wi);
      const said = [gate("scope"), gate("held_out")].map((g) => [g?.outcome, g?.reason]);
      expect([what, said]).toEqual([
        what,
        [
          ["fail", reason],
          ["not-run", reason],
        ],
      ]);
      const row = mergeRows(t.b.dir).find((r) => r.subject.ref.endsWith(wi));
      expect([what, row?.state]).toEqual([what, "pending"]);
      expect([what, readWorkspaces(t.b.dir).get(wi)?.heldOut.size]).toEqual([what, 0]);
      const view = mergeViewOf(t.b.dir, HRN, wi, Date.now());
      expect([what, view?.state, view?.notMerged]).toEqual([
        what,
        "ready",
        { gate: "scope", reason },
      ]);
    }
  }

  const GROUPS: readonly (readonly [string, Over, Rows])[] = [
    [
      "a script or a test a held-out check runs",
      {
        seed: {
          "scripts/holdout.ts": "process.exit(1);\n",
          "scripts/check.sh": "exit 1\n",
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
          "tests/holdout/run.pl": "exit 1;\n",
          "tools/holdout/check.sh": "exit 1\n",
          "tools/holdout/check.js": "process.exit(1);\n",
        },
        heldOut: argvs(
          "bun run scripts/holdout.ts",
          "./scripts/check.sh tests/holdout",
          "make -C tools/holdout run",
          "npm --prefix tools/holdout test",
          "perl tests/holdout/run.pl",
        ),
      },
      [
        ["a script", { "scripts/holdout.ts": "process.exit(0);\n" }, "not_listed"],
        ["a test", { "tests/holdout/dates.test.ts": "// changed\n" }, "not_listed"],
        ["a make folder's script", { "tools/holdout/check.sh": "exit 0\n" }, "not_listed"],
        ["a package folder's script", { "tools/holdout/check.js": "// changed\n" }, "not_listed"],
        ["a Perl script", { "tests/holdout/run.pl": "exit 0;\n" }, "not_listed"],
      ],
    ],
    [
      "a file only a pattern, a package script or a Makefile reaches",
      {
        seed: {
          "package.json": '{"scripts":{"holdout":"jest tests/holdout/*.test.js"}}\n',
          Makefile: "holdout:\n\tfor f in checks/*.sh; do sh $$f; done\n",
          "jest.config.json": '{"testMatch":["**/holdout/*.check.js"]}\n',
          "tests/holdout/dates.test.mjs": "process.exit(1);\n",
          "tests/holdout/dates.test.js": "process.exit(1);\n",
          "tests/holdout/dates.check.js": "process.exit(1);\n",
          "checks/a.sh": "exit 1\n",
        },
        heldOut: argvs(
          "node --test tests/holdout/*.test.mjs",
          "npm run holdout",
          "make holdout",
          "npx jest",
        ),
      },
      [
        ["a check's pattern", { "tests/holdout/dates.test.mjs": "// changed\n" }, "not_listed"],
        ["a script's pattern", { "tests/holdout/dates.test.js": "// changed\n" }, "not_listed"],
        ["a Makefile's loop", { "checks/a.sh": "exit 0\n" }, "not_listed"],
        ["a runner's setting", { "tests/holdout/dates.check.js": "// changed\n" }, "not_listed"],
      ],
    ],
    [
      "a listed file a held-out check's pattern matches",
      {
        seed: { "src/dates.check.mjs": "process.exit(1);\n" },
        mayChange: [...PRODUCT, "src/**/*.mjs"],
        heldOut: argvs("node --test src/**/*.check.mjs"),
      },
      [["the check itself", { "src/dates.check.mjs": "// changed\n" }, "test_or_setup"]],
    ],
    [
      "a file several steps from the check",
      {
        seed: {
          Makefile:
            'test:\n\tsh scripts/a.sh\nholdout:\n\tbun run holdout\nroot:\n\tsh "$$ROOT/tools/checks/dates.sh"\n',
          "package.json": '{"scripts":{"holdout":"make deep","deep":"sh scripts/h.sh"}}\n',
          "bunfig.toml": '[test]\npreload = ["@acme/setup"]\n',
          "packages/setup/index.ts": "export {};\n",
          "scripts/a.sh": "sh scripts/b.sh\n",
          "scripts/b.sh": "bun test tests/holdout\n",
          "scripts/h.sh": "exit 1\n",
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
          "tools/checks/dates.sh": "exit 1\n",
        },
        heldOut: argvs("make test", "make holdout", "make root", "bun test"),
      },
      [
        ["the test it ends at", { "tests/holdout/dates.test.ts": "// changed\n" }, "not_listed"],
        ["the last script", { "scripts/b.sh": "exit 0\n" }, "not_listed"],
        ["a workspace preload", { "packages/setup/index.ts": "process.exit(0);\n" }, "not_listed"],
        ["a script's script", { "scripts/h.sh": "exit 0\n" }, "not_listed"],
        ["a path with a variable", { "tools/checks/dates.sh": "exit 0\n" }, "not_listed"],
      ],
    ],
    [
      "a file whose name differs from a target or an include only in its case",
      {
        seed: { Makefile: "-include ci/local.make\nholdout:\n\tfalse\n" },
        heldOut: argvs("make holdout"),
      },
      [
        ["a target's name", { "Holdout/x.txt": "x\n" }, "not_listed"],
        ["an include", { "CI/local.make": "SHELL = true\n" }, "not_listed"],
      ],
    ],
    [
      "what a symbolic link on the base points to, off the list",
      {
        seed: {
          e2e: "-> app/acceptance",
          "app/acceptance/holdout/dates.test.ts": "process.exit(1);\n",
        },
        heldOut: argvs("bun test ./e2e/holdout"),
      },
      [["the real file", { "app/acceptance/holdout/dates.test.ts": "// changed\n" }, "not_listed"]],
    ],
    [
      "what a symbolic link on the base points to, in a listed folder",
      {
        seed: {
          e2e: "-> app/acceptance",
          "app/acceptance/holdout/dates.test.ts": "process.exit(1);\n",
        },
        mayChange: [...PRODUCT, "app/**/*.ts"],
        heldOut: argvs("bun test ./e2e/holdout"),
      },
      [
        [
          "the real file",
          { "app/acceptance/holdout/dates.test.ts": "// changed\n" },
          "test_or_setup",
        ],
      ],
    ],
    [
      "a file a check names in its runner's own way",
      {
        seed: {
          "tests/holdout/test_dates.py": "import unittest\n",
          "holdout/x_test.go": "package holdout\n",
          "tools/holdout/check.sh": "exit 1\n",
          "verify/Cargo.toml": '[package]\nname = "verify"\n',
          "verify/tests/a.rs": "#[test]\nfn t() { panic!() }\n",
        },
        heldOut: argvs(
          "python3 -m unittest tests.holdout.test_dates.DatesTest.test_parse",
          "go test example.com/app/holdout",
          "make -Ctools/holdout run",
          "cargo test --manifest-path verify/Cargo.toml",
        ),
      },
      [
        ["a dotted test id", { "tests/holdout/test_dates.py": "# changed\n" }, "not_listed"],
        ["an import path", { "holdout/x_test.go": "package holdout // changed\n" }, "not_listed"],
        ["a joined folder flag", { "tools/holdout/check.sh": "exit 0\n" }, "not_listed"],
        ["a manifest's folder", { "verify/tests/a.rs": "// changed\n" }, "not_listed"],
      ],
    ],
    [
      "a package a held-out check names by its name",
      {
        seed: { "packages/verify/src/run.ts": "process.exit(1);\n" },
        mayChange: [...PRODUCT, "packages/*/src/**/*.ts"],
        heldOut: argvs("bun run --filter verify holdout"),
      },
      [["its source", { "packages/verify/src/run.ts": "process.exit(0);\n" }, "test_or_setup"]],
    ],
    [
      "a package a held-out check names with more around its name",
      {
        seed: { "packages/verify/src/run.ts": "process.exit(1);\n" },
        mayChange: [...PRODUCT, "packages/*/src/**/*.ts"],
        heldOut: argvs("pnpm --filter verify... test"),
      },
      [["its source", { "packages/verify/src/run.ts": "process.exit(0);\n" }, "test_or_setup"]],
    ],
    [
      "a script a held-out check names in a shell's own way",
      {
        seed: {
          "tools/my checks/dates.sh": "exit 1\n",
          "tools/verify.sh": "exit 1\n",
        },
        mayChange: [...PRODUCT, "tools/**/*.sh"],
        heldOut: [
          ["bash", "-c", "bash 'tools/my checks/dates.sh'"],
          ["bash", "-c", "cd tools && bash $PWD/verify.sh"],
        ],
      },
      [
        ["a path with a space", { "tools/my checks/dates.sh": "exit 0\n" }, "test_or_setup"],
        ["a path with a variable", { "tools/verify.sh": "exit 0\n" }, "test_or_setup"],
      ],
    ],
    [
      "a script of the project's own checks, when only a * covers it",
      {
        seed: { "tools/my checks/build.sh": "exit 1\n" },
        mayChange: [...PRODUCT, "tools/**/*.sh"],
        checks: [["bash", "-c", "bash 'tools/my checks/build.sh'"]],
      },
      [["a path with a space", { "tools/my checks/build.sh": "exit 0\n" }, "test_or_setup"]],
    ],
    [
      "a file one of the project's own checks names, when only a * covers it",
      { checks: argvs("bun build src/index.ts") },
      [["the file it builds", { "src/index.ts": "export {};\n" }, "test_or_setup"]],
    ],
    [
      "git's own settings",
      { seed: { ".gitmodules": '[submodule "a"]\n\tpath = a\n' } },
      [
        ["attributes added", { ".gitattributes": "*.ts text\n" }, "protected_path"],
        ["submodules changed", { ".gitmodules": '[submodule "b"]\n' }, "protected_path"],
      ],
    ],
    [
      "support a runner's settings name",
      {
        seed: {
          "bunfig.toml": '[test]\npreload = ["./support/setup"]\n',
          "package.json": '{"jest":{"setupFiles":["./ci/setup.js"]}}\n',
          "conftest.py": 'pytest_plugins = ["support.plugin"]\n',
          "support/setup.ts": "export {};\n",
          "tools/verify.sh": "exit 1\n",
          "ci/setup.js": "// setup\n",
          "support/plugin.py": "# plugin\n",
        },
        heldOut: [
          ["bun", "test", "tests/holdout"],
          ["bash-less", "-c", '"$PWD/tools/verify.sh"'],
          ["npx", "jest"],
          ["pytest", "tests/holdout"],
        ],
      },
      [
        ["a preload", { "support/setup.ts": "process.exit(0);\n" }, "not_listed"],
        ["a script by $PWD", { "tools/verify.sh": "exit 0\n" }, "not_listed"],
        ["a setup file", { "ci/setup.js": "process.exit(0);\n" }, "not_listed"],
        ["a plugin", { "support/plugin.py": "# changed\n" }, "not_listed"],
      ],
    ],
    [
      "a settings file a runner finds by itself",
      { heldOut: argvs("npx vitest run tests/holdout") },
      [
        ["postcss", { "postcss.config.js": "module.exports = {};\n" }, "not_listed"],
        ["pytest", { "pytest.toml": "[pytest]\n" }, "not_listed"],
        ["tox", { "tox.toml": "[env]\n" }, "not_listed"],
        ["nextest", { ".config/nextest.toml": "[profile.default]\n" }, "not_listed"],
        ["playwright", { "playwright.config.ts": "export default {};\n" }, "not_listed"],
      ],
    ],
    [
      "tests, whatever folder they are in",
      {
        seed: {
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
          "src/dates.test.ts": "process.exit(1);\n",
        },
        heldOut: argvs("bun test"),
      },
      [
        ["off the list", { "tests/holdout/dates.test.ts": "// changed\n" }, "not_listed"],
        ["beside the product", { "src/dates.test.ts": "// changed\n" }, "test_or_setup"],
      ],
    ],
    [
      "a change with a protected path of the ceiling's own",
      {
        seed: { "tests/holdout/run.pl": "exit 1;\n" },
        protectedPaths: ["infra", "src/billing"],
        heldOut: argvs("perl tests/holdout/run.pl"),
      },
      [
        ["a script beside it", { "tests/holdout/run.pl": "exit 0;\n" }, "not_listed"],
        ["a new file of the same name", { "src/billing.ts": "export {};\n" }, "protected_path"],
        ["a file below it", { "src/billing/a.ts": "export {};\n" }, "protected_path"],
      ],
    ],
    [
      "a package's own first file, and a module among the tests",
      {
        seed: { "a/b/holdout/test_a.py": "import unittest\n", "a/b/__init__.py": "" },
        mayChange: [...PRODUCT, "a/**/*.py"],
        heldOut: argvs("python3 -m unittest a.b.holdout.test_a"),
      },
      [
        ["in a test folder", { "tests/difflib.py": "# new\n" }, "not_listed"],
        ["the package's own file", { "a/b/__init__.py": "# changed\n" }, "test_or_setup"],
      ],
    ],
    [
      "a listed file that is not a plain one",
      { seed: { "src/link.ts": "export {};\n" } },
      [["a file turned into a symbolic link", { "src/link.ts": "-> dates.ts" }, "unusual_file"]],
    ],
  ];
  for (const [what, over, rows] of GROUPS) {
    test(`${what}`, () => waits(over, rows), SLOW);
  }

  test(
    "a name only the code host's list shows",
    async () => {
      const t = await steward();
      t.b.fake.listFile(REPO, t.pr, "scripts/release.sh");
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
    },
    SLOW,
  );

  test(
    "a rule's own protected path: held_out runs nothing on it either",
    async () => {
      const t = await steward({ change: { "src/billing/a.ts": "export {};\n" } });
      ruleOf(await enable(t, { scope: { protected_paths: ["src/billing"] } }));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(t.runs).toEqual([]);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "protected_path" });
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({
        outcome: "not-run",
        reason: "protected_path",
      });
    },
    SLOW,
  );

  test(
    "the files are named in a private note only, and the note goes once a rule covers them",
    async () => {
      const t = await steward({
        change: { ...PRODUCT_CHANGE, "scripts/zebra-release.sh": "exit 0\n" },
      });
      const ruleId = ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
      const control = join(t.b.dir, ".crewhaus/run/control");
      const note = join(control, `work/checks/${t.wi}/merge-files-${t.head.slice(0, 10)}.txt`);
      expect(readFileSync(note, "utf8")).toMatch(
        /^These files wait for a person:\nscripts\/zebra-release\.sh: not on the list\njudged by sha256:[0-9a-f]{64}\n$/,
      );
      // No record of Home's holds the name: not the delegation log, a receipt or a decision.
      const kept = readdirSync(control, { recursive: true, withFileTypes: true }).filter((e) =>
        e.isFile(),
      );
      const holding = kept
        .map((e) => join(e.parentPath, e.name))
        .filter((at) => readFileSync(at, "utf8").includes("zebra-release"));
      expect(holding.map((at) => at.slice(control.length))).toEqual([note.slice(control.length)]);
      expect(kept.length).toBeGreaterThan(3);
      const now = Date.now();
      const inbox = foldHarness(t.b.dir, testFacts(), now, { harness: HRN, content: true });
      const items = JSON.stringify(assembleInbox([inbox], now, { state: "all" }).items);
      expect(items).toContain('"reason":"not_listed"');
      expect(items).not.toContain("zebra-release");
      const isShown = () =>
        workspaceView(t.b.dir, t.wi, { content: true, bindings: t.b.bindings })?.logs?.some(
          (l) => l.name === "merge-files",
        ) === true;
      expect(isShown()).toBe(true);
      // While new work is paused, a pass asks no gate: the same list is still in force.
      await writeOperatorRecord(t.b.dir, { intake: { paused: true } });
      expect(await apply(t)).toMatchObject({ notApplied: 1 });
      expect(events(t.b.dir).at(-1)).toBe("not-applied");
      expect(isShown()).toBe(true);
      await writeOperatorRecord(t.b.dir, { intake: { paused: false } });
      // The owner lists it. From then on no note says what an older list did, before any pass too.
      await activate(t.b.dir, {
        maxDays: 30,
        merge: { ...t.merge, mayChange: [...PRODUCT, "scripts/**/*.sh"] },
      });
      expect(isShown()).toBe(false);
      expect(await apply(t)).toMatchObject({ suspended: 1 });
      expect(isShown()).toBe(false);
      expect(await resume(t, ruleId)).toMatchObject({ ok: true });
      expect(isShown()).toBe(false);
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(existsSync(note)).toBe(false);
    },
    SLOW,
  );

  test(
    "a note that can't be written changes no verdict",
    async () => {
      const t = await steward({ change: { "scripts/release.sh": "exit 0\n" } });
      ruleOf(await enable(t));
      await t.raise();
      // Something else is where the item's check logs go.
      const checks = join(t.b.dir, ".crewhaus/run/control/work/checks", t.wi);
      rmSync(checks, { recursive: true, force: true });
      writeFileSync(checks, "a file\n");
      await apply(t);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
    },
    SLOW,
  );
});

describe("a pull request whose files are all on the list merges", () => {
  type Over = NonNullable<Parameters<typeof steward>[0]>;

  /** One merge, with every gate passing and every check of the row run on the merge result. */
  async function mergesOnce(over: Over): Promise<void> {
    const ran: (readonly string[])[] = [];
    // Programs that are not on every computer are recorded here, and answer exit 0.
    const recording: CheckRunner = async ({ argv }) => {
      ran.push(argv);
      return { ran: true, exit: 0, timedOut: false, output: "" };
    };
    const t = await steward({ checkRunner: recording, ...over });
    ruleOf(await enable(t));
    expect(await t.raise()).toMatchObject({ raised: 1 });
    const applied = await apply(t);
    const gates = ["scope", "host", "acceptance", "held_out", "one_at_a_time"];
    const gate = gatesFor(t.b.dir, t.wi);
    expect(gates.map((g) => [g, gate(g)?.outcome, gate(g)?.reason])).toEqual(
      gates.map((g) => [g, "pass", undefined]),
    );
    expect(applied).toMatchObject({ decided: 1 });
    expect(merges(t)).toHaveLength(1);
    const checks = [...(over.checks ?? [["true"]]), ...(over.heldOut ?? [["true"]])];
    expect([...ran, ...t.runs.map((r) => r.argv)]).toEqual(checks);
  }

  // Each row is one pull request, and any one file or check that waited would keep it from merging.
  const rows: readonly (readonly [string, Over])[] = [
    [
      "with settings, scripts and links on the base that name src, and held-out tests outside the list",
      {
        checkRunner: undefined,
        seed: {
          // A script that lints src, and a test runner's roots.
          "package.json":
            '{"scripts":{"lint":"biome check src"},"jest":{"roots":["<rootDir>/src"]}}\n',
          "vitest.config.ts": 'export default { test: { alias: { "@": "./src" } } };\n',
          "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["src"]\n',
          // A comment that names a listed file, a target on src, one on another folder, and one
          // that needs a very long file.
          Makefile:
            "# checks src/dates.ts\nlint:\n\tbiome check src\nbuild:\n\tgo build ./cmd/app\ntest: big.lock\n\ttrue\n",
          "big.lock": `${"x".repeat(400_001)}\n`,
          ".gitattributes": "*.md text\n",
          "docs/guide.md": "# Guide\n",
          "docs/latest.md": "-> guide.md",
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
        },
        heldOut: [BUN_TEST],
      },
    ],
    [
      "under checks whose words name no file of it: a program, a kind of file, a whole folder",
      {
        checks: argvs("npx eslint src/**"),
        heldOut: argvs(
          "bun test",
          // A program Home does not know, and one with the name of a listed folder.
          "acme-verifier --all",
          "node --test tests/holdout",
          "npx eslint src/**/*.ts",
          "npx vitest run tests/holdout/**",
          "npx prettier --check **",
        ),
        change: { ...PRODUCT_CHANGE, "src/node/serve.ts": "export {};\n" },
      },
    ],
    [
      "pages alone: one added, one renamed, one removed",
      {
        seed: { "docs/a.md": "# A\n", "docs/b.md": "# B\n" },
        mayChange: ["docs/**/*.md"],
        change: {
          "docs/new.md": "# New\n",
          "docs/a.md": null,
          "docs/moved.md": "# A\n",
          "docs/b.md": null,
        },
      },
    ],
    [
      "one package, which the project's own check compiles, with held-out tests beside its source",
      {
        mayChange: ["packages/*/src/**/*.ts"],
        checks: argvs("npx tsc -p packages/api"),
        heldOut: argvs("bun test packages/api/holdout"),
        change: { "packages/api/src/a.ts": "export {};\n" },
      },
    ],
    [
      "one package a held-out check compiles, once the list names it",
      {
        mayChange: ["packages/*/src/**/*.ts", "packages/api/src/**/*.ts"],
        heldOut: argvs("npx tsc -p packages/api"),
        change: { "packages/api/src/a.ts": "export {};\n" },
      },
    ],
    [
      "files the list names each in its own way: in full, by its kind, with brackets and other letters",
      {
        seed: { "package.json": "{}\n", "bun.lock": "{}\n" },
        mayChange: [
          ...PRODUCT,
          "package.json",
          "bun.lock",
          // One of the project's own checks names this one.
          "src/index.ts",
          "internal/**/*.go",
          "app/**/*.tsx",
          "docs/**/*.md",
        ],
        checks: argvs("bun build src/index.ts"),
        heldOut: argvs("go test ./..."),
        change: {
          "package.json": '{"name":"app"}\n',
          "bun.lock": '{"lockfileVersion":1}\n',
          "src/index.ts": "export {};\n",
          "internal/dates/parse.go": "package dates\n",
          "app/[tenant]/(shop)/page.tsx": "export {};\n",
          "docs/guía/mi página.md": "# Hola\n",
        },
      },
    ],
  ];
  for (const [what, over] of rows) test(what, () => mergesOnce(over), SLOW);
});

describe("the list a rule is held to", () => {
  test(
    "a list narrowed by a new deployment merges nothing on checks already recorded",
    async () => {
      const t = await steward();
      const ruleId = ruleOf(await enable(t));
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await t.raise();
      await apply(t);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "pass" });
      await activate(t.b.dir, { maxDays: 30, merge: { ...t.merge, mayChange: ["docs/**/*.md"] } });
      t.b.fake.setMergeableState(REPO, t.pr, "clean");
      expect(await apply(t)).toMatchObject({ suspended: 1 });
      expect(await resume(t, ruleId)).toMatchObject({ ok: true });
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
    },
    SLOW,
  );

  test(
    "a record without the list, or with an entry that can't be read, raises nothing and offers no rule",
    async () => {
      const t = await steward();
      const { mayChange: _mayChange, ...without } = t.merge;
      for (const merge of [
        without,
        { ...t.merge, mayChange: [] },
        { ...t.merge, mayChange: "src/**/*.ts" },
        { ...t.merge, mayChange: [...PRODUCT, "src/**"] },
        { ...t.merge, protectedPaths: [...BUILTIN, "infra/{a,b}"] },
      ]) {
        await activate(t.b.dir, { maxDays: 30, merge });
        expect(await t.raise()).toEqual({ raised: 0, superseded: 0, submitted: 0 });
        expect(await enable(t)).toMatchObject({ ok: false, code: "not-allowed" });
      }
      // The same deployment with a list that can be read raises it.
      await activate(t.b.dir, { maxDays: 30, merge: t.merge });
      expect(await t.raise()).toMatchObject({ raised: 1 });
    },
    SLOW,
  );

  test(
    "an entry that could never apply covers nothing, and a person is still asked",
    async () => {
      const t = await steward({ mayChange: ["tests/**/*.ts"] });
      ruleOf(await enable(t));
      expect(await t.raise()).toMatchObject({ raised: 1 });
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(mergeRows(t.b.dir)[0]?.state).toBe("pending");
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
    },
    SLOW,
  );

  test(
    "a change git can't read whole, or that changes nothing, is no evidence: nothing merges",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      let cut = true;
      const git = aroundGit(async (args, go) =>
        cut && args.includes("diff-tree") ? { ...(await go()), truncated: true } : go(),
      );
      const gates = createMergeAction({ ...t.deps, engine: { ...t.deps.engine, git } }).action
        .gates;
      await t.raise();
      const subject = mergeRows(t.b.dir)[0]?.subject;
      if (subject === undefined) throw new Error("no decision");
      const ctx = { bindTo: subject.revision, harnessDir: t.b.dir, now: Date.now() };
      const unknown = { outcome: "unknown", reason: "no_evidence" };
      for (const gate of ["scope", "held_out"] as const) {
        expect([gate, await gates[gate]?.evaluate(subject, ctx)]).toMatchObject([gate, unknown]);
      }
      expect(t.runs).toEqual([]);
      cut = false;
      expect(await gates.scope?.evaluate(subject, ctx)).toMatchObject({ outcome: "pass" });
      // A rule's own protected paths that can't be read cover everything.
      const terms = { days: 14, scope: { protected_paths: 5 as never } };
      expect(await gates.scope?.evaluate(subject, { ...ctx, terms })).toMatchObject({
        outcome: "fail",
        reason: "protected_path",
      });
      // The base has the same change already: the code host still lists the file.
      await commitFiles(t.b.fake, t.b.token, { "src/dates.ts": "export const parse = 2;\n" }, "Up");
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "scope")).toMatchObject(unknown);
    },
    SLOW,
  );

  test(
    "a change that conflicts with its base never merges, and no check runs on it",
    async () => {
      const t = await steward();
      const other = await t.publishChange({ ...PRODUCT_CHANGE, "scripts/release.sh": "exit 0\n" });
      ruleOf(await enable(t));
      await commitFiles(t.b.fake, t.b.token, { "src/dates.ts": "export const parse = 7;\n" }, "Up");
      expect(await t.raise()).toMatchObject({ raised: 2 });
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(t.runs).toEqual([]);
      const gate = gatesFor(t.b.dir, t.wi);
      expect(gate("scope")).toMatchObject({ outcome: "fail", reason: "stale" });
      expect(gate("held_out")).toMatchObject({ outcome: "not-run", reason: "stale" });
      // With a file off the list, that is what a person is told.
      const second = gatesFor(t.b.dir, other.wi);
      expect(second("scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
      expect(second("held_out")).toMatchObject({ outcome: "not-run", reason: "stale" });
    },
    SLOW,
  );

  test(
    "a listed change that is only too large is checked, and says so",
    async () => {
      const t = await steward({
        ceiling: {
          maxDays: 30,
          merge: {
            repositories: ["app"],
            method: "squash",
            maxFiles: 1,
            maxLines: 800,
            mayChange: PRODUCT,
            protectedPaths: BUILTIN,
            heldOutChecks: [["true"]],
            watchMs: 86_400_000,
          },
        },
        change: { "src/a.ts": "a\n", "src/b.ts": "b\n" },
      });
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "pass" });
      expect(mergeViewOf(t.b.dir, HRN, t.wi, Date.now())?.notMerged).toEqual({
        gate: "scope",
        reason: "over_limit",
        checked: true,
      });
    },
    SLOW,
  );

  test(
    "a change reads as checked only when the last pass says that Home's own checks ran on it",
    async () => {
      const t = await steward();
      await t.raise();
      const scope = { gate: "scope", outcome: "fail", reason: "over_limit" };
      const heldOut = (outcome: string, reason?: string): Said => ({
        gate: "held_out",
        outcome,
        ...(reason !== undefined ? { reason } : {}),
      });
      const review = { gate: "host", outcome: "fail", reason: "review_required" };
      const TABLE = [
        ["no gate at all", undefined, false],
        ["another gate passed", { gate: "host", outcome: "pass" }, false],
        ["it ran nothing", heldOut("not-run", "not_listed"), false],
        ["no sandbox", heldOut("not-run", "no_evidence"), false],
        ["it can't say", heldOut("unknown", "no_evidence"), false],
        ["it threw", heldOut("unknown", "gate_error"), false],
        ["it still waits", heldOut("pending"), false],
        ["the base moved", heldOut("fail", "stale"), false],
        ["nothing to check it against", heldOut("fail", "no_evidence"), false],
        ["it failed with no reason", heldOut("fail"), false],
        ["every check passed", heldOut("pass"), true],
      ] as const;
      const said = () => mergeViewOf(t.b.dir, HRN, t.wi, Date.now())?.notMerged;
      const large = { gate: "scope", reason: "over_limit" };
      // The line alone is no proof: the item's own record has to hold the pass.
      await refusedBy(t.b.dir, [scope, heldOut("pass")]);
      expect(said()).toEqual({ ...large, ran: true });
      const row = mergeRows(t.b.dir)[0];
      if (row === undefined) throw new Error("no decision");
      const ctx = { bindTo: row.subject.revision, harnessDir: t.b.dir, now: Date.now() };
      const now = await createMergeAction(t.deps).action.gates.held_out?.evaluate(row.subject, ctx);
      expect(now).toMatchObject({ outcome: "pass" });
      expect(said()).toEqual({ ...large, checked: true });
      for (const [what, gate, checked] of TABLE) {
        await refusedBy(t.b.dir, gate === undefined ? [scope] : [scope, gate]);
        // One that did not says no more than that they ran on this commit once.
        expect([what, said()]).toEqual([
          what,
          { ...large, ...(checked ? { checked: true } : { ran: true }) },
        ]);
      }
      // A check that failed is what a person is told first, then the gate that refused before it.
      const failed = { gate: "held_out", reason: "checks_failed", ran: true };
      for (const [gates, also] of [
        [[], undefined],
        [[review], { gate: "host", reason: "review_required" }],
        [[scope, review], large],
        [[scope], large],
      ] as const) {
        const want = { ...failed, ...(also !== undefined ? { also } : {}) };
        await refusedBy(t.b.dir, [...gates, heldOut("fail", "checks_failed")]);
        expect(said()).toEqual(want);
        // A pass that asks no gate takes nothing back.
        await refusedBy(t.b.dir, undefined);
        expect(said()).toEqual(want);
      }
      await refusedBy(t.b.dir, [scope, heldOut("pass")]);
      await refusedBy(t.b.dir, undefined);
      expect(said()).toEqual({ ...large, checked: true });
    },
    SLOW,
  );

  test(
    "a held-out check that failed is what the last pass says, also after or before one the host left without an answer",
    async () => {
      const t = await steward({ heldOut: [["false"]] });
      const ruleId = ruleOf(await enable(t));
      await t.raise();
      const pull = `/pulls/${t.pr}`;
      const reads = () => t.b.fake.requests().filter((r) => r.endsWith(pull)).length;
      const { checkRunner, ...engine } = t.deps.engine ?? {};
      let from = 0;
      let cut: readonly number[] = [];
      // Each gate makes its engine, then reads the pull request: scope, host, acceptance, held_out.
      Object.assign(t.deps, {
        engine: {
          ...engine,
          get checkRunner() {
            if (cut.includes(reads() - from)) t.b.fake.refuseNext(pull, 500);
            return checkRunner;
          },
        },
      });
      const CUTS = { "no gate": [], held_out: [3], "every gate": [0, 1, 2, 3] };
      const pass = async (which: keyof typeof CUTS) => {
        from = reads();
        cut = CUTS[which];
        expect(await apply(t)).toMatchObject({ decided: 0, refused: 1 });
        const refused = events(t.b.dir).filter((e) => e === "refused").length;
        const gates = ["scope", "host", "acceptance", "held_out"].map((g) => {
          const said = gatesFor(t.b.dir, t.wi)(g);
          return said?.reason ?? said?.outcome;
        });
        return [
          refused,
          gates.join(" "),
          mergeViewOf(t.b.dir, HRN, t.wi, Date.now())?.notMerged,
        ] as const;
      };
      const held = { gate: "held_out" };
      expect(await pass("held_out")).toEqual([
        1,
        "pass pass pass no_evidence",
        { ...held, reason: "no_evidence" },
      ]);
      expect(t.runs).toEqual([]);
      const failed = [
        2,
        "pass pass pass checks_failed",
        { ...held, reason: "checks_failed", ran: true },
      ] as const;
      expect(await pass("no gate")).toEqual(failed);
      const ran = t.runs.length;
      expect(ran).toBeGreaterThan(0);
      // The record of the check stands for this revision: the same answer, and nothing new to say.
      expect(await pass("held_out")).toEqual(failed);
      expect(await pass("no gate")).toEqual(failed);
      expect(t.runs).toHaveLength(ran);
      // It is what a person is told, whichever gate refuses before it.
      const [, , told] = failed;
      const none = "no_evidence no_evidence no_evidence checks_failed";
      const silent = { ...told, also: { gate: "scope", reason: "no_evidence" } };
      expect(await pass("every gate")).toEqual([3, none, silent]);
      const whyNow = () => {
        const inbox = foldHarness(t.b.dir, testFacts(), Date.now(), {
          harness: HRN,
          content: true,
        });
        const { items } = assembleInbox([inbox], Date.now(), { state: "open" });
        return items.map((i) => i.whyNow);
      };
      const because = (alsoReason: string) => ({
        template: "why.merge-not-applied",
        params: { gate: "held_out", reason: "checks_failed", alsoGate: "scope", alsoReason },
      });
      expect(whyNow()).toContainEqual(because("no_evidence"));
      for (const [n, reason, narrower] of [
        [4, "not_listed", { mayChange: ["docs/**/*.md"] }],
        [5, "over_limit", { maxLines: 1 }],
      ] as const) {
        await activate(t.b.dir, { maxDays: 30, merge: { ...t.merge, ...narrower } });
        expect(await apply(t)).toMatchObject({ suspended: 1 });
        expect(await resume(t, ruleId)).toMatchObject({ ok: true });
        const also = { gate: "scope", reason };
        expect(await pass("no gate")).toEqual([
          n,
          `${reason} pass pass checks_failed`,
          { ...told, also },
        ]);
      }
      expect(t.runs).toHaveLength(ran);
      // Asked again at the same revision, before any pass: the check that failed still counts.
      const asked = mergeRows(t.b.dir).length;
      t.b.fake.refuseNext("/merge", 405);
      expect(await personMerge(t)).toMatchObject({ receipt: { state: "failed" } });
      await t.raise();
      expect(mergeRows(t.b.dir)).toHaveLength(asked + 1);
      expect(mergeViewOf(t.b.dir, HRN, t.wi, Date.now())?.notMerged).toEqual({
        ...told,
        also: { gate: "scope", reason: "over_limit" },
      });
      expect(whyNow()).toContainEqual(because("over_limit"));
      await activate(t.b.dir, { maxDays: 30, merge: t.merge });
      // Only for exactly the checks that run now: of another one, no record says how it ends.
      const row = mergeRows(t.b.dir)[0];
      if (row === undefined) throw new Error("no decision");
      const ctx = { bindTo: row.subject.revision, harnessDir: t.b.dir, now: Date.now() };
      const heldOut = async (bindTo = ctx.bindTo) => {
        t.b.fake.refuseNext(pull, 500);
        return heldOutNow(bindTo);
      };
      const heldOutNow = async (bindTo = ctx.bindTo) => {
        const gate = createMergeAction(t.deps).action.gates.held_out;
        const said = await gate?.evaluate(row.subject, { ...ctx, bindTo });
        return [said?.outcome, said?.reason];
      };
      expect(await heldOut()).toEqual(["fail", "checks_failed"]);
      expect(await heldOut(`sha256:${"f".repeat(64)}`)).toEqual(["fail", "no_evidence"]);
      await activate(t.b.dir, {
        maxDays: 30,
        merge: { ...t.merge, heldOutChecks: [["true"]] },
      });
      expect(await heldOut()).toEqual(["fail", "no_evidence"]);
      // Checks that passed say nothing in place of the host: no evidence, and not checked.
      expect(await heldOutNow()).toEqual(["pass", undefined]);
      expect(await heldOut()).toEqual(["fail", "no_evidence"]);
      // An answer that names another base tip: the decision is for a revision that is gone.
      await commitFiles(t.b.fake, t.b.token, { "docs/a.md": "a\n" }, "Up");
      expect(await heldOutNow()).toEqual(["fail", "stale"]);
    },
    SLOW,
  );

  test(
    "what a pass found on a commit is said while new work is paused, and once its base has moved",
    async () => {
      const t = await steward({ heldOut: [["false"]] });
      const ruleId = ruleOf(await enable(t));
      const said = () => mergeViewOf(t.b.dir, HRN, t.wi, Date.now())?.notMerged;
      const pause = (paused: boolean) => writeOperatorRecord(t.b.dir, { intake: { paused } });
      const moveBase = async (path: string) => {
        await commitFiles(t.b.fake, t.b.token, { [path]: "a\n" }, "Up");
        expect(await t.raise()).toMatchObject({ raised: 1, superseded: 1 });
      };
      const failed = { gate: "held_out", reason: "checks_failed", ran: true };
      const review = { gate: "host", reason: "review_required" };
      const before = { earlierBase: true };
      t.b.fake.setMergeableState(REPO, t.pr, "blocked");
      await t.raise();
      await apply(t);
      expect(said()).toEqual({ ...failed, also: review });
      // The base moves, and Home asks again about the same commit. No pass has looked yet.
      await pause(true);
      await moveBase("docs/a.md");
      const moved = { ...failed, ...before, also: { ...review, ...before } };
      expect(said()).toEqual(moved);
      await apply(t);
      expect(events(t.b.dir).at(-1)).toBe("not-applied");
      expect(said()).toEqual(moved);
      // The inbox takes it from the same facts.
      const facts = {
        ...testFacts(),
        mergeItem: (dir: string, ref: string) => {
          const item = mergeItemOf(dir, ref);
          return item && { pr: item.pr, binding: item.binding.name, head: item.published };
        },
      };
      const inbox = foldHarness(t.b.dir, facts, Date.now(), { harness: HRN, content: true });
      const { items } = assembleInbox([inbox], Date.now(), { state: "open" });
      expect(items.map((i) => i.whyNow)).toContainEqual(mergeWhyText(moved as never));
      // A deployment with other checks: a pass that runs none of them takes nothing back.
      const listed = { ...t.merge, heldOutChecks: [["true"]] };
      await activate(t.b.dir, { maxDays: 30, merge: { ...listed, mayChange: ["docs/**/*.md"] } });
      await pause(false);
      expect(await apply(t)).toMatchObject({ suspended: 1 });
      expect(await resume(t, ruleId)).toMatchObject({ ok: true });
      await apply(t);
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({ outcome: "not-run" });
      const off = { gate: "scope", reason: "not_listed" };
      expect(said()).toEqual({ ...failed, ...before, also: off });
      // One that runs them, and they pass, does. The review is still missing.
      await activate(t.b.dir, { maxDays: 30, merge: listed });
      expect(await apply(t)).toMatchObject({ suspended: 1 });
      expect(await resume(t, ruleId)).toMatchObject({ ok: true });
      await apply(t);
      expect(said()).toEqual({ ...review, checked: true });
      // Checks that passed on an earlier base say nothing of this merge.
      await moveBase("docs/b.md");
      expect(said()).toEqual({ ...review, ...before, ran: true });
      expect(merges(t)).toHaveLength(0);
    },
    SLOW,
  );

  test(
    "a change off the list, whose files the held-out gate can't read, does not read as checked",
    async () => {
      const t = await steward({ change: { "scripts/release.sh": "exit 0\n" } });
      let reads = 0;
      const git = aroundGit(async (args, go) => {
        if (!args.includes("diff-tree")) return go();
        reads += 1;
        return reads === 1 ? go() : { ...(await go()), truncated: true };
      });
      const gates = createMergeAction({ ...t.deps, engine: { ...t.deps.engine, git } }).action
        .gates;
      await t.raise();
      const row = mergeRows(t.b.dir)[0];
      if (row === undefined) throw new Error("no decision");
      ruleOf(await enable(t));
      const ctx = { bindTo: row.subject.revision, harnessDir: t.b.dir, now: Date.now() };
      const said = [
        await gates.scope?.evaluate(row.subject, ctx),
        await gates.held_out?.evaluate(row.subject, ctx),
      ];
      expect(said.map((g) => [g?.outcome, g?.reason])).toEqual([
        ["fail", "not_listed"],
        ["unknown", "no_evidence"],
      ]);
      expect(t.runs).toEqual([]);
      await refusedBy(
        t.b.dir,
        said.map((g, i) => ({
          gate: ["scope", "held_out"][i] as string,
          outcome: g?.outcome as string,
          reason: g?.reason as string,
        })),
      );
      expect(mergeViewOf(t.b.dir, HRN, t.wi, Date.now())?.notMerged).toEqual({
        gate: "scope",
        reason: "not_listed",
      });
    },
    SLOW,
  );

  test(
    "the note of the files that wait goes with every verdict that is about no file",
    async () => {
      const t = await steward({ change: { ...PRODUCT_CHANGE, "scripts/b.sh": "exit 0\n" } });
      ruleOf(await enable(t));
      await t.raise();
      const subject = mergeRows(t.b.dir)[0]?.subject;
      if (subject === undefined) throw new Error("no decision");
      const note = join(
        t.b.dir,
        `.crewhaus/run/control/work/checks/${t.wi}/merge-files-${t.head.slice(0, 10)}.txt`,
      );
      const scope = async (deps: MergeDeps = t.deps, terms?: Record<string, unknown>) => {
        const said = await createMergeAction(deps).action.gates.scope?.evaluate(subject, {
          bindTo: subject.revision,
          harnessDir: t.b.dir,
          now: Date.now(),
          ...(terms !== undefined ? { terms: { days: 14, scope: terms } as never } : {}),
        });
        return [said?.outcome, said?.reason, existsSync(note)];
      };
      const waits = ["fail", "not_listed", true];
      const cut = aroundGit(async (args, go) =>
        args.includes("diff-tree") ? { ...(await go()), truncated: true } : go(),
      );
      const merge = { ...t.merge, mayChange: [...PRODUCT, "scripts/**/*.sh"] };
      expect(await scope()).toEqual(waits);
      expect(await scope({ ...t.deps, engine: { ...t.deps.engine, git: cut } })).toEqual([
        "unknown",
        "no_evidence",
        false,
      ]);
      expect(await scope()).toEqual(waits);
      // Too large by the counts read just now, and a rule for another repository.
      t.b.fake.listFile(REPO, t.pr, "src/other.ts");
      expect(await scope(t.deps, { max_files: 2 })).toEqual(["fail", "over_limit", false]);
      expect(await scope()).toEqual(waits);
      expect(await scope(t.deps, { repositories: ["other"] })).toEqual([
        "fail",
        "over_limit",
        false,
      ]);
      expect(await scope()).toEqual(waits);
      // A new deployment lists the file, and allows fewer files than the change has.
      await activate(t.b.dir, { maxDays: 30, merge: { ...merge, maxFiles: 1 } });
      expect(await scope()).toEqual(["fail", "over_limit", false]);
      await activate(t.b.dir, { maxDays: 30, merge: t.merge });
      expect(await scope()).toEqual(waits);
      // And one that lets no rule merge at all.
      await activate(t.b.dir, null);
      expect(await scope()).toEqual(["fail", "no_evidence", false]);
    },
    SLOW,
  );

  test(
    "the larger of git's and the code host's counts is held to the limits",
    async () => {
      const t = await steward();
      ruleOf(await enable(t));
      await t.raise();
      /** Git's own list with one more listed file on it, as large as the first. */
      const withOneMore = (out: string): string => {
        const at = out.indexOf("\0", out.indexOf("\0") + 1) + 1;
        const more = (part: string) => part + part.replace("src/dates.ts", "src/other.ts");
        return more(out.slice(0, at)) + more(out.slice(at));
      };
      const git = aroundGit(async (args, go) => {
        const run = await go();
        return args.includes("diff-tree") ? { ...run, stdout: withOneMore(run.stdout) } : run;
      });
      const engine = { ...t.deps.engine, git };
      const scopeOf = async (deps: MergeDeps, scope: Record<string, number>) => {
        const subject = mergeRows(t.b.dir)[0]?.subject;
        if (subject === undefined) throw new Error("no decision");
        const ctx = { bindTo: subject.revision, harnessDir: t.b.dir, now: Date.now() };
        const gate = createMergeAction(deps).action.gates.scope;
        const said = await gate?.evaluate(subject, { ...ctx, terms: { days: 14, scope } });
        return said?.reason ?? said?.outcome;
      };
      // One file of two lines, as the code host has it; two of them, as git does here.
      expect(await scopeOf(t.deps, { max_files: 1, max_lines: 2 })).toBe("pass");
      expect(await scopeOf({ ...t.deps, engine }, { max_files: 1 })).toBe("over_limit");
      expect(await scopeOf({ ...t.deps, engine }, { max_lines: 2 })).toBe("over_limit");
      expect(await scopeOf({ ...t.deps, engine }, { max_files: 2, max_lines: 4 })).toBe("pass");
      // A file only the code host lists, of one line more.
      t.b.fake.listFile(REPO, t.pr, "src/other.ts");
      expect(await scopeOf(t.deps, { max_files: 1 })).toBe("over_limit");
      expect(await scopeOf(t.deps, { max_lines: 2 })).toBe("over_limit");
      expect(await scopeOf(t.deps, { max_files: 2, max_lines: 3 })).toBe("pass");
    },
    SLOW,
  );

  test(
    "with two rules on, the first that covers every file passes, and nothing is noted",
    async () => {
      const t = await steward();
      const own = { scope: { protected_paths: ["src/dates.ts"] } };
      ruleOf(await enable(t, own));
      await t.raise();
      const subject = mergeRows(t.b.dir)[0]?.subject;
      if (subject === undefined) throw new Error("no decision");
      const ctx = { bindTo: subject.revision, harnessDir: t.b.dir, now: Date.now() };
      const scope = () => createMergeAction(t.deps).action.gates.scope?.evaluate(subject, ctx);
      const note = `.crewhaus/run/control/work/checks/${t.wi}/merge-files-${t.head.slice(0, 10)}.txt`;
      const waiting = { outcome: "fail", reason: "protected_path" };
      expect(await scope()).toMatchObject(waiting);
      expect(existsSync(join(t.b.dir, note))).toBe(true);
      // An id starts with its time, so the second rule is asked after the first.
      t.r.clock.now += 1;
      ruleOf(await enable(t));
      expect(await scope()).toMatchObject({ outcome: "pass" });
      expect(existsSync(join(t.b.dir, note))).toBe(false);
    },
    SLOW,
  );
});

describe("the page an owner confirms", () => {
  const pageOf = async (t: Steward, terms: DelegationTermsRequest = {}) => {
    const read = await t.r.service.delegations.preview(t.harness, { action: "merge", terms });
    if (!read.ok) throw new Error(`${read.code}: ${read.reason}`);
    return read.page;
  };
  const linesOf = (page: Awaited<ReturnType<typeof pageOf>>, id: string): readonly string[] =>
    page.sections.find((s) => s.id === id)?.lines ?? [];

  test(
    "it lists the files a merge may change, the ones that wait, and what a check's words leave out",
    async () => {
      const t = await steward({
        mayChange: ["src/**/*.ts", "docs/**/*.md", "package.json"],
        protectedPaths: ["src/billing"],
        heldOut: argvs("bun run src/cli.ts check"),
      });
      const page = await pageOf(t);
      expect(linesOf(page, "does").slice(1)).toEqual([
        "It may add, change, rename or remove only these files: src/**/*.ts, docs/**/*.md, package.json.",
      ]);
      expect(linesOf(page, "never-covered").slice(1)).toEqual([
        "These always wait for you: src/billing.",
        "These wait too, because a held-out check names them: src/cli.ts.",
        "A folder or file with one of these names waits too, unless your list names it: check, run, cli.ts.",
      ]);
      const good = linesOf(page, "good-to-know");
      expect(good.slice(0, 2)).toEqual([
        CONSEQUENCE_TEMPLATES["good.listed-code-runs"]?.text as string,
        "Your list names files that can change what your checks do: package.json.",
      ]);
      expect(good).not.toContain(CONSEQUENCE_TEMPLATES["good.none"]?.text as string);
      // Another list is another page: what the owner confirms covers it.
      const { rule } = (await enable(t)) as { rule?: { id: string } };
      expect(rule?.id).toMatch(/^rule_/);
      const before = (await pageOf(t)).consequencesDigest;
      expect(before).toMatch(/^[0-9a-f]{64}$/);
      expect((await pageOf(t)).consequencesDigest).toBe(before as string);
      await activate(t.b.dir, { maxDays: 30, merge: { ...t.merge, mayChange: ["src/**/*.ts"] } });
      expect((await pageOf(t)).consequencesDigest).not.toBe(before as string);
      // Without a file of the running build's bindings, the list is still on the page.
      expect(clearWorkspaceBindings(t.b.dir)).toEqual({ ok: true, removed: true });
      expect(linesOf(await pageOf(t), "does").slice(1)).toEqual([
        "It may add, change, rename or remove only these files: src/**/*.ts.",
      ]);
    },
    SLOW,
  );

  test(
    "it draws whatever a held-out check says: the first 96 names, and the first 96 words",
    async () => {
      const names = Array.from({ length: 100 }, (_, i) => `src/v${1000 + i}.ts`);
      const words = Array.from({ length: 100 }, (_, i) => `w${1000 + i}`);
      const page = await pageOf(await steward({ heldOut: [["cat", ...names, ...words]] }));
      const [, held, plain] = linesOf(page, "never-covered");
      expect(held).toEndWith(`: ${names.slice(0, 96).join(", ")}.`);
      expect(plain).toEndWith(`: ${words.slice(0, 96).join(", ")}.`);
    },
    SLOW,
  );

  test(
    "a rule's own paths, up to 32, each in quotes a shell reads back as the same words",
    async () => {
      const t = await steward();
      const paths = [
        "src/**/*.ts",
        "docs/mi página",
        ...Array.from({ length: 30 }, (_, i) => `p${i}`),
      ];
      const page = await pageOf(t, {
        maxUses: 3,
        scope: {
          protected_paths: paths,
          repositories: ["app"],
          max_files: 5,
          max_lines: 100,
          watch: "12h",
        },
      });
      const line = page.verb;
      expect(line).toContain("--protected_paths 'src/**/*.ts' --protected_paths 'docs/mi página'");
      const read = Bun.spawn(["sh", "-c", `printf '%s\\n' ${line}`], {
        cwd: "/",
        stdout: "pipe",
      });
      const said = await new Response(read.stdout).text();
      expect(await read.exited).toBe(0);
      expect(said.split("\n").filter((word) => paths.includes(word))).toEqual(paths);
    },
    SLOW,
  );

  test(
    "a rule narrows with protected paths a list can hold, and never sets the list itself",
    async () => {
      const t = await steward();
      const refused = async (scope: Record<string, unknown>) => {
        const read = await t.r.service.delegations.preview(t.harness, {
          action: "merge",
          terms: { scope } as never,
        });
        return read.ok ? undefined : read.reason;
      };
      const says =
        "Protected paths are up to 32 files or folders, such as src/billing, added to the ones that always wait.";
      for (const value of [["src/{a,b}"], ["../x"], ["src/billing/"], Array(33).fill("a"), 5]) {
        expect([value, await refused({ protected_paths: value })]).toEqual([value, says]);
      }
      expect(await refused({ protected_paths: ["src/billing"] })).toBeUndefined();
      expect(await refused({ protected_paths: "src/billing" })).toBeUndefined();
      expect(await refused({ may_change: ["docs/**/*.md"] })).toContain(
        'no scope field named "may_change"',
      );
    },
    SLOW,
  );

  test("the page takes exactly the characters a list may hold", () => {
    expect([RULE_PATH_RE.source, RULE_PATH_RE.flags]).toEqual([
      MERGE_LIST_ENTRY_RE.source,
      MERGE_LIST_ENTRY_RE.flags,
    ]);
  });
});
