import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { loadAccessSnapshot } from "@crewhaus/access-control";
import { mintId } from "@crewhaus/control-contract";
import {
  casAppend,
  controlPaths,
  decisionsLedger,
  openActionDecision,
  readApproverProjection,
  readClaim,
  readProposals,
  readStandingRules,
  segmentRel,
  standingRulesLedger,
} from "@crewhaus/control-records";
import { emptyRuleSet, evaluate, loadSettingsRules } from "@crewhaus/permission-engine";
import { foldReadOnly, generateApprovalId } from "@crewhaus/session-store";
import { CREDENTIAL_FORM_WORDS, type CredentialForm } from "@crewhaus/spec-patch";
import { _setOpenHooksForTest } from "@crewhaus/tool-safety/fs";
import { _setLedgerSeamsForTest } from "../../control-records/src/ledger";
import type { DecisionActor } from "./decisions";
import {
  SECURITY_SETTINGS_PATHS,
  createDecisions,
  governedAncestorsOf,
  harnessForSessionRoot,
  settingsWriteClass,
} from "./decisions";
import {
  callValues,
  carriesCredential,
  createStandingRule,
  legacyBroadAllows,
  ruleEndProblem,
  standingPatternFor,
  widenedPatternProblem,
} from "./rules";
import {
  NOW,
  linkLocalMember,
  park,
  parkAt,
  plantProjection,
  removeTempDirs,
  rig,
  setUpOwner,
  settingsOf,
  tempDir,
  treeBytes,
} from "./test-helpers";

afterAll(removeTempDirs);

const DAY = 86_400_000;
const as = (principal: string, extra: Partial<{ service: true; display: string }> = {}) =>
  ({ kind: "principal", principal, ...extra }) as DecisionActor;

function governed() {
  const r = rig();
  const owner = mintId("prn");
  const operator = mintId("prn");
  const maintainer = mintId("prn");
  plantProjection(r.harness, owner, [
    { principal: operator, decide: "operator" },
    { principal: maintainer, decide: "maintainer" },
  ]);
  return { ...r, owner, operator, maintainer };
}

/** Every file under a directory, by its digest: what a read must leave as it was. */
function treeDigest(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(dir, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

describe("decisions.resolve by class", () => {
  test("an operator is refused a request that needs a maintainer; the maintainer decides it", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "a.md" }, { requiredClass: "maintainer" });
    const refused = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.operator),
      via: "home",
    });
    expect(refused.outcome).toBe("forbidden");
    expect(refused.reason).toBe("Needs a maintainer.");
    const decided = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.maintainer, { display: "mallory" }),
      via: "home",
    });
    expect(decided.outcome).toBe("decided");
    expect(decided.record?.decidedByPrincipal).toBe(r.maintainer);
    expect(decided.record?.decidedBy).toBe("mallory");
  });

  test("an operator cannot supersede, and a service principal decides nothing above operator", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "a.md" });
    await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.owner),
      via: "home",
    });
    const sup = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "decided-in-error",
      actor: as(r.operator),
      via: "cli",
    });
    expect(sup.outcome).toBe("forbidden");
    const q = await park(r.harness, "Write", { path: "b.md" }, { requiredClass: "maintainer" });
    const service = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: q.id,
      choice: "grant",
      actor: as(r.maintainer, { service: true }),
      via: "home",
    });
    expect(service.outcome).toBe("forbidden");
  });

  test("a request past its deadline whose decision can't be read is asked again, and is not decided", async () => {
    for (const ifUnanswered of ["deny", "continue-independent", "defer"] as const) {
      const r = governed();
      const due = {
        expiresAt: new Date(NOW - 1).toISOString(),
        ifUnanswered,
        agreementRevision: "sha256:agreement",
        actionClass: "draft",
      } as const;
      const p = await park(r.harness, "Write", { path: "a.md" }, due);
      const root = join(r.harness, ".crewhaus", "sessions");
      const claims = join(root, "approvals.d", "claims");
      const plantClaim = (kind: string, id: string) => {
        mkdirSync(join(claims, kind), { recursive: true });
        writeFileSync(join(claims, kind, `${id}.json`), "{");
      };
      const on = { harnessDir: r.harness, actor: as(r.maintainer), via: "cli" } as const;
      const supersede = (ref: string) =>
        r.service.decisions.supersede({ ...on, ref, reason: "decided-in-error" });
      plantClaim("decision", p.id);
      const waits = await r.service.decisions.resolve({ ...on, ref: p.id, choice: "grant" });
      expect(waits.outcome).toBe("unavailable");
      expect(waits.reason).toContain(`due first and can't be written down now`);
      expect(waits.reason).toContain(`decision/${p.id}`);
      expect(waits.reason).not.toContain(r.harness);
      const answer = await supersede(p.id);
      expect(answer.outcome).toBe("superseded");
      const record = foldReadOnly(root).records.find((each) => each.id === p.id);
      expect(record?.supersededBy).toBe(answer.fresh?.id as string);

      // One whose own supersede can't be read is refused until it can be.
      const q = await park(r.harness, "Write", { path: "b.md" }, due);
      plantClaim("supersede", q.id);
      const refused = await supersede(q.id);
      expect(refused.outcome).toBe("unavailable");
      expect(refused.reason).toContain(`supersede/${q.id}`);
      expect(refused.reason).not.toContain(r.harness);
    }
  });

  test("a local user decides as the member their link names, and an unlinked one is refused", async () => {
    const r = rig();
    const owner = await setUpOwner(r.hangarRoot);
    const member = linkLocalMember(r.hangarRoot, { username: "rae", hostname: "laptop" }, owner);
    plantProjection(r.harness, owner, [{ principal: member, decide: "operator" }], {
      accessRoot: realpathSync(r.hangarRoot),
    });
    const p = await park(r.harness, "Write", { path: "a.md" });
    const linked = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "deny",
      actor: { kind: "local", identity: { username: "rae", hostname: "laptop" }, display: "x" },
      via: "cli",
    });
    expect(linked.record?.decidedByPrincipal).toBe(member);
    const q = await park(r.harness, "Write", { path: "b.md" });
    const unlinked = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: q.id,
      choice: "grant",
      actor: { kind: "local", identity: { username: "zed", hostname: "laptop" } },
      via: "cli",
    });
    expect(unlinked.outcome).toBe("forbidden");
  });

  test("with no projection the harness is single-owner, and no principal is recorded", async () => {
    const r = rig();
    const p = await park(r.harness, "Write", { path: "a.md" });
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: { kind: "anonymous", display: "hangar" },
      via: "home",
    });
    expect(answer.outcome).toBe("decided");
    expect(answer.record?.decidedByPrincipal).toBeUndefined();
  });

  test("while the approvals can't be read nothing is decided, and the answer says why", async () => {
    const r = rig();
    const p = await park(r.harness, "Write", { path: "a.md" });
    const log = join(r.harness, ".crewhaus", "sessions", "approvals.jsonl");
    const asked = readFileSync(log, "utf8");
    rmSync(log);
    mkdirSync(log);
    const before = treeDigest(r.harness);
    const decide = (choice: "grant" | "deny", always: boolean) =>
      r.service.decisions.resolve({
        harnessDir: r.harness,
        ref: p.id,
        choice,
        ...(always ? { always } : {}),
        actor: { kind: "anonymous", display: "hangar" },
        via: "home",
      });
    for (const answer of [
      await decide("grant", false),
      await decide("deny", false),
      await decide("grant", true),
    ]) {
      expect(answer.outcome).toBe("unavailable");
      expect(answer.record).toBeNull();
      expect(answer.reason).toStartWith("the approvals can't be read, so nothing was decided: ");
    }
    expect(treeDigest(r.harness)).toEqual(before);
    rmSync(log, { recursive: true });
    writeFileSync(log, asked);
    // Opened to look at the request, again under the lock, and for its last byte.
    let opens = 0;
    _setOpenHooksForTest({
      beforeOpen: (real) => {
        if (real.endsWith("approvals.jsonl")) opens += 1;
      },
    });
    try {
      expect((await decide("grant", false)).outcome).toBe("decided");
    } finally {
      _setOpenHooksForTest({});
    }
    expect(opens).toBe(3);
  });

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "while the approvals can't be locked, each act says so by its place, and is done once they can",
    async () => {
      const r = rig();
      const [a, b, c] = [
        await park(r.harness, "Write", { path: "a.md" }),
        await park(r.harness, "Write", { path: "b.md" }),
        await park(r.harness, "Write", { path: "c.md" }),
      ];
      const on = {
        harnessDir: r.harness,
        actor: { kind: "local", identity: { username: "sam", hostname: "laptop" } },
        via: "cli",
      } as const;
      const until = new Date(r.clock.now + 3_600_000).toISOString();
      const { decisions } = r.service;
      const folder = join(r.harness, ".crewhaus", "sessions", "approvals.d");
      for (const [act, done] of [
        [() => decisions.resolve({ ...on, ref: a.id, choice: "deny" }), "decided"],
        [() => decisions.supersede({ ...on, ref: b.id, reason: "other" }), "superseded"],
        [() => decisions.defer({ ...on, ref: c.id, until, reason: "scheduled" }), "deferred"],
      ] as const) {
        chmodSync(folder, 0o500);
        const refused = await act().finally(() => chmodSync(folder, 0o700));
        expect([done, refused.outcome]).toEqual([done, "unavailable"]);
        expect(refused.reason).toContain("this can't be written down now, so nothing was changed");
        expect(refused.reason).toContain(".crewhaus/sessions/approvals.d/lock");
        expect(refused.reason).not.toContain(r.harness);
        expect((await act()).outcome).toBe(done);
      }
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "a request that can't be put off for its line says so, and is put off once it can",
    async () => {
      const r = rig();
      const p = await park(r.harness, "Write", { path: "a.md" });
      const log = join(r.harness, ".crewhaus", "sessions", "approvals.jsonl");
      const defer = () =>
        r.service.decisions.defer({
          harnessDir: r.harness,
          ref: p.id,
          until: new Date(r.clock.now + 3_600_000).toISOString(),
          reason: "scheduled",
          actor: { kind: "local", identity: { username: "sam", hostname: "laptop" } },
          via: "cli",
        });
      chmodSync(log, 0o400);
      const refused = await defer().finally(() => chmodSync(log, 0o600));
      expect(refused.outcome).toBe("unavailable");
      expect(refused.reason).toContain("approvals.jsonl");
      expect(refused.reason).not.toContain(r.harness);
      expect((await defer()).outcome).toBe("deferred");
    },
  );
});

describe("standing rules from a grant", () => {
  test("the owner's --always writes the call's own narrow rule for 30 days, row first", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "notes/a*.md" });
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    expect(answer.outcome).toBe("decided");
    expect(answer.record?.always).toBe(true);
    expect(answer.rule?.pattern).toBe("Write(notes/a\\*.md)");
    expect(answer.rule?.createdBy).toBe(r.owner);
    expect(answer.rule?.reason).toBe("approval");
    expect(answer.rule?.derivedFrom).toBe(p.id);
    expect(
      Date.parse(answer.rule?.expiresAt ?? "") - Date.parse(answer.rule?.createdAt ?? ""),
    ).toBe(30 * DAY);
    expect(settingsOf(r.harness)).toEqual({
      permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/a\\*.md)" }] },
    });
  });

  test("days outside 1-365 and a call no rule can name are refused before anything is decided", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "a.md" });
    for (const days of [0, 366, 1.5]) {
      const answer = await r.service.decisions.resolve({
        harnessDir: r.harness,
        ref: p.id,
        choice: "grant",
        actor: as(r.owner),
        via: "cli",
        always: true,
        days,
      });
      expect(answer.outcome).toBe("invalid");
    }
    const listing = await park(r.harness, "BashOutput", { bash_id: "bash_1" });
    const unnamed = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: listing.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    expect(unnamed.outcome).toBe("invalid");
    expect(unnamed.reason).toContain("no-scoping-argument");
    const two = await park(r.harness, "CopyPath", { source: "a.md", destination: "b.md" });
    const several = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: two.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    expect(several.reason).toContain("several-places");
    const paren = await park(r.harness, "Write", { path: "a(b).md" });
    const parenthesis = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: paren.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    expect(parenthesis.reason).toContain("not-representable");
    const keyed = await park(r.harness, "WebFetch", {
      url: `https://api.example.com/v1/items?api_key=${"k".repeat(12)}`,
    });
    const credential = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: keyed.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    expect(credential.outcome).toBe("invalid");
    expect(credential.reason).toContain("carries-credential");
    // Nothing was decided on any of them.
    const folded = foldReadOnly(join(r.harness, ".crewhaus", "sessions"));
    expect(folded.records.filter((x) => x.decision !== undefined)).toEqual([]);
    expect(settingsOf(r.harness)).toBeUndefined();
  });

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a merge whose agreed answer is due is not granted late while that answer can't be written",
    async () => {
      const r = governed();
      const day = 24 * 3_600_000;
      const opened = await openActionDecision(r.harness, {
        kind: "merge",
        subject: { ref: `hrn_00000000000000c1/work/${mintId("wi")}`, revision: "1" },
        requiredClass: "maintainer",
        proposedBy: "sys:scheduler",
        now: r.clock.now,
        policy: { deadlineMs: day, ifUnanswered: "deny", agreementRevision: "sha256:agreement" },
      });
      if (!opened.ok) throw new Error(opened.reason);
      r.clock.now += day + 60_000;
      const grant = () =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          ref: opened.row.id,
          choice: "grant",
          actor: as(r.owner),
          via: "cli",
        });
      // While it can't be locked, neither a person nor a delegation rule decides it.
      const control = join(r.harness, ".crewhaus", "run", "control");
      chmodSync(control, 0o500);
      const late = await grant();
      const byRule = await r.service.decisions
        .resolveDelegated({
          harnessDir: r.harness,
          ref: opened.row.id,
          delegation: { rule: mintId("rule"), revision: 1 },
          appliedBy: "sys:reconcile",
        } as never)
        .finally(() => chmodSync(control, 0o700));
      expect([late.outcome, late.actionDecision?.state]).toEqual(["unavailable", "pending"]);
      expect(late.reason).not.toContain(r.harness);
      expect(byRule).toMatchObject({
        outcome: "unavailable",
        reason: expect.stringContaining("so this was not done"),
      });
      // Without its line the agreement's own no is given all the same.
      const file = join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1));
      chmodSync(file, 0o400);
      const after = await grant();
      chmodSync(file, 0o600);
      expect([after.outcome, after.actionDecision?.state]).toEqual(["already-decided", "denied"]);
      expect((await grant()).actionDecision?.state).toBe("denied");
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a member's --always whose request to the owner can't be filed is granted once, and says so",
    async () => {
      const r = governed();
      const p = await park(r.harness, "Write", { path: "notes/a.md" });
      const answer = async (ref: string, choice: "grant" | "deny", who: string, always: boolean) =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          ref,
          choice,
          actor: as(who),
          via: "cli",
          ...(always ? { always } : {}),
        });
      const control = join(r.harness, ".crewhaus", "run", "control");
      mkdirSync(control, { recursive: true });
      chmodSync(control, 0o500);
      const once = await answer(p.id, "grant", r.maintainer, true);
      chmodSync(control, 0o700);
      expect([once.outcome, once.proposal]).toEqual(["decided", undefined]);
      expect(once.ruleError).toContain("the request to the owner could not be filed");
      expect(once.ruleError).not.toContain(r.harness);
      // One that is filed, and can't be read when it is decided.
      const q = await park(r.harness, "Write", { path: "notes/b.md" });
      const id = (await answer(q.id, "grant", r.maintainer, true)).proposal?.id ?? "";
      const file = join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1));
      chmodSync(file, 0);
      const unread = await answer(id, "grant", r.owner, false).finally(() =>
        chmodSync(file, 0o600),
      );
      expect(unread.outcome).toBe("unavailable");
      expect(unread.reason).toContain("can't be read");
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "a request to the owner that can't be decided says so; one whose line fails is not called undecided",
    async () => {
      const r = governed();
      const p = await park(r.harness, "Write", { path: "notes/a.md" });
      const answer = async (ref: string, choice: "grant" | "deny", who: string, always = false) =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          ref,
          choice,
          actor: as(who),
          via: "cli",
          ...(always ? { always } : {}),
        });
      const id = (await answer(p.id, "grant", r.maintainer, true)).proposal?.id ?? "";
      const file = join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1));
      chmodSync(file, 0o400);
      const refused = await answer(id, "grant", r.owner);
      chmodSync(file, 0o600);
      expect([refused.outcome, refused.proposal?.state]).toEqual(["unavailable", "pending"]);
      _setLedgerSeamsForTest({ afterClaim: () => chmodSync(file, 0o400) });
      const failed = await answer(id, "deny", r.owner).finally(() => {
        _setLedgerSeamsForTest(undefined);
        chmodSync(file, 0o600);
      });
      expect(failed.outcome).toBe("unavailable");
      expect(failed.reason).toContain("this is decided and that stands");
      expect(failed.reason).not.toContain("nothing was changed");
      // What stands is read as decided, by the opposite answer too.
      const late = await answer(id, "grant", r.owner);
      expect([late.outcome, late.proposal?.state]).toEqual(["already-decided", "denied"]);
      expect(settingsOf(r.harness)).toBeUndefined();
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an owner's yes is not used up while the settings can't take its rule, on a request or with --always",
    async () => {
      const r = governed();
      const answer = (ref: string, who: string, always = false) =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          ref,
          choice: "grant",
          actor: as(who),
          via: "cli",
          ...(always ? { always } : {}),
        });
      const p = await park(r.harness, "Write", { path: "notes/a.md" });
      const id = (await answer(p.id, r.maintainer, true)).proposal?.id ?? "";
      const own = await park(r.harness, "Write", { path: "notes/b.md" });
      const state = join(r.harness, ".crewhaus");
      const settings = join(state, "settings.json");
      writeFileSync(settings, "{}", { mode: 0o400 });
      chmodSync(state, 0o500);
      const refused = [await answer(id, r.owner), await answer(own.id, r.owner, true)];
      chmodSync(state, 0o700);
      for (const each of refused) {
        expect(each.outcome).toBe("unavailable");
        expect(each.reason).toContain(".crewhaus/settings.json can't be replaced");
        expect(each.reason).not.toContain(r.harness);
      }
      expect(refused[0]?.proposal?.state).toBe("pending");
      expect(readClaim(decisionsLedger(r.harness), `gen/${id}/2`).ok).toBe(false);
      const root = join(r.harness, ".crewhaus", "sessions");
      expect(foldReadOnly(root).records.find((x) => x.id === own.id)?.decision).toBeUndefined();
      for (const [ref, always, pattern] of [
        [id, false, "Write(notes/a.md)"],
        [own.id, true, "Write(notes/b.md)"],
      ] as const) {
        const made = await answer(ref, r.owner, always);
        expect([made.outcome, made.rule?.pattern]).toEqual(["decided", pattern]);
      }
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "an owner's yes whose rule stopped before its line is finished by granting it again",
    async () => {
      const r = governed();
      const answer = (ref: string, who: string, always = false) =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          ref,
          choice: "grant",
          actor: as(who),
          via: "cli",
          ...(always ? { always } : {}),
        });
      const p = await park(r.harness, "Write", { path: "notes/a.md" });
      const id = (await answer(p.id, r.maintainer, true)).proposal?.id ?? "";
      const rules = join(r.harness, segmentRel(standingRulesLedger(r.harness).records, 1));
      writeFileSync(rules, "", { mode: 0o600 });
      _setLedgerSeamsForTest({
        afterClaim: () => {
          if (readClaim(decisionsLedger(r.harness), `gen/${id}/2`).ok) chmodSync(rules, 0o400);
        },
      });
      const first = await answer(id, r.owner).finally(() => {
        _setLedgerSeamsForTest(undefined);
        chmodSync(rules, 0o600);
      });
      expect([first.outcome, first.rule]).toEqual(["decided", undefined]);
      expect(first.ruleError).toContain(basename(rules));
      expect(first.ruleError).not.toContain(r.harness);
      const again = await answer(id, r.owner);
      expect([again.outcome, again.rule?.id]).toEqual(["decided", first.proposal?.rule]);
      expect(settingsOf(r.harness)).toBeDefined();
      expect((await answer(id, r.owner)).outcome).toBe("already-decided");
      // One that was revoked since is not made again.
      const actor = as(r.owner);
      await r.service.rules.revoke({ harnessDir: r.harness, id: again.rule?.id ?? "", actor });
      expect((await answer(id, r.owner)).outcome).toBe("already-decided");
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an owner's yes whose rule the settings did not take is finished by granting it again",
    async () => {
      const r = governed();
      const answer = (ref: string, who: string, always = false) =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          ref,
          choice: "grant",
          actor: as(who),
          via: "cli",
          ...(always ? { always } : {}),
        });
      const p = await park(r.harness, "Write", { path: "notes/a.md" });
      const id = (await answer(p.id, r.maintainer, true)).proposal?.id ?? "";
      const state = join(r.harness, ".crewhaus");
      /** The settings close once `closes` says so, after they were asked. */
      const closing = async (closes: () => boolean, act: () => ReturnType<typeof answer>) => {
        _setLedgerSeamsForTest({
          afterClaim: () => {
            if (closes()) chmodSync(state, 0o500);
          },
        });
        return act().finally(() => {
          _setLedgerSeamsForTest(undefined);
          chmodSync(state, 0o700);
        });
      };
      const yes = () => readClaim(decisionsLedger(r.harness), `gen/${id}/2`).ok;
      const rules = () => {
        const read = readStandingRules(r.harness);
        return read.state === "present" ? read.rows.map((row) => row.state) : [];
      };
      const first = await closing(yes, () => answer(id, r.owner));
      expect([first.outcome, first.rule]).toEqual(["decided", undefined]);
      expect(first.ruleError).toContain("Grant the request again to finish it");
      expect(first.ruleError).not.toContain(r.harness);
      expect([rules(), settingsOf(r.harness)]).toEqual([["active"], undefined]);
      const again = await answer(id, r.owner);
      expect([again.outcome, again.rule?.id]).toEqual(["decided", first.proposal?.rule]);
      expect(JSON.stringify(settingsOf(r.harness))).toContain("Write(notes/a.md)");
      expect((await answer(id, r.owner)).outcome).toBe("already-decided");
      // With --always the call is decided and can't be asked again: no rule is left that allows nothing.
      const own = await park(r.harness, "Write", { path: "notes/b.md" });
      const count = rules().length;
      const always = await closing(
        () => {
          const read = readStandingRules(r.harness);
          return read.state === "present" && count === read.rows.length;
        },
        () => answer(own.id, r.owner, true),
      );
      expect([always.outcome, always.rule]).toEqual(["decided", undefined]);
      expect(always.ruleError).toBeDefined();
      expect(rules()).toEqual(["active", "revoked"]);
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "what sessions kept outside the harness can't take is named by its place in them",
    async () => {
      const r = rig();
      const outside = rig().harness;
      const rootDir = join(outside, ".crewhaus", "sessions");
      const p = await park(outside, "Write", { path: "a.md" });
      const folder = join(rootDir, "approvals.d");
      const act = () =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          rootDir,
          ref: p.id,
          choice: "deny",
          actor: { kind: "local", identity: { username: "sam", hostname: "laptop" } },
          via: "cli",
        });
      chmodSync(folder, 0o500);
      const refused = await act().finally(() => chmodSync(folder, 0o700));
      expect(refused.outcome).toBe("unavailable");
      expect(refused.reason).toContain("approvals.d/lock");
      expect(refused.reason).not.toContain(outside);
      expect((await act()).outcome).toBe("decided");
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "an owner's yes is not used up while its rule can't be recorded, and makes the rule once it can",
    async () => {
      const r = governed();
      const p = await park(r.harness, "Write", { path: "notes/a.md" });
      const answer = (ref: string, who: string, always = false) =>
        r.service.decisions.resolve({
          harnessDir: r.harness,
          ref,
          choice: "grant",
          actor: as(who),
          via: "cli",
          ...(always ? { always } : {}),
        });
      const id = (await answer(p.id, r.maintainer, true)).proposal?.id ?? "";
      const rel = segmentRel(standingRulesLedger(r.harness).records, 1);
      const rules = join(r.harness, rel);
      mkdirSync(dirname(rules), { recursive: true });
      writeFileSync(rules, "", { mode: 0o400 });
      const refused = await answer(id, r.owner);
      chmodSync(rules, 0o600);
      expect([refused.outcome, refused.proposal?.state]).toEqual(["unavailable", "pending"]);
      expect(refused.reason).toContain(basename(rel));
      expect(refused.reason).not.toContain(r.harness);
      // A yes that is claimed is used, so its rule is made though the yes has no line yet.
      const file = join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1));
      _setLedgerSeamsForTest({
        afterClaim: () => {
          _setLedgerSeamsForTest(undefined);
          chmodSync(file, 0o400);
        },
      });
      const granted = await answer(id, r.owner).finally(() => {
        _setLedgerSeamsForTest(undefined);
        chmodSync(file, 0o600);
      });
      expect([granted.outcome, granted.rule?.pattern]).toEqual(["decided", "Write(notes/a.md)"]);
      expect((await answer(id, r.owner)).outcome).toBe("already-decided");
    },
  );

  test("a member's --always grants once and asks the owner, who grants the request once", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "notes/a.md" });
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
      always: true,
    });
    expect(answer.outcome).toBe("decided");
    expect(answer.record?.always).toBeUndefined();
    expect(answer.rule).toBeUndefined();
    expect(settingsOf(r.harness)).toBeUndefined();
    const proposal = answer.proposal;
    expect(proposal?.requiredClass).toBe("owner");
    expect(proposal?.terms.pattern).toBe("Write(notes/a.md)");
    expect(proposal?.proposedBy).toBe(r.maintainer);
    const id = proposal?.id ?? "";
    const byMember = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
    });
    expect(byMember.outcome).toBe("forbidden");
    expect(byMember.reason).toBe("Needs the owner.");
    const byOwner = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
    });
    expect(byOwner.outcome).toBe("decided");
    expect(byOwner.rule?.reason).toBe("proposal");
    expect(byOwner.rule?.proposal).toBe(id);
    expect(byOwner.proposal?.rule).toBe(byOwner.rule?.id);
    const again = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
    });
    expect(again.outcome).toBe("already-decided");
    const rules = readStandingRules(r.harness);
    expect(rules.state === "present" ? rules.rows.length : 0).toBe(1);
    expect(settingsOf(r.harness)).toEqual({
      permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/a.md)" }] },
    });
  });

  test("a wider glob is the owner's, confirmed by the tool's name, and must cover the call", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "notes/a.md" });
    const base = {
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant" as const,
      via: "cli" as const,
      always: true,
      pattern: "Write(notes/**)",
    };
    expect((await r.service.decisions.resolve({ ...base, actor: as(r.maintainer) })).outcome).toBe(
      "forbidden",
    );
    expect(
      (await r.service.decisions.resolve({ ...base, actor: as(r.owner), confirm: "write" }))
        .outcome,
    ).toBe("invalid");
    expect(
      (
        await r.service.decisions.resolve({
          ...base,
          actor: as(r.owner),
          confirm: "Write",
          pattern: "Write(other/**)",
        })
      ).outcome,
    ).toBe("invalid");
    const done = await r.service.decisions.resolve({
      ...base,
      actor: as(r.owner),
      confirm: "Write",
    });
    expect(done.rule?.pattern).toBe("Write(notes/**)");
  });
});

describe("narrowing per operative kind", () => {
  const cases: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, unknown>]> =
    [
      ["Write", { path: "notes/a.md" }, { path: "notes/b.md" }],
      ["WebFetch", { url: "https://example.com/a" }, { url: "https://example.com/b" }],
      ["Bash", { command: "npm test" }, { command: "npm publish" }],
      ["DnsLookup", { name: "example.com" }, { name: "example.org" }],
      ["WebSearch", { query: "crewhaus" }, { query: "something else" }],
      ["PackageQuery", { name: "left-pad" }, { name: "right-pad" }],
    ];
  for (const [tool, approved, sibling] of cases) {
    test(`${tool}: the rule grants the approved call and not its sibling`, () => {
      const harness = tempDir();
      const narrow = standingPatternFor(tool, approved, harness);
      if ("refused" in narrow) throw new Error(`${tool}: ${narrow.refused}`);
      const rules = {
        ...emptyRuleSet,
        settings: [
          { type: "alwaysAllow" as const, pattern: narrow.pattern, source: "settings" as const },
        ],
      };
      const decide = (input: Record<string, unknown>) => {
        const values = callValues(tool, input, harness);
        return evaluate(
          {
            toolName: tool,
            input,
            ...(values !== undefined && values !== "no-scoping-argument"
              ? { operativeValues: values }
              : {}),
            readOnly: false,
            destructive: true,
          },
          "default",
          rules,
        );
      };
      expect(decide(approved)).toBe("allow");
      expect(decide(sibling)).not.toBe("allow");
    });
  }

  test("a path written absolute inside the harness is named relative to it", () => {
    const harness = tempDir();
    const narrow = standingPatternFor("Write", { path: join(harness, "notes", "a.md") }, harness);
    expect("pattern" in narrow && narrow.pattern).toBe("Write(notes/a.md)");
  });
});

describe("a value that carries a credential is never a rule", () => {
  // Built from parts at run time: no credential-shaped literal sits in the source.
  const token = ["sk", "ant", "api03", "x".repeat(24)].join("-");
  const refusedCases: ReadonlyArray<readonly [string, Record<string, unknown>, CredentialForm]> = [
    ["Bash", { command: `curl -H "x-api-key: ${token}" https://api.example.com` }, "token"],
    ["Bash", { command: 'curl -H "Authorization: Basic abc" https://api.example.com' }, "header"],
    ["Bash", { command: "API_TOKEN=abc123 ./deploy.sh" }, "assignment"],
    ["WebFetch", { url: "https://api.example.com/items?access_token=abc123" }, "url-query"],
  ];
  for (const [tool, input, form] of refusedCases) {
    test(`${tool} ${JSON.stringify(input).slice(0, 40)}… is refused`, () => {
      const narrow = standingPatternFor(tool, input, tempDir());
      expect(narrow).toEqual({ refused: "carries-credential", form });
    });
  }

  // Built at run time from random parts: no credential-shaped literal sits in the source.
  const short = (): string => randomBytes(6).toString("hex");
  const long = (): string => randomBytes(20).toString("hex");
  const whsec = (bytes = 32): string =>
    ["wh", "sec_"].join("") + Buffer.alloc(bytes, 0xfb).toString("base64");
  const botToken = (): string =>
    ["123456789", randomBytes(30).toString("base64url").slice(0, 35)].join(":");
  const formRows: ReadonlyArray<readonly [CredentialForm, string, Record<string, string>]> = [
    ["flag", "Bash", { command: `deploy --token ${short()}` }],
    ["flag", "Bash", { command: `psql --password=${short()}` }],
    ["flag", "Bash", { command: `cli --api-key ${short()}` }],
    ["flag", "Bash", { command: `cli --secret ${short()}` }],
    ["flag", "Bash", { command: `curl --cookie "sid=${short()}" https://x.test` }],
    ["user-password", "Bash", { command: `curl -u admin:${short()} https://x.test` }],
    ["attached-password", "Bash", { command: `mysql -uroot -p${short()} app` }],
    ["header", "Bash", { command: `curl -H "Cookie: sid=${short()}" https://x.test` }],
    ["header", "Bash", { command: `curl -H "X-Auth-User: admin" https://x.test` }],
    ["url-fragment", "WebFetch", { url: `https://x.test/cb#access_token=${short()}` }],
    ["url-token-user", "WebFetch", { url: `https://${long()}@x.test/o/r` }],
    ["signed-url", "WebFetch", { url: `https://bucket.x.test/o?X-Amz-Signature=${short()}` }],
    ["signed-url", "WebFetch", { url: `https://store.x.test/c?sv=1&sig=${short()}` }],
    ["webhook-url", "WebFetch", { url: `https://hooks.slack.com/services/T0/B0/${short()}` }],
    ["webhook-url", "WebFetch", { url: `https://discord.com/api/webhooks/1/${short()}` }],
    ["webhook-url", "WebFetch", { url: `https://api.telegram.org/bot1:${short()}/sendMessage` }],
    ["url-password", "WebFetch", { url: `https://u:${short()}@x.test/a` }],
    [
      "user-password",
      "Bash",
      { command: `curl "https://api.x.test/v1?a=1&b=2" -u admin:${short()}` },
    ],
    ["user-password", "Bash", { command: `curl 'https://x.test/(a)' -u admin:${short()}` }],
    ["attached-password", "Bash", { command: `mysql -e "select 1; select 2" -p${short()} app` }],
    ["user-password", "Bash", { command: `curl -sSu admin:${short()} https://x.test` }],
    ["user-password", "Bash", { command: `timeout 30 curl -su admin:${short()} https://x.test` }],
    ["user-password", "Bash", { command: `sudo -E curl -u admin:${short()} https://x.test` }],
    ["user-password", "Bash", { command: `sudo -u ops curl -u admin:${short()} https://x.test` }],
    ["user-password", "Bash", { command: `time curl -u admin:${short()} https://x.test` }],
    ["user-password", "Bash", { command: `bash -c "curl -u admin:${short()} https://x.test"` }],
    ["user-password", "Bash", { command: `CURL -u admin:${short()} https://x.test` }],
    ["user-password", "Bash", { command: `curl.exe -u admin:${short()} https://x.test` }],
    [
      "attached-password",
      "Bash",
      { command: `docker exec -i db mysql -uroot -p${short()} -e "select 1"` },
    ],
    ["attached-password", "Bash", { command: `kubectl exec db -- mysql -p${short()}` }],
    ["header", "Bash", { command: `wget --header=X-Auth-Token:${short()} https://x.test` }],
    ["webhook-url", "WebFetch", { url: `https://discord.com/api/v10/webhooks/1/${short()}` }],
    ["webhook-url", "WebFetch", { url: `https://hooks.slack.com./services/T0/B0/${short()}` }],
    ["token", "Bash", { command: `hooks verify ${whsec()}` }],
    ["flag", "Bash", { command: `cli '--password' '${short()}'` }],
    ["flag", "Bash", { command: `cli --password '$${short()}'` }],
    ["header", "Bash", { command: `curl -HCookie:sid=${short()} https://x.test` }],
    ["header", "Bash", { command: `curl -HX-Api-Key:"${short()}" https://x.test` }],
    ["flag", "Bash", { command: `cli --auth-type bearer --api-key -${short()}` }],
    ["webhook-url", "WebFetch", { url: `https://api.telegram.org/file/bot1:${short()}/a.jpg` }],
    ["token", "WebFetch", { url: `https://api.telegram.org/file/bot${botToken()}/a.jpg` }],
  ];
  const passRows: ReadonlyArray<readonly [string, Record<string, string>]> = [
    ["Bash", { command: "cli --verbose" }],
    ["Bash", { command: "cli --token-file ./t" }],
    ["Bash", { command: "llm --max-tokens 5" }],
    ["Bash", { command: "docker login --password-stdin" }],
    ["Bash", { command: "pg --no-password db" }],
    ["Bash", { command: "gh --token $GH_TOKEN" }],
    ["Bash", { command: "curl -u admin https://x.test" }],
    ["Bash", { command: "docker run -u 1000:1000 img" }],
    ["Bash", { command: "mysql -p db" }],
    ["Bash", { command: "ssh -p2222 h" }],
    ["Bash", { command: "ssh -p 22 h" }],
    ["Bash", { command: "docker run -p 8080:80 img" }],
    ["Bash", { command: "nc -p 8080" }],
    ["Bash", { command: "curl -H 'X-Request-Id: 1' https://x.test" }],
    ["WebFetch", { url: "https://x.test/#section-2" }],
    ["WebFetch", { url: "https://x.test/?signed=1" }],
    ["WebFetch", { url: "https://hooks.slack.com/" }],
    ["WebFetch", { url: "https://discord.com/channels/1" }],
    ["Bash", { command: "wrangler deploy --env production" }],
    ["Bash", { command: "docker run --env NODE_ENV=production img" }],
    ["Bash", { command: "curl --key client.pem https://x.test" }],
    ["Bash", { command: "docker run -p 8080:80 mysql" }],
    ["Bash", { command: 'gh "--token" "$GH_TOKEN"' }],
    ["Bash", { command: 'curl -HX-Api-Key:"$KEY" https://x.test' }],
    ["Bash", { command: "cli --auth-type bearer --api-key $KEY" }],
    ["Bash", { command: "curl -HAccept:text/plain https://x.test" }],
  ];

  test("each form of credential is refused with the form it takes, never the value", () => {
    const harness = tempDir();
    for (const [form, tool, input] of formRows) {
      expect({ input, narrow: standingPatternFor(tool, input, harness) }).toEqual({
        input,
        narrow: { refused: "carries-credential", form },
      });
    }
  });

  test("a call refused for another reason is refused for the credential it carries", () => {
    // A parenthesis is not representable, and two places are not one: the credential is named first.
    const harness = tempDir();
    expect(
      standingPatternFor("Bash", { command: `deploy --token ${short()} (x)` }, harness),
    ).toEqual({ refused: "carries-credential", form: "flag" });
    expect(
      standingPatternFor("Bash", { command: `curl -u a:${short()} https://x.test/(a)` }, harness),
    ).toEqual({ refused: "carries-credential", form: "user-password" });
  });

  test("an ordinary flag, header or URL still makes its rule", () => {
    const harness = tempDir();
    for (const [tool, input] of passRows) {
      expect({ input, made: "pattern" in standingPatternFor(tool, input, harness) }).toEqual({
        input,
        made: true,
      });
    }
  });

  test("a wider pattern is refused with the form of credential it holds", () => {
    const harness = tempDir();
    for (const [form, tool, input] of formRows) {
      const value = tool === "Bash" ? input["command"] : input["url"];
      expect({
        value,
        problem: widenedPatternProblem(tool, input, `${tool}(${value})`, harness),
      }).toEqual({
        value,
        problem: `a rule must not hold a credential (${CREDENTIAL_FORM_WORDS[form]})`,
      });
    }
  });

  test("a value with no credential still makes its rule", () => {
    for (const [tool, input] of [
      ["Bash", { command: "curl -H 'Accept: text/plain' https://example.com?page=2" }],
      ["WebFetch", { url: "https://example.com/items?monkey=1" }],
      ["Bash", { command: "MAX_TOKENS=5 ./run.sh" }],
    ] as const) {
      expect("pattern" in standingPatternFor(tool, input, tempDir())).toBe(true);
    }
    expect(carriesCredential("Write(notes/a.md)")).toBe(false);
    expect(carriesCredential("https://user:hunter2@example.com/items")).toBe(true);
  });

  test("a wider pattern the owner types is refused when it holds a credential", () => {
    const harness = tempDir();
    expect(
      widenedPatternProblem(
        "WebFetch",
        { url: "https://example.com/a?token=abc" },
        "WebFetch(https://example.com/**?token=abc)",
        harness,
      ),
    ).toBe(`a rule must not hold a credential (${CREDENTIAL_FORM_WORDS["url-query"]})`);
  });
});

describe("revoking and expiry", () => {
  async function owned() {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "notes/a.md" });
    const made = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    if (made.rule === undefined) throw new Error("no rule");
    return { ...r, rule: made.rule };
  }

  test("a revoked rule stops matching in a rule set loaded before, and its entry goes", async () => {
    const r = await owned();
    let now = NOW + 1000;
    const loaded = { ...emptyRuleSet, settings: loadSettingsRules(r.harness, { now: () => now }) };
    const call = {
      toolName: "Write",
      input: { path: "notes/a.md" },
      operativeValues: callValues("Write", { path: "notes/a.md" }, r.harness) as never,
      readOnly: false,
      destructive: true,
    };
    expect(evaluate(call, "default", loaded)).toBe("allow");
    const byMember = await r.service.rules.revoke({
      harnessDir: r.harness,
      id: r.rule.id,
      actor: as(r.maintainer),
    });
    expect(byMember.outcome).toBe("forbidden");
    const revoked = await r.service.rules.revoke({
      harnessDir: r.harness,
      id: r.rule.id,
      actor: as(r.owner),
    });
    expect(revoked.outcome).toBe("revoked");
    now += 1001;
    expect(evaluate(call, "default", loaded)).toBe("ask");
    expect(settingsOf(r.harness)).toEqual({ permissions: { rules: [] } });
  });

  test("a second live rule for the same pattern keeps the entry", async () => {
    const r = await owned();
    const q = await park(r.harness, "Write", { path: "notes/a.md" });
    const second = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: q.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    expect(second.rule?.pattern).toBe(r.rule.pattern);
    const revoked = await r.service.rules.revoke({
      harnessDir: r.harness,
      id: r.rule.id,
      actor: as(r.owner),
    });
    expect(revoked.outcome === "revoked" && revoked.settingsRemoved).toBe(false);
    expect(settingsOf(r.harness)).toEqual({
      permissions: { rules: [{ type: "alwaysAllow", pattern: r.rule.pattern }] },
    });
  });

  test("the next rule write ends a rule past its end and removes its entry", async () => {
    const r = await owned();
    r.clock.now = NOW + 31 * DAY;
    const q = await park(
      r.harness,
      "Write",
      { path: "notes/b.md" },
      {
        createdAt: new Date(NOW + 31 * DAY).toISOString(),
      },
    );
    await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: q.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    const rules = readStandingRules(r.harness);
    if (rules.state !== "present") throw new Error(rules.state);
    expect(rules.rows.find((row) => row.id === r.rule.id)?.state).toBe("expired");
    expect(settingsOf(r.harness)).toEqual({
      permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/b.md)" }] },
    });
  });
});

describe("whole-tool allows no record names", () => {
  test("are listed with their verb, a read writes nothing, and only the owner removes one", async () => {
    const r = governed();
    mkdirSync(join(r.harness, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(r.harness, ".crewhaus", "settings.json"),
      `${JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern: "Bash" }] } })}\n`,
    );
    const before = treeDigest(r.harness);
    const listed = r.service.rules.list(r.harness);
    expect(listed.legacy).toEqual([
      {
        tool: "Bash",
        pattern: "Bash",
        note: "legacy broad allow: make it narrow, or remove it",
        verb: `crewhaus approvals revoke --legacy Bash --dir ${r.harness}`,
      },
    ]);
    expect(legacyBroadAllows(r.harness)).toEqual(listed.legacy);
    expect(treeDigest(r.harness)).toEqual(before);
    const byMember = await r.service.rules.revokeLegacy({
      harnessDir: r.harness,
      pattern: "Bash",
      actor: as(r.maintainer),
    });
    expect(byMember.outcome).toBe("forbidden");
    const byOwner = await r.service.rules.revokeLegacy({
      harnessDir: r.harness,
      pattern: "Bash",
      actor: as(r.owner),
    });
    expect(byOwner.outcome).toBe("removed");
    expect(settingsOf(r.harness)).toEqual({ permissions: { rules: [] } });
  });

  test("an allow a record names is a rule, never a legacy allow", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "a.md" });
    await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    const listed = r.service.rules.list(r.harness);
    expect(listed.legacy).toEqual([]);
    expect(listed.rules.map((rule) => rule.pattern)).toEqual(["Write(a.md)"]);
    expect(listed.rules[0]?.verb).toContain("crewhaus approvals revoke rule_");
  });
});

// The reads run in a child with a deadline: one that waited is killed and fails here.
describe.skipIf(process.platform === "win32")("a harness whose env file is a named pipe", () => {
  test("its session root is found, and a decision on it answers", () => {
    const script = join(tempDir(), "probe.ts");
    const from = (file: string): string => JSON.stringify(join(import.meta.dir, file));
    writeFileSync(
      script,
      `import { join } from "node:path";
import { harnessForSessionRoot } from ${from("decisions.ts")};
import { plantProjection, removeTempDirs, rig, setUpOwner } from ${from("test-helpers.ts")};
const r = rig();
const owner = await setUpOwner(r.hangarRoot);
plantProjection(r.harness, owner);
if (Bun.spawnSync({ cmd: ["mkfifo", join(r.harness, ".env")], env: { ...process.env } }).exitCode !== 0) throw new Error("mkfifo");
const found = harnessForSessionRoot(join(r.harness, ".crewhaus", "sessions"), { registry: () => [r.harness] });
const answer = await r.service.decisions.resolve({
  harnessDir: r.harness,
  ref: "appr_" + "0".repeat(16),
  choice: "grant",
  actor: { kind: "principal", principal: owner },
  via: "home",
});
removeTempDirs();
console.log(JSON.stringify({ found: found.state, outcome: answer.outcome }));
process.exit(0);
`,
    );
    const child = Bun.spawnSync({
      cmd: [process.execPath, script],
      env: { ...process.env },
      timeout: 10_000,
    });
    expect({ exit: child.exitCode, err: child.stderr.toString() }).toEqual({ exit: 0, err: "" });
    expect(JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")).toEqual({
      found: "one",
      outcome: "not-found",
    });
  }, 20_000); // a child process, bounded by its own deadline
});

describe("harnessForSessionRoot", () => {
  function harnessWithEnv(dir: string, sessionDir?: string): string {
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    if (sessionDir !== undefined)
      writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${sessionDir}\n`);
    return dir;
  }

  test("a registered harness whose own environment moves its session root there", () => {
    const h = harnessWithEnv(tempDir(), "custom");
    const elsewhere = tempDir();
    expect(
      harnessForSessionRoot(join(h, "custom"), { registry: () => [h], cwd: elsewhere }),
    ).toEqual({ state: "one", dir: h });
  });

  test("a tenant's session root under the harness's tenants root", () => {
    const h = harnessWithEnv(tempDir());
    const root = join(h, ".crewhaus", "tenants", "t1", "sessions");
    expect(harnessForSessionRoot(root, { cwd: tempDir() })).toEqual({ state: "one", dir: h });
  });

  test("a folder below the tenants root is not that harness's: a tenant's root lies right under it", () => {
    const h = harnessWithEnv(tempDir());
    const tenants = join(h, ".crewhaus", "tenants");
    for (const root of [
      join(tenants, "other-harness", "t1", "sessions"),
      join(tenants, "t1", "elsewhere"),
      join(tenants, "sessions"),
      tenants,
    ]) {
      expect(harnessForSessionRoot(root, { registry: () => [h] })).toEqual({ state: "none" });
    }
  });

  test("a folder `holdsTenants` turns down does not answer for the tenants root in it", () => {
    const h = harnessWithEnv(tempDir());
    const other = harnessWithEnv(tempDir());
    const root = join(h, ".crewhaus", "tenants", "t1", "sessions");
    const asked: string[] = [];
    const holdsTenants = (dir: string): boolean => {
      asked.push(dir);
      return false;
    };
    expect(harnessForSessionRoot(root, { cwd: other, holdsTenants })).toEqual({ state: "none" });
    expect(asked).toEqual([h]);
    // Its own sessions folder is its own whatever is said of the tenants.
    expect(harnessForSessionRoot(join(h, ".crewhaus", "sessions"), { holdsTenants })).toEqual({
      state: "one",
      dir: h,
    });
  });

  test("a root inside a harness nested in another belongs to the nested harness alone", () => {
    const outer = harnessWithEnv(tempDir(), join("inner", "s"));
    const inner = harnessWithEnv(join(outer, "inner"), "s");
    const found = harnessForSessionRoot(join(inner, "s"), { registry: () => [outer, inner] });
    expect(found).toEqual({ state: "one", dir: inner });
  });

  test("a harness that holds the root inside it answers before one whose sessions folder links to it from outside", () => {
    const owner = harnessWithEnv(tempDir());
    const sessions = join(owner, ".crewhaus", "sessions");
    mkdirSync(sessions);
    const linked = harnessWithEnv(tempDir());
    try {
      symlinkSync(sessions, join(linked, ".crewhaus", "sessions"), "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    expect(harnessForSessionRoot(sessions, { registry: () => [linked, owner] })).toEqual({
      state: "one",
      dir: owner,
    });
  });

  test("a sessions folder outside every harness is still claimed by the harness whose folder it is", () => {
    const g = harnessWithEnv(tempDir());
    const outside = join(tempDir(), "sessions");
    mkdirSync(outside);
    try {
      symlinkSync(outside, join(g, ".crewhaus", "sessions"), "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    expect(harnessForSessionRoot(outside, { registry: () => [g] })).toEqual({
      state: "outside",
      dirs: [g],
    });
  });

  test("a harness whose sessions folder lies outside it still owns its tenants' roots", () => {
    const g = harnessWithEnv(tempDir());
    const outside = join(tempDir(), "sessions");
    mkdirSync(outside);
    try {
      symlinkSync(outside, join(g, ".crewhaus", "sessions"), "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const tenant = join(g, ".crewhaus", "tenants", "t1", "sessions");
    expect(harnessForSessionRoot(tenant, { cwd: tempDir() })).toEqual({ state: "one", dir: g });
  });

  test("a root outside every harness matches none, even one an override points at", () => {
    const h = harnessWithEnv(tempDir(), "../escaped");
    const outside = join(tempDir(), "s");
    expect(harnessForSessionRoot(outside, { registry: () => [h], cwd: h })).toEqual({
      state: "none",
    });
  });
});

describe("settingsWriteClass", () => {
  test("the owner's for permissions, hooks, manager.hooks and manager.envFiles; a maintainer's for the rest", () => {
    const base = { manager: { envFiles: ["a"] }, alerts: { x: 1 } };
    expect(settingsWriteClass(base, { ...base, permissions: { rules: [] } })).toBe("owner");
    expect(settingsWriteClass(base, { ...base, hooks: [{ event: "stop", command: "x" }] })).toBe(
      "owner",
    );
    expect(
      settingsWriteClass(base, { ...base, manager: { ...base.manager, hooks: { preSpawn: "x" } } }),
    ).toBe("owner");
    expect(settingsWriteClass(base, { ...base, manager: { envFiles: ["b"] } })).toBe("owner");
    expect(settingsWriteClass(base, { ...base, manager: { envFiles: ["a"], other: 1 } })).toBe(
      "maintainer",
    );
    expect(settingsWriteClass(base, { ...base, alerts: { x: 2 } })).toBe("maintainer");
    // Every listed path is the owner's, and the list is the one other surfaces read.
    expect(SECURITY_SETTINGS_PATHS.map((path) => path.join("."))).toEqual([
      "permissions",
      "hooks",
      "manager.hooks",
      "manager.envFiles",
    ]);
    expect(Object.isFrozen(SECURITY_SETTINGS_PATHS)).toBe(true);
    // Key order is not a change.
    expect(
      settingsWriteClass(
        { permissions: { mode: "default", rules: [] } },
        { permissions: { rules: [], mode: "default" } },
      ),
    ).toBe("maintainer");
  });
});

describe("the request store", () => {
  test("a filed request is a dec_ on the decision machine, with no free text", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "notes/a.md" });
    await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.maintainer, { display: "Mallory Q" }),
      via: "cli",
      always: true,
    });
    const text = readdirSync(join(r.harness, controlPaths(r.harness).decisionsDir))
      .map((name) =>
        readFileSync(join(r.harness, controlPaths(r.harness).decisionsDir, name), "utf8"),
      )
      .join("");
    expect(text).not.toContain("Mallory");
    const read = readProposals(r.harness);
    expect(read.state === "present" && read.rows[0]?.kind).toBe("standing-rule-proposal");
  });
});

describe("superseding an approval and the standing rules made from it", () => {
  const call = (harness: string, path: string) => ({
    toolName: "Write",
    input: { path },
    operativeValues: callValues("Write", { path }, harness) as never,
    readOnly: false,
    destructive: true,
  });
  const allowedNow = (harness: string, path: string): string =>
    evaluate(call(harness, path), "default", {
      ...emptyRuleSet,
      settings: loadSettingsRules(harness, { now: () => NOW + 1000 }),
    });
  const ruleState = (harness: string, id: string): string | undefined => {
    const read = readStandingRules(harness);
    return read.state === "present" ? read.rows.find((row) => row.id === id)?.state : read.state;
  };

  async function ownerRule(r: ReturnType<typeof governed>, path: string) {
    const p = await park(r.harness, "Write", { path });
    const made = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
      always: true,
    });
    if (made.rule === undefined) throw new Error("no rule");
    return { p, rule: made.rule };
  }

  test("the owner's supersede in error ends the rule its --always made, and the call is asked again", async () => {
    const r = governed();
    const { p, rule } = await ownerRule(r, "notes/a.md");
    expect(allowedNow(r.harness, "notes/a.md")).toBe("allow");
    const answer = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "decided-in-error",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.outcome).toBe("superseded");
    expect(answer.derivedRules).toEqual([{ id: rule.id, revoked: true }]);
    expect(answer.ruleError).toBeUndefined();
    expect(ruleState(r.harness, rule.id)).toBe("revoked");
    expect(allowedNow(r.harness, "notes/a.md")).toBe("ask");
  });

  test("a maintainer's policy-changed supersede leaves the rule standing and names its verb", async () => {
    const r = governed();
    const { p, rule } = await ownerRule(r, "notes/a.md");
    const answer = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "policy-changed",
      actor: as(r.maintainer),
      via: "cli",
    });
    expect(answer.outcome).toBe("superseded");
    expect(answer.derivedRules).toEqual([
      {
        id: rule.id,
        revoked: false,
        verb: `crewhaus approvals revoke ${rule.id} --dir ${r.harness}`,
      },
    ]);
    expect(ruleState(r.harness, rule.id)).toBe("active");
    expect(allowedNow(r.harness, "notes/a.md")).toBe("allow");
  });

  test("the owner's policy-changed supersede, and a maintainer's in error, leave the rule standing", async () => {
    const r = governed();
    const first = await ownerRule(r, "notes/a.md");
    const byOwner = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: first.p.id,
      reason: "policy-changed",
      actor: as(r.owner),
      via: "cli",
    });
    expect(byOwner.derivedRules?.map((rule) => rule.revoked)).toEqual([false]);
    const second = await ownerRule(r, "notes/b.md");
    const byMaintainer = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: second.p.id,
      reason: "decided-in-error",
      actor: as(r.maintainer),
      via: "cli",
    });
    expect(byMaintainer.derivedRules?.map((rule) => rule.revoked)).toEqual([false]);
    expect(ruleState(r.harness, first.rule.id)).toBe("active");
    expect(ruleState(r.harness, second.rule.id)).toBe("active");
  });

  test("a rule the owner granted from a member's request ends with the approval it came from", async () => {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "notes/a.md" });
    const asked = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
      always: true,
    });
    const granted = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: asked.proposal?.id ?? "",
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
    });
    const id = granted.rule?.id ?? "";
    expect(granted.rule?.derivedFrom).toBe(p.id);
    const answer = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "decided-in-error",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.derivedRules).toEqual([{ id, revoked: true }]);
    expect(ruleState(r.harness, id)).toBe("revoked");
  });

  test("a rule record that cannot be read is named, and the supersede stands", async () => {
    const r = governed();
    const { p } = await ownerRule(r, "notes/a.md");
    const file = join(r.harness, controlPaths(r.harness).standingRulesFile);
    rmSync(file);
    mkdirSync(file);
    const answer = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "decided-in-error",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.outcome).toBe("superseded");
    expect(answer.derivedRules).toEqual([]);
    expect(answer.ruleError).toContain(`crewhaus approvals rules --dir ${r.harness}`);
  });

  test("a rule lock that cannot be taken is named, and the supersede stands", async () => {
    const r = governed();
    const { p, rule } = await ownerRule(r, "notes/a.md");
    const lock = join(r.harness, standingRulesLedger(r.harness).lock);
    rmSync(lock, { force: true });
    mkdirSync(lock, { recursive: true });
    const answer = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "decided-in-error",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.outcome).toBe("superseded");
    expect(answer.derivedRules).toEqual([]);
    expect(answer.ruleError).toContain("not a lock file");
    expect(answer.ruleError).toContain(`crewhaus approvals rules --dir ${r.harness}`);
    expect(ruleState(r.harness, rule.id)).toBe("active");
  });

  test("a rule record with a line that cannot be read is named, and the rule it holds still ends", async () => {
    const r = governed();
    const { p } = await ownerRule(r, "notes/a.md");
    const file = join(r.harness, controlPaths(r.harness).standingRulesFile);
    // A sealed line that does not parse: a gap the read reports.
    writeFileSync(file, `${readFileSync(file, "utf8")}{ torn\n`);
    const read = readStandingRules(r.harness);
    expect(read.state === "present" && read.anomalies.length > 0).toBe(true);
    const listed = r.service.rules.list(r.harness);
    expect(listed.unreadable.join("\n")).toContain(
      "a settings allow no readable rule names is not loaded",
    );
    const answer = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "decided-in-error",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.outcome).toBe("superseded");
    expect(answer.derivedRules?.map((d) => d.revoked)).toEqual([true]);
    expect(answer.ruleError).toContain(`crewhaus approvals rules --dir ${r.harness}`);
  });
});

describe("a rule's pattern holds no control, bidirectional-text or other invisible character", () => {
  // A zero-width space, a line separator, a tag character, the Hangul fillers, the
  // combining grapheme joiner, a variation selector above U+FE0F and the rest of the tag plane.
  const invisible = [
    "\u200b",
    "\u2028",
    "\u{E0041}",
    "\u3164",
    "\u034F",
    "\u115F",
    "\u{E0100}",
    "\u{E0080}",
  ];

  test("no narrow rule names such a call, and no wider pattern holds one", () => {
    const harness = tempDir();
    expect(standingPatternFor("Write", { path: "a\u001b[2Jb" }, harness)).toEqual({
      refused: "not-representable",
    });
    expect(standingPatternFor("Write", { path: "a\u202eb.md" }, harness)).toEqual({
      refused: "not-representable",
    });
    expect(widenedPatternProblem("Write", { path: "a.md" }, "Write(a\u202e*)", harness)).toContain(
      "control, bidirectional-text or other invisible character",
    );
    for (const char of invisible) {
      expect(standingPatternFor("Write", { path: `a${char}b.md` }, harness)).toEqual({
        refused: "not-representable",
      });
      expect(
        widenedPatternProblem("Write", { path: "a.md" }, `Write(a${char}*)`, harness),
      ).toContain("other invisible character");
    }
    expect(widenedPatternProblem("Write", { path: "a.md" }, "Write(a*)", harness)).toBeUndefined();
  });

  test("createStandingRule refuses one and writes nothing", async () => {
    const harness = tempDir();
    const patterns = [
      "Write(a\u202eb)",
      "Write(a\u0085b)",
      "Write(a\u001bb)",
      ...invisible.map((char) => `Write(a${char}b)`),
    ];
    for (const pattern of patterns) {
      const answer = await createStandingRule({
        harnessDir: harness,
        tool: "Write",
        pattern,
        reason: "approval",
        createdBy: mintId("prn"),
        expiresAt: new Date(NOW + DAY).toISOString(),
        now: NOW,
      });
      expect(answer.ok).toBe(false);
      expect(answer.ok ? undefined : answer.reason).toContain("other invisible character");
    }
    expect(readStandingRules(harness).state).toBe("absent");
    expect(settingsOf(harness)).toBeUndefined();
    expect(existsSync(join(harness, ".crewhaus"))).toBe(false);
  });
});

describe("a request to the owner is granted only on the terms its approval gives", () => {
  async function filed() {
    const r = governed();
    const p = await park(r.harness, "Write", { path: "notes/a.md" });
    const asked = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
      always: true,
    });
    if (asked.proposal === undefined) throw new Error("no request filed");
    return { ...r, p, honest: asked.proposal };
  }
  const pendingOf = (harness: string, id: string): string | undefined => {
    const read = readProposals(harness);
    return read.state === "present" ? read.rows.find((row) => row.id === id)?.state : read.state;
  };

  test("a request keeps the folder its approval is in, and the owner grants it from any head", async () => {
    const heads = [
      () => ({}),
      (harness: string) => ({ rootDir: join(harness, ".crewhaus", "sessions") }),
    ];
    for (const head of heads) {
      const r = governed();
      const inHarness = join(".crewhaus", "tenants", "t1", "sessions");
      const outside = join(tempDir(), "t1", "sessions");
      const places = [
        { root: join(r.harness, inHarness), kept: inHarness },
        { root: outside, kept: outside },
      ];
      for (const { root, kept } of places) {
        const path = kept === outside ? "notes/a.md" : "notes/b.md";
        const p = await parkAt(root, "Write", { path });
        const asked = await r.service.decisions.resolve({
          harnessDir: r.harness,
          rootDir: root,
          ref: p.id,
          choice: "grant",
          actor: as(r.maintainer),
          via: "cli",
          always: true,
        });
        expect(asked.proposal?.sessionRoot).toBe(kept);
        const granted = await r.service.decisions.resolve({
          harnessDir: r.harness,
          ...head(r.harness),
          ref: asked.proposal?.id ?? "",
          choice: "grant",
          actor: as(r.owner),
          via: "cli",
        });
        expect([granted.outcome, granted.rule?.pattern]).toEqual(["decided", `Write(${path})`]);
      }
    }
  });

  test("an approval that no longer stands in the folder a request keeps gives no rule", async () => {
    const r = governed();
    const root = join(tempDir(), "t1", "sessions");
    const p = await parkAt(root, "Write", { path: "notes/a.md" });
    const asked = await r.service.decisions.resolve({
      harnessDir: r.harness,
      rootDir: root,
      ref: p.id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
      always: true,
    });
    const gone = await r.service.decisions.supersede({
      harnessDir: r.harness,
      rootDir: root,
      ref: p.id,
      reason: "decided-in-error",
      actor: as(r.owner),
      via: "cli",
    });
    expect(gone.outcome).toBe("superseded");
    const granted = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: asked.proposal?.id ?? "",
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
    });
    expect(granted.outcome).toBe("invalid");
    expect(granted.reason).toContain("ask for it again");
    expect(readStandingRules(r.harness).state).toBe("absent");
  });

  test("a request about the harness's own sessions folder names no folder", async () => {
    expect((await filed()).honest.sessionRoot).toBeUndefined();
  });

  test("a planted whole-tool pattern, a far end and an approval no store holds are invalid, and write nothing", async () => {
    const r = await filed();
    const planted = [
      { ...r.honest, terms: { ...r.honest.terms, pattern: "Write" } },
      { ...r.honest, terms: { ...r.honest.terms, expiresAt: "9999-12-31T00:00:00.000Z" } },
      { ...r.honest, derivedFrom: generateApprovalId() },
      // The tool changed, the pattern kept.
      { ...r.honest, terms: { ...r.honest.terms, tool: "Edit" } },
    ].map((row) => ({ ...row, id: mintId("dec", { now: NOW }) }));
    for (const row of planted) {
      const filedRow = await casAppend(decisionsLedger(r.harness), row.id, null, row);
      expect(filedRow.ok && filedRow.applied).toBe(true);
    }
    for (const row of planted) {
      const answer = await r.service.decisions.resolve({
        harnessDir: r.harness,
        ref: row.id,
        choice: "grant",
        actor: as(r.owner),
        via: "cli",
      });
      expect({ id: row.id, outcome: answer.outcome }).toEqual({ id: row.id, outcome: "invalid" });
      expect(answer.reason).toContain("ask for it again");
      expect(pendingOf(r.harness, row.id)).toBe("pending");
    }
    expect(readStandingRules(r.harness).state).toBe("absent");
    expect(settingsOf(r.harness)).toBeUndefined();
    // The honest request still grants.
    const honest = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: r.honest.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
    });
    expect(honest.outcome).toBe("decided");
    expect(honest.rule?.pattern).toBe("Write(notes/a.md)");
  });

  test("a request derived from an approval nobody granted, or one denied, is invalid", async () => {
    const r = await filed();
    const waiting = await park(r.harness, "Write", { path: "notes/b.md" });
    const denied = await park(r.harness, "Write", { path: "notes/c.md" });
    const no = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: denied.id,
      choice: "deny",
      actor: as(r.owner),
      via: "cli",
    });
    expect(no.outcome).toBe("decided");
    const planted = [
      { from: waiting.id, pattern: "Write(notes/b.md)" },
      { from: denied.id, pattern: "Write(notes/c.md)" },
    ].map(({ from, pattern }) => ({
      ...r.honest,
      id: mintId("dec", { now: NOW }),
      derivedFrom: from,
      terms: { ...r.honest.terms, pattern },
    }));
    for (const row of planted) {
      await casAppend(decisionsLedger(r.harness), row.id, null, row);
      const answer = await r.service.decisions.resolve({
        harnessDir: r.harness,
        ref: row.id,
        choice: "grant",
        actor: as(r.owner),
        via: "cli",
      });
      expect({ from: row.derivedFrom, outcome: answer.outcome }).toEqual({
        from: row.derivedFrom,
        outcome: "invalid",
      });
      expect(pendingOf(r.harness, row.id)).toBe("pending");
    }
    expect(readStandingRules(r.harness).state).toBe("absent");
    expect(settingsOf(r.harness)).toBeUndefined();
  });

  test("a request whose end holds control characters is not listed, not granted, and no rule keeps it", async () => {
    const r = await filed();
    // A date that parses, with a comment holding control characters.
    const end = "Tue Dec 01 2026 00:00:00 GMT+0000 (\r\u001b[2K  dec_x  Read(README.md))";
    expect(Number.isFinite(Date.parse(end))).toBe(true);
    const row = {
      ...r.honest,
      id: mintId("dec", { now: NOW }),
      terms: { ...r.honest.terms, expiresAt: end },
    };
    await casAppend(decisionsLedger(r.harness), row.id, null, row);
    const listed = r.service.rules.list(r.harness);
    expect(JSON.stringify(listed).includes(r.honest.id)).toBe(true);
    expect(JSON.stringify(listed).includes("\u001b")).toBe(false);
    expect(JSON.stringify(listed).includes(row.id)).toBe(false);
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: row.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.outcome).not.toBe("decided");
    expect(readStandingRules(r.harness).state).toBe("absent");
    expect(ruleEndProblem(end, NOW)).toBe("the rule's end is not a time");
    const made = await createStandingRule({
      harnessDir: r.harness,
      tool: "Write",
      pattern: "Write(notes/a.md)",
      reason: "approval",
      createdBy: r.owner,
      expiresAt: end,
      now: NOW,
    });
    expect(made.ok).toBe(false);
    expect(readStandingRules(r.harness).state).toBe("absent");
  });

  test("a request whose approval was superseded is invalid", async () => {
    const r = await filed();
    const sup = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: r.p.id,
      reason: "policy-changed",
      actor: as(r.owner),
      via: "cli",
    });
    expect(sup.outcome).toBe("superseded");
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: r.honest.id,
      choice: "grant",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.outcome).toBe("invalid");
    expect(pendingOf(r.harness, r.honest.id)).toBe("pending");
    expect(readStandingRules(r.harness).state).toBe("absent");
  });

  test("a request whose approval is superseded after the request is decided makes no rule", async () => {
    const r = await filed();
    const answer = await r.service.decisions.resolve(
      {
        harnessDir: r.harness,
        ref: r.honest.id,
        choice: "grant",
        actor: as(r.owner),
        via: "cli",
      },
      {
        // The request is decided; its approval is superseded just before the rule is written.
        ruleCommand: async (run) => {
          const sup = await r.service.decisions.supersede({
            harnessDir: r.harness,
            ref: r.p.id,
            reason: "decided-in-error",
            actor: as(r.owner),
            via: "cli",
          });
          expect(sup.outcome).toBe("superseded");
          return run(undefined);
        },
      },
    );
    expect(answer.outcome).toBe("decided");
    expect(answer.rule).toBeUndefined();
    expect(answer.ruleError).toContain("ask for it again");
    expect(pendingOf(r.harness, r.honest.id)).toBe("granted");
    const rules = readStandingRules(r.harness);
    expect(rules.state === "present" ? rules.rows : []).toEqual([]);
    expect(JSON.stringify(settingsOf(r.harness) ?? {})).not.toContain("Write(notes/a.md)");
  });

  test("a deny needs none of it", async () => {
    const r = await filed();
    const row = { ...r.honest, id: mintId("dec", { now: NOW }), derivedFrom: generateApprovalId() };
    await casAppend(decisionsLedger(r.harness), row.id, null, row);
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: row.id,
      choice: "deny",
      actor: as(r.owner),
      via: "cli",
    });
    expect(answer.outcome).toBe("decided");
    expect(pendingOf(r.harness, row.id)).toBe("denied");
  });

  test("no rule lasts more than 365 days from when it is made", async () => {
    const harness = tempDir();
    const write = (expiresAt: string) =>
      createStandingRule({
        harnessDir: harness,
        tool: "Write",
        pattern: "Write(a.md)",
        reason: "approval",
        createdBy: mintId("prn"),
        expiresAt,
        now: NOW,
      });
    const past = await write(new Date(NOW + 365 * DAY + 1).toISOString());
    expect(past.ok).toBe(false);
    expect(readStandingRules(harness).state).toBe("absent");
    expect((await write(new Date(NOW).toISOString())).ok).toBe(false);
    expect((await write("not a time")).ok).toBe(false);
    expect(ruleEndProblem(new Date(NOW + 365 * DAY).toISOString(), NOW)).toBeUndefined();
    const longest = await write(new Date(NOW + 365 * DAY).toISOString());
    expect(longest.ok).toBe(true);
  });
});

describe("who makes and ends standing rules on a harness with no approver list", () => {
  const user = (username: string) =>
    ({ kind: "local", identity: { username, hostname: "laptop" } }) as const;
  const anonymous = { kind: "anonymous", display: "hangar" } as const;

  test("the Home's owner, as its records are at each call; a service never", async () => {
    const r = rig();
    const may = (actor: DecisionActor) => r.service.decisions.mayManageRules(r.harness, actor);
    // No records: the local user is the owner, and so is a Home nobody signs in to.
    expect([may(user("rae")), may(anonymous)]).toEqual([true, true]);
    expect(may(as(mintId("prn")))).toBe(false);

    const owner = await setUpOwner(r.hangarRoot, { username: "ana", hostname: "laptop" });
    const member = linkLocalMember(r.hangarRoot, { username: "rae", hostname: "laptop" }, owner);
    expect([may(user("ana")), may(as(owner))]).toEqual([true, true]);
    for (const other of [user("rae"), user("zed"), anonymous, as(member)]) {
      expect([other, may(other)]).toEqual([other, false]);
    }
    expect(may(as(owner, { service: true }))).toBe(false);

    writeFileSync(join(r.hangarRoot, "access", "grants.jsonl"), "{not json\n");
    expect([may(user("ana")), may(user("rae")), may(anonymous)]).toEqual([false, false, false]);
  });

  test("records that name no owner leave it to a caller they do not name", () => {
    const r = rig();
    const access = join(r.hangarRoot, "access");
    mkdirSync(access, { recursive: true, mode: 0o700 });
    writeFileSync(join(access, "subjects.json"), '{"v":1,"principals":{},"links":{}}\n');
    linkLocalMember(r.hangarRoot, { username: "rae", hostname: "laptop" }, mintId("prn"));
    const read = loadAccessSnapshot(r.hangarRoot);
    expect([read.state, read.state === "present" && read.snapshot.owner]).toEqual([
      "present",
      undefined,
    ]);
    const may = (actor: DecisionActor) => r.service.decisions.mayManageRules(r.harness, actor);
    expect([may(user("zed")), may(anonymous), may(user("rae"))]).toEqual([true, true, false]);
  });

  test("a member's always allows the call once and asks the owner, who makes the rule and ends it", async () => {
    const r = rig();
    const owner = await setUpOwner(r.hangarRoot, { username: "ana", hostname: "laptop" });
    linkLocalMember(r.hangarRoot, { username: "rae", hostname: "laptop" }, owner);
    const p = await park(r.harness, "Write", { path: "notes/a.md" });
    const on = { harnessDir: r.harness, via: "cli" } as const;
    const asked = await r.service.decisions.resolve({
      ...on,
      ref: p.id,
      choice: "grant",
      always: true,
      actor: user("rae"),
    });
    expect([asked.outcome, asked.rule]).toEqual(["decided", undefined]);
    const ref = asked.proposal?.id as string;
    const before = settingsOf(r.harness);
    const answer = (username: string) =>
      r.service.decisions.resolve({ ...on, ref, choice: "grant", actor: user(username) });
    expect((await answer("rae")).outcome).toBe("forbidden");
    expect(settingsOf(r.harness)).toEqual(before);
    expect((await answer("ana")).rule?.pattern).toBe("Write(notes/a.md)");
    // Taken back as made in error by who may not end rules, the rule stays and is named.
    const back = await r.service.decisions.supersede({
      ...on,
      ref: p.id,
      reason: "decided-in-error",
      actor: user("rae"),
    });
    expect(back.derivedRules?.map((rule) => rule.ended ?? false)).toEqual([false]);
  });
});

describe("a local user decides only through the Home that wrote the harness's approver list", () => {
  const RAE = { username: "rae", hostname: "laptop" } as const;
  const local = { kind: "local", identity: RAE } as const;

  async function homeWithMember() {
    const r = rig();
    const owner = await setUpOwner(r.hangarRoot);
    const member = linkLocalMember(r.hangarRoot, RAE, owner);
    return { ...r, owner, member };
  }

  test("principalOf names the member under the root that wrote it, and nobody under another", async () => {
    const r = await homeWithMember();
    const members = [{ principal: r.member, decide: "operator" }];
    const ours = tempDir();
    plantProjection(ours, r.owner, members, { accessRoot: realpathSync(r.hangarRoot) });
    const theirs = tempDir();
    plantProjection(theirs, r.owner, members, { accessRoot: tempDir("another-home-") });
    expect(r.service.decisions.principalOf(local, ours)).toEqual({ principal: r.member });
    expect(r.service.decisions.principalOf(local, theirs)).toEqual({});
    expect(r.service.decisions.mayManageRules(theirs, local)).toBe(false);
    // With no harness named, the access records answer as they are.
    expect(r.service.decisions.principalOf(local)).toEqual({ principal: r.member });
  });

  test("a decision under another root is refused as having no principal, and nothing is decided", async () => {
    const r = await homeWithMember();
    plantProjection(r.harness, r.owner, [{ principal: r.member, decide: "operator" }], {
      accessRoot: tempDir("another-home-"),
    });
    const p = await park(r.harness, "Write", { path: "a.md" });
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: local,
      via: "cli",
    });
    expect(answer.outcome).toBe("forbidden");
    expect(answer.reason).toContain("Sign in to Home, or ask its owner.");
    const folded = foldReadOnly(join(r.harness, ".crewhaus", "sessions"));
    expect(folded.records[0]?.decision).toBeUndefined();
  });

  test("a list that names no Home root asks for crewhaus access sync, for every decision", async () => {
    const r = await homeWithMember();
    plantProjection(r.harness, r.owner, [{ principal: r.member, decide: "maintainer" }], {
      accessRoot: null,
    });
    const p = await park(r.harness, "Write", { path: "a.md" });
    const decide = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: local,
      via: "cli",
    });
    expect(decide.outcome).toBe("forbidden");
    expect(decide.reason).toContain("crewhaus access sync");
    const supersede = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "other",
      actor: local,
      via: "cli",
    });
    expect(supersede.outcome).toBe("forbidden");
    expect(supersede.reason).toContain("crewhaus access sync");
    const defer = await r.service.decisions.defer({
      harnessDir: r.harness,
      ref: p.id,
      until: new Date(NOW + DAY).toISOString(),
      reason: "awaiting-information",
      actor: local,
      via: "cli",
    });
    expect(defer.outcome).toBe("forbidden");
    expect(r.service.decisions.principalOf(local, r.harness)).toEqual({});
    // A principal Home signed in is asked the same.
    const byOwner = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: as(r.owner),
      via: "home",
    });
    expect(byOwner.outcome).toBe("forbidden");
    expect(byOwner.reason).toContain("crewhaus access sync");
    expect(
      foldReadOnly(join(r.harness, ".crewhaus", "sessions")).records[0]?.decision,
    ).toBeUndefined();
  });

  test("a principal under a Home root that did not write the list is forbidden, and nothing is decided", async () => {
    const r = await homeWithMember();
    plantProjection(r.harness, r.owner, [{ principal: r.member, decide: "operator" }], {
      accessRoot: tempDir("another-home-"),
    });
    const p = await park(r.harness, "Write", { path: "a.md" });
    for (const actor of [as(r.owner), as(r.member)]) {
      const answer = await r.service.decisions.resolve({
        harnessDir: r.harness,
        ref: p.id,
        choice: "grant",
        actor,
        via: "home",
      });
      expect(answer.outcome).toBe("forbidden");
      expect(answer.reason).toContain("Sign in to Home, or ask its owner.");
    }
    const supersede = await r.service.decisions.supersede({
      harnessDir: r.harness,
      ref: p.id,
      reason: "other",
      actor: as(r.owner),
      via: "home",
    });
    expect(supersede.outcome).toBe("forbidden");
    expect(r.service.decisions.mayManageRules(r.harness, as(r.owner))).toBe(false);
    expect(r.service.decisions.principalOf(as(r.owner), r.harness)).toEqual({});
    const folded = foldReadOnly(join(r.harness, ".crewhaus", "sessions"));
    expect(folded.records[0]?.decision).toBeUndefined();
  });

  test("the Home root read is the one checked, even when its path is a link that moves", async () => {
    // Root B links the stranger to A's owner; the harness's list names A. The decision
    // service is given a link that leads to B, and moves to A each time the list is read.
    const a = await homeWithMember();
    const bRoot = tempDir("home-b-");
    const ZED = { username: "zed", hostname: "laptop" } as const;
    const bOwner = await setUpOwner(bRoot, { username: "bea", hostname: "laptop" });
    // B's own records hold A's owner id as an active member, linked from ZED.
    linkLocalMember(bRoot, ZED, bOwner, a.owner);
    plantProjection(a.harness, a.owner, [], { accessRoot: realpathSync(a.hangarRoot) });
    const p = await park(a.harness, "Write", { path: "a.md" });
    const linkDir = tempDir("home-link-");
    const link = join(linkDir, "root");
    try {
      symlinkSync(bRoot, link, "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    // Windows removes a directory link with rmdir; elsewhere it is an unlink.
    const relink = (target: string): void => {
      if (process.platform === "win32") rmdirSync(link);
      else unlinkSync(link);
      symlinkSync(target, link, "dir");
    };
    try {
      relink(bRoot);
    } catch (err) {
      // A runner that cannot move a directory link cannot run this case.
      if (process.platform === "win32") return;
      throw err;
    }
    let flips = 0;
    const decisions = createDecisions({
      hangarRoot: link,
      identity: ZED,
      now: () => NOW,
      approvers: (dir) => {
        relink(flips++ % 2 === 0 ? a.hangarRoot : bRoot);
        return readApproverProjection(dir);
      },
    });
    const answer = await decisions.resolve({
      harnessDir: a.harness,
      ref: p.id,
      choice: "grant",
      actor: { kind: "local", identity: ZED },
      via: "cli",
    });
    expect(answer.outcome).toBe("forbidden");
    expect(
      foldReadOnly(join(a.harness, ".crewhaus", "sessions")).records[0]?.decision,
    ).toBeUndefined();
  });
});

describe("a session root reached through a link", () => {
  test("is matched to the harness it lies in, which governs it", () => {
    const h = tempDir();
    mkdirSync(join(h, ".crewhaus", "sessions"), { recursive: true });
    plantProjection(h, mintId("prn"));
    const link = join(tempDir(), "sessions");
    try {
      symlinkSync(join(h, ".crewhaus", "sessions"), link, "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    expect(harnessForSessionRoot(link, { cwd: tempDir() })).toEqual({ state: "one", dir: h });
    expect(governedAncestorsOf(link).map((above) => above.dir)).toEqual([h]);
    expect(governedAncestorsOf(join(tempDir(), "s"))).toEqual([]);
  });
});

describe("a harness whose sessions folder lies outside it", () => {
  /**
   * A governed harness A whose `.crewhaus/sessions` is a link to harness B's, where a
   * pending request is parked; `undefined` where links cannot be made.
   */
  async function linkedOut() {
    const r = governed();
    const b = tempDir("control-service-harness-b-");
    const p = await park(b, "Write", { path: "a.md" });
    const sessions = join(b, ".crewhaus", "sessions");
    rmSync(join(r.harness, ".crewhaus", "sessions"), { recursive: true, force: true });
    mkdirSync(join(r.harness, ".crewhaus"), { recursive: true });
    try {
      symlinkSync(sessions, join(r.harness, ".crewhaus", "sessions"), "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return undefined;
      throw err;
    }
    const snapshot = () => ({
      bytes: [...treeBytes(sessions)],
      paths: (readdirSync(sessions, { recursive: true }) as string[]).sort(),
    });
    return { ...r, b, p, sessions, snapshot, before: snapshot() };
  }

  test("a decision there is not found, and the folder is unchanged", async () => {
    const f = await linkedOut();
    if (f === undefined) return;
    const answer = await f.service.decisions.resolve({
      harnessDir: f.harness,
      ref: f.p.id,
      choice: "grant",
      actor: as(f.owner),
      via: "home",
    });
    expect(answer.outcome).toBe("not-found");
    expect(answer.record).toBeNull();
    expect(answer.reason).toBe("this harness's sessions folder is outside the harness");
    expect(f.snapshot()).toEqual(f.before);
  });

  test("a supersede there is not found, and the folder is unchanged", async () => {
    const f = await linkedOut();
    if (f === undefined) return;
    const answer = await f.service.decisions.supersede({
      harnessDir: f.harness,
      ref: f.p.id,
      reason: "policy-changed",
      actor: as(f.owner),
      via: "home",
    });
    expect(answer.outcome).toBe("not-found");
    expect(f.snapshot()).toEqual(f.before);
  });

  test("a deferral there is not found, and the folder is unchanged", async () => {
    const f = await linkedOut();
    if (f === undefined) return;
    const answer = await f.service.decisions.defer({
      harnessDir: f.harness,
      ref: f.p.id,
      until: new Date(NOW + DAY).toISOString(),
      reason: "awaiting-information",
      actor: as(f.owner),
      via: "home",
    });
    expect(answer.outcome).toBe("not-found");
    expect(f.snapshot()).toEqual(f.before);
  });
});
