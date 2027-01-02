/**
 * A merge whose checks fail on the base is rolled back; and each rule, each revision and each
 * pull request is checked on its own terms before it is merged.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { readDelegationLog, readDelegations } from "@crewhaus/control-records";
import { readAttempts, readWorkspaces } from "@crewhaus/tool-work/work-items";
import { appendAttempt } from "../../tool-work/src/workspace/records";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import { REPO, aroundGit, fetchIntoClone } from "../../tool-work/src/workspace/test-helpers";
import {
  events,
  BUILTIN,
  HRN,
  OWNER_LOCAL,
  PRODUCT,
  SLOW,
  type Steward,
  activate,
  apply,
  cleanUp,
  enable,
  gateOf,
  gitIn,
  greenRevert,
  later,
  mergeRows,
  merges,
  personMerge,
  receiptsOf,
  resume,
  revertHead,
  rollBack,
  ruleOf,
  steward,
  watchedWithReceiptNaming,
} from "./__test__/merges";
import { mergeViewOf } from "./merges";

afterEach(cleanUp);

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
