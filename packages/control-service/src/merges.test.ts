/**
 * The delegated merge path: a rule (or a person) merges a pull request at its checked head
 * under every gate, the decisions that ask for it, and a merge that was cut short.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  _setIoTapForTest,
  appendDelegationLog,
  clearWorkspaceBindings,
  readActionDecisions,
  readDelegationLog,
} from "@crewhaus/control-records";
import { foldReadOnly } from "@crewhaus/session-store";
import { readAttempts, readWorkspaces } from "@crewhaus/tool-work/work-items";
import { NOT_ACTIVE_BINDINGS, NO_BINDINGS } from "../../tool-work/src/workspace/bindings";
import { appendAttempt } from "../../tool-work/src/workspace/records";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import {
  HARNESS,
  OTHER_SPEC_HASH,
  REPO,
  hostMessage,
} from "../../tool-work/src/workspace/test-helpers";
import {
  events,
  HRN,
  OWNER_LOCAL,
  SLOW,
  type Steward,
  UNSTAMPED,
  apply,
  boot,
  cleanUp,
  command,
  enable,
  gateOf,
  grant,
  greenRevert,
  later,
  mergeRows,
  merges,
  plantDecision,
  receiptsOf,
  revisionAt,
  rollBack,
  ruleOf,
  steward,
  watchedWithReceiptNaming,
} from "./__test__/merges";
import { commandsLedgerOf } from "./ledgers";
import { createMergeAction, mergeRevisionOf, mergeViewOf } from "./merges";
import { park, plantHomeUrl, plantReceipt } from "./test-helpers";
import { workspaceCommands } from "./workspaces";

afterEach(cleanUp);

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

/** What a command answers while the bindings are not the active build's. */
const NOT_ACTIVE = { code: "unavailable", message: NOT_ACTIVE_BINDINGS };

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
