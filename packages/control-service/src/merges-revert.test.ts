/**
 * A rollback is followed until its revert's own checks settle: merged when they pass, and
 * handed to a person when they cannot.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  _setIoTapForTest,
  _setRollBytesForTest,
  append,
  appendDelegationLog,
  delegationLogLedger,
  readDelegationLog,
  readDelegations,
  segmentRel,
} from "@crewhaus/control-records";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import {
  HARNESS,
  OTHER_SPEC_HASH,
  REPO,
  TOKEN_VARIABLE,
} from "../../tool-work/src/workspace/test-helpers";
import {
  events,
  HRN,
  OWNER_LOCAL,
  SLOW,
  type Steward,
  apply,
  boot,
  cleanUp,
  enable,
  gateOf,
  greenRevert,
  later,
  merges,
  receiptsOf,
  resume,
  revertHead,
  rollBack,
  ruleOf,
  steward,
  withMerge,
} from "./__test__/merges";
import { commandsLedgerOf } from "./ledgers";
import { CHECKS_SETTLE_MS, mergeViewOf } from "./merges";
import { plantReceipt, rig } from "./test-helpers";

afterEach(cleanUp);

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
