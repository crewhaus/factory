/**
 * What a rule is held to: the list its owner confirmed, the page they confirmed it on, and a
 * commit that tells the code host to skip its checks.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type DelegationTermsRequest, mintId } from "@crewhaus/control-contract";
import { CONSEQUENCE_TEMPLATES, RULE_PATH_RE } from "@crewhaus/control-contract/delegation";
import {
  appendDelegationLog,
  clearWorkspaceBindings,
  writeOperatorRecord,
} from "@crewhaus/control-records";
import { MERGE_LIST_ENTRY_RE } from "@crewhaus/ir";
import { skipsChecks } from "@crewhaus/tool-codehost/pulls";
import { testFacts } from "../../attention/src/__test__/fleet";
import { mergeWhyText } from "../../attention/src/adapters/decisions";
import { assembleInbox, foldHarness } from "../../attention/src/fold";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import {
  REPO,
  aroundGit,
  commitFiles,
  hostMessage,
} from "../../tool-work/src/workspace/test-helpers";
import {
  events,
  BUILTIN,
  HRN,
  PRODUCT,
  PRODUCT_CHANGE,
  SLOW,
  type Steward,
  activate,
  apply,
  argvs,
  cleanUp,
  command,
  enable,
  gateOf,
  gatesFor,
  grant,
  mergeRows,
  merges,
  personMerge,
  plantDecision,
  receiptsOf,
  resume,
  revisionAt,
  ruleOf,
  steward,
} from "./__test__/merges";
import { type MergeDeps, createMergeAction, mergeItemOf, mergeViewOf } from "./merges";

afterEach(cleanUp);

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
