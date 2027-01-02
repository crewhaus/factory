/**
 * A person's own merge and revert: their grant, what the code host says to it, who may still
 * decide, and a grant that cannot be spent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  casAppend,
  decisionsLedger,
  readClaim,
  segmentRel,
  writeOperatorRecord,
} from "@crewhaus/control-records";
import type { ApproverRead } from "@crewhaus/control-records";
import { readOutcomes } from "@crewhaus/tool-work/work-items";
import { _setLedgerSeamsForTest } from "../../control-records/src/ledger";
import { appendOutcome } from "../../tool-work/src/workspace/records";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import { REPO, fetchIntoClone } from "../../tool-work/src/workspace/test-helpers";
import {
  HRN,
  OWNER_LOCAL,
  SLOW,
  type Steward,
  cleanUp,
  command,
  gitIn,
  grant,
  greenRevert,
  mergeRows,
  merges,
  personMerge,
  receiptsOf,
  revertHead,
  steward,
} from "./__test__/merges";
import { commandsLedgerOf } from "./ledgers";
import { CHECKS_SETTLE_MS, mergeViewOf, raiseMergeDecisions } from "./merges";
import { plantReceipt } from "./test-helpers";

afterEach(cleanUp);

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
