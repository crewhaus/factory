/**
 * A change's check and adoption: the promotion check fails a case the base measured
 * and the candidate did not; a spec check isolates the candidate; the holdout is read
 * once per side and counted; adoption re-checks at the moment it consumes the grant;
 * and a rollback restores the saved bytes, or refuses with the diff when the file moved.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type ChangeAdoptionRow,
  type LedgerRecord,
  casAppend,
  decisionsLedger,
  readClaim,
  segmentRel,
} from "@crewhaus/control-records";
import { createFileBackedRegistry, readHeldOutUses } from "@crewhaus/dataset-registry";
import { specRevision } from "@crewhaus/ir/policy";
import { _setLedgerSeamsForTest } from "../../control-records/src/ledger";
import {
  adoptChange,
  createChange,
  datasetRevision,
  declineChange,
  rollbackChange,
  rollbackClassOf,
} from "./adopt";
import { type CheckRunners, checkChange, planCheck, promotionCheck } from "./check";
import { readAdoptionDecision, spendDecision } from "./decision";
import { changesLedger, readChange } from "./store";
import {
  GRADERS,
  NOW,
  SPEC,
  allPass,
  fakeRunners,
  harness,
  removeTempDirs,
  run,
  sameInstrument,
} from "./test-helpers";

afterAll(removeTempDirs);

const ACTOR = mintId("prn");
const CANDIDATE = SPEC.replace("Help the customer.", "Help the customer, briefly.");
const now = () => NOW;

async function propose(dir: string, candidate = CANDIDATE) {
  const created = await createChange({
    harnessDir: dir,
    kind: "spec",
    source: "manual",
    spec: "crewhaus.yaml",
    graders: "eval/graders.yaml",
    dataset: "registry:cases",
    baseText: SPEC,
    candidateText: candidate,
    actor: ACTOR,
    now,
  });
  if (!created.ok) throw new Error(created.reason);
  return created.row;
}

async function grant(dir: string, decision: string): Promise<ChangeAdoptionRow> {
  const row = readAdoptionDecision(dir, decision) as ChangeAdoptionRow;
  const granted: ChangeAdoptionRow = {
    ...row,
    state: "granted",
    decision: "grant",
    decidedAt: new Date(NOW).toISOString(),
    decidedByPrincipal: ACTOR,
  };
  const cas = await casAppend(
    decisionsLedger(dir),
    row.id,
    "pending",
    granted as unknown as LedgerRecord,
  );
  expect(cas.ok && cas.applied).toBe(true);
  return granted;
}

describe("promotionCheck", () => {
  test("a candidate that leaves the hardest case not measured fails with its id", () => {
    const base = run("run_b", { easy: "pass", mid: "pass", hard: "pass" });
    const candidate = run("run_c", { easy: "pass", mid: "pass", hard: "not_measured" });
    const check = promotionCheck(base, candidate);
    expect(check.comparison).toBe("fail");
    expect(check.lost).toEqual(["hard"]);
    expect(check.reason).toContain("hard");
  });

  test("a candidate whose cases leave out one the base measured fails with that id", () => {
    const base = run("run_b", { easy: "pass", mid: "pass", hard: "pass" });
    const candidate = run("run_c", { easy: "pass", mid: "pass" });
    const check = promotionCheck(base, candidate);
    expect(check.comparison).toBe("fail");
    expect(check.absent).toEqual(["hard"]);
    expect(check.reason).toContain("absent from the candidate: hard");
  });

  test("a candidate that measured everything and lost nothing passes", () => {
    const base = run("run_b", { a: "pass", b: "fail" });
    const candidate = run("run_c", { a: "pass", b: "pass" });
    const check = promotionCheck(base, candidate);
    expect(check.comparison).toBe("pass");
    expect(check.recoveries).toEqual(["b"]);
  });

  test("a graders hash recorded on one side only makes the runs not comparable", () => {
    const base = run("run_b", { a: "pass" }, { gradersHash: "g1" });
    const candidate = run("run_c", { a: "pass" }, { gradersHash: undefined });
    for (const [from, to] of [
      [base, candidate],
      [candidate, base],
    ] as const) {
      const check = promotionCheck(from, to);
      expect(check).toMatchObject({ comparison: "not_comparable", rule: "instrument" });
      expect(check.reason).toContain("gradersHash, recorded on one side only");
    }
  });

  test("a graders hash recorded on one side only is not refused when the change is to the graders", () => {
    const base = run("run_b", { a: "pass" }, { gradersHash: "g1" });
    const candidate = run("run_c", { a: "pass" }, { gradersHash: undefined });
    const check = promotionCheck(base, candidate, { instrumentChange: "expected" });
    expect(check.rule).not.toBe("instrument");
    expect(check.comparison).toBe("pass");
  });

  test("runs measured with different graders are not comparable", () => {
    const base = run("run_b", { a: "pass" }, { gradersHash: "g1" });
    const candidate = run("run_c", { a: "pass" }, { gradersHash: "g2" });
    expect(promotionCheck(base, candidate)).toMatchObject({
      comparison: "not_comparable",
      rule: "instrument",
    });
  });
});

describe("checking a spec change", () => {
  test("tool results replay from the lineage's recording when it recorded them", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const recorded = run(
      "run_rec",
      { c0: "pass" },
      {
        toolRecording: { mode: "record", dir: "/recordings/r1" },
      },
    );
    const { runners, calls } = fakeRunners((_l, a) => allPass(a), {
      recordedRun: () => ({ summary: recorded, dir: "/runs/rec" }),
      externalWriteTools: () => true,
    });
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    expect(checked.ok).toBe(true);
    expect(calls.evals.map((e) => e.replayToolsDir)).toEqual(["/recordings/r1", "/recordings/r1"]);
    expect(readChange(dir, row.id)?.isolation).toBe("recorded-tools");
  });

  const recordedTools = () => ({
    summary: run("run_rec", { c0: "pass" }, { toolRecording: { mode: "record", dir: "/rec/r1" } }),
    dir: "/runs/rec",
  });

  test("a candidate that adds an MCP server or tool needs a live check, said before anything runs", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const { runners, calls } = fakeRunners((_l, a) => allPass(a), {
      recordedRun: recordedTools,
      externalWriteTools: () => true,
      addedToolSurface: () => ["fs"],
    });
    const plan = await planCheck({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!("kind" in plan)) throw new Error(JSON.stringify(plan));
    expect(plan.isolation).toBe("needs-live");
    expect(plan.isolationReason).toContain(
      "adds, or configures differently, an MCP server or tool (fs)",
    );
    const refused = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (refused.ok) throw new Error("checked");
    expect(refused.code).toBe("needs-live");
    expect(refused.reason).toBe(plan.isolationReason as string);
    expect(calls.evals).toHaveLength(0);
    expect(readChange(dir, row.id)?.state).toBe("proposed");
  });

  test("a runner that cannot say what the candidate adds needs a live check, and a live one runs without the recording", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const made = fakeRunners((_l, a) => allPass(a), {
      recordedRun: recordedTools,
      externalWriteTools: () => true,
    });
    const { addedToolSurface: _dropped, ...rest } = made.runners;
    const runners: CheckRunners = rest;
    const plan = await planCheck({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    expect("kind" in plan && plan.isolation).toBe("needs-live");
    const refused = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    expect(!refused.ok && refused.code).toBe("needs-live");
    expect(made.calls.evals).toHaveLength(0);
    const live = await checkChange({
      harnessDir: dir,
      chg: row.id,
      runners,
      actor: ACTOR,
      live: { confirmedBy: ACTOR },
      now,
    });
    if (!live.ok) throw new Error(live.reason);
    expect(readChange(dir, row.id)?.isolation).toBe("live");
    expect(made.calls.evals.length).toBeGreaterThan(0);
    for (const e of made.calls.evals) expect(e.replayToolsDir).toBeUndefined();
  });

  test("a candidate that adds no MCP server or tool replays the recording", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const { runners } = fakeRunners((_l, a) => allPass(a), {
      recordedRun: recordedTools,
      externalWriteTools: () => true,
      addedToolSurface: () => [],
    });
    const plan = await planCheck({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    expect("kind" in plan && plan.isolation).toBe("recorded-tools");
    expect("kind" in plan && plan.isolationReason).toBeUndefined();
  });

  test("a harness with an outside-writing tool and no recording needs a live check", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const { runners, calls } = fakeRunners((_l, a) => allPass(a), {
      externalWriteTools: () => true,
    });
    const refused = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("needs-live");
    expect(calls.evals).toHaveLength(0);
    expect(readChange(dir, row.id)?.state).toBe("proposed");
  });

  test("a live check records who confirmed it", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const { runners } = fakeRunners((_l, a) => allPass(a), { externalWriteTools: () => true });
    const checked = await checkChange({
      harnessDir: dir,
      chg: row.id,
      runners,
      actor: ACTOR,
      live: { confirmedBy: ACTOR },
      now,
    });
    if (!checked.ok) throw new Error(checked.reason);
    const after = readChange(dir, row.id);
    expect(after?.isolation).toBe("live");
    expect(after?.liveBy).toBe(ACTOR);
    const evidence = JSON.parse(readFileSync(join(dir, checked.evidenceRef), "utf8"));
    expect(evidence.isolation).toBe(`live, confirmed by ${ACTOR}`);
  });

  test("a runner that throws leaves the change failed, and it can be checked again", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const broken: CheckRunners = {
      ...fakeRunners(allPassAll).runners,
      evalSpec: async () => {
        throw new Error("provider down");
      },
    };
    const failed = await checkChange({
      harnessDir: dir,
      chg: row.id,
      runners: broken,
      actor: ACTOR,
      now,
    });
    expect(failed.ok).toBe(false);
    expect(readChange(dir, row.id)?.state).toBe("failed");
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const again = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    expect(again.ok).toBe(true);
  });
});

function allPassAll(_label: string, args: Parameters<typeof allPass>[0]) {
  return allPass(args);
}

describe("the holdout", () => {
  test("each check reads it once per side, and a later change with the same base reuses the base run", async () => {
    const dir = await harness({ holdout: true });
    const datasets = join(dir, ".crewhaus", "datasets");
    const first = await propose(dir);
    const cache = new Map<string, ReturnType<typeof run>>();
    const { runners, calls } = fakeRunners((_l, a) => allPass(a), {
      loadRun: async (path) => cache.get(path),
    });
    const wrapped: CheckRunners = {
      ...runners,
      evalSpec: async (args) => {
        const summary = await runners.evalSpec(args);
        cache.set(args.outDir, summary);
        return summary;
      },
    };
    const checked = await checkChange({
      harnessDir: dir,
      chg: first.id,
      runners: wrapped,
      actor: ACTOR,
      now,
    });
    if (!checked.ok) throw new Error(checked.reason);
    expect(checked.verdict.holdout).toBe("pass");
    let uses = readHeldOutUses(datasets, "cases", "v1").uses;
    expect(uses.map((u) => [u.split, u.purpose, u.change])).toEqual([
      ["holdout", "promotion", first.id],
      ["holdout", "promotion", first.id],
    ]);
    expect(calls.evals.filter((e) => e.label.startsWith("holdout"))).toHaveLength(2);

    const second = await propose(
      dir,
      SPEC.replace("Help the customer.", "Help the customer fast."),
    );
    const before = calls.evals.length;
    const again = await checkChange({
      harnessDir: dir,
      chg: second.id,
      runners: wrapped,
      actor: ACTOR,
      now,
    });
    if (!again.ok) throw new Error(again.reason);
    uses = readHeldOutUses(datasets, "cases", "v1").uses;
    expect(uses).toHaveLength(3);
    expect(uses[2]?.change).toBe(second.id);
    expect(calls.evals.slice(before).map((e) => e.label)).toEqual([
      "base",
      "candidate",
      "holdout-candidate",
    ]);
  });

  test("a cached base holdout run is reused only when measured exactly as the new base", async () => {
    for (const side of ["cached", "fresh"] as const) {
      const dir = await harness({ holdout: true });
      const first = await propose(dir);
      const cache = new Map<string, ReturnType<typeof run>>();
      const { runners, calls } = fakeRunners((_l, a) => allPass(a), {
        loadRun: async (path) => cache.get(path),
      });
      let dropFromBase = false;
      const wrapped: CheckRunners = {
        ...runners,
        evalSpec: async (args) => {
          let summary = await runners.evalSpec(args);
          if (dropFromBase && args.label === "base") {
            const { gradersHash: _dropped, ...config } = summary.config;
            summary = { ...summary, config };
          }
          cache.set(args.outDir, summary);
          return summary;
        },
      };
      const checked = await checkChange({
        harnessDir: dir,
        chg: first.id,
        runners: wrapped,
        actor: ACTOR,
        now,
      });
      if (!checked.ok) throw new Error(checked.reason);
      if (side === "cached") {
        // The cached base holdout run records no graders hash; the new base does.
        const key = [...cache.keys()].find((k) => k.endsWith("holdout-base"));
        if (key === undefined) throw new Error("no cached holdout base");
        const cachedRun = cache.get(key) as ReturnType<typeof run>;
        const { gradersHash: _dropped, ...config } = cachedRun.config;
        cache.set(key, { ...cachedRun, config });
      } else {
        // The new base records no graders hash; the cached base holdout run does.
        dropFromBase = true;
      }
      const second = await propose(
        dir,
        SPEC.replace("Help the customer.", "Help the customer fast."),
      );
      const before = calls.evals.length;
      const again = await checkChange({
        harnessDir: dir,
        chg: second.id,
        runners: wrapped,
        actor: ACTOR,
        now,
      });
      if (!again.ok) throw new Error(again.reason);
      expect(calls.evals.slice(before).map((e) => e.label)).toEqual([
        "base",
        "candidate",
        "holdout-base",
        "holdout-candidate",
      ]);
      const ref = readChange(dir, second.id)?.evidenceRef as string;
      const evidence = JSON.parse(readFileSync(join(dir, ref), "utf8")) as {
        holdout: { base: { reused: boolean } };
      };
      expect(evidence.holdout.base.reused).toBe(false);
    }
  });

  test("a dataset with no holdout is adopted only with withoutHoldout", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    expect(checked.verdict.holdout).toBe("absent");
    await grant(dir, checked.decision as string);
    const base = { harnessDir: dir, chg: row.id, expect: row.base.revision, actor: ACTOR, now };
    const refused = await adoptChange({
      ...base,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("without-holdout");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    const adopted = await adoptChange({
      ...base,
      withoutHoldout: true,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
    });
    if (!adopted.ok) throw new Error(adopted.reason);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
    expect(adopted.lines.join(" ")).toContain("Adopted, not active yet");
    expect(readAdoptionDecision(dir, checked.decision as string)?.state).toBe("consumed");
  });
});

describe("adopting re-checks everything when it consumes the grant", () => {
  async function checkedAndGranted(requiredClassAnswer = true) {
    const dir = await harness();
    const row = await propose(dir);
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    await grant(dir, checked.decision as string);
    return { dir, row, decision: checked.decision as string, requiredClassAnswer };
  }

  test("a spec edited after the check supersedes the decision and the change, and stays as edited", async () => {
    const { dir, row, decision } = await checkedAndGranted();
    const edited = `${SPEC}# a person's edit\n`;
    writeFileSync(join(dir, "crewhaus.yaml"), edited);
    const out = await adoptChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      withoutHoldout: true,
      actor: ACTOR,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
      now,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("out-of-date");
      expect(out.reason).toContain("Out of date: re-check");
    }
    const dec = readAdoptionDecision(dir, decision);
    expect(dec?.state).toBe("superseded");
    expect(dec?.supersededReason).toBe("revision-changed");
    expect(readChange(dir, row.id)?.state).toBe("superseded");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(edited);
  });

  test("graders changed since the check refuse the adoption", async () => {
    const { dir, row } = await checkedAndGranted();
    writeFileSync(
      join(dir, "eval", "graders.yaml"),
      `${GRADERS}  - name: contains\n    type: expected_contains\n`,
    );
    const out = await adoptChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      withoutHoldout: true,
      actor: ACTOR,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
      now,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("instrument-changed");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
  });

  test("a grant decided by someone below the class the change needs is refused at adoption", async () => {
    const { dir, row } = await checkedAndGranted();
    const out = await adoptChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      withoutHoldout: true,
      actor: ACTOR,
      mayDecide: (needed) => needed === "owner" && false,
      instrumentNow: sameInstrument,
      now,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("not-authorized");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
  });
});

describe("rolling back", () => {
  async function adopted() {
    const dir = await harness();
    const row = await propose(dir);
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    await grant(dir, checked.decision as string);
    const out = await adoptChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      withoutHoldout: true,
      actor: ACTOR,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
      now,
    });
    if (!out.ok) throw new Error(out.reason);
    return { dir, row: out.row };
  }

  test("restores the saved bytes when the spec is as adoption left it", async () => {
    const { dir, row } = await adopted();
    const out = await rollbackChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.adoption?.revision as string,
      actor: ACTOR,
      mayDecide: () => true,
      now,
    });
    if (!out.ok) throw new Error(out.reason);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    expect(readChange(dir, row.id)?.state).toBe("rolled-back");
  });

  test("refuses with the diff when the spec moved since adoption", async () => {
    const { dir, row } = await adopted();
    const moved = CANDIDATE.replace("briefly", "briefly and warmly");
    writeFileSync(join(dir, "crewhaus.yaml"), moved);
    const out = await rollbackChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.adoption?.revision as string,
      actor: ACTOR,
      mayDecide: () => true,
      now,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("moved");
      expect(out.diff?.map((d) => d.path)).toEqual(["agent.instructions"]);
    }
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(moved);
  });
});

test("a decision id is minted per check, and the decision binds the change", async () => {
  const dir = await harness();
  const row = await propose(dir);
  const { runners } = fakeRunners((_l, a) => allPass(a));
  const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
  if (!checked.ok) throw new Error(checked.reason);
  const decision = readAdoptionDecision(dir, checked.decision as string);
  expect(decision?.subject.chg).toBe(row.id);
  expect(decision?.requiredClass).toBe("maintainer");
  expect(readChange(dir, row.id)?.state).toBe("awaiting-decision");
  expect(mintId("dec")).not.toBe(checked.decision);
});

describe("a change's content is bound to its record", () => {
  async function granted(dir: string, candidate = CANDIDATE) {
    const row = await propose(dir, candidate);
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    await grant(dir, checked.decision as string);
    return { row, decision: checked.decision as string, evidenceRef: checked.evidenceRef };
  }
  const adoptAs = (
    dir: string,
    row: { id: string; base: { revision: string } },
    maintainerOnly = false,
  ) =>
    adoptChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      withoutHoldout: true,
      actor: ACTOR,
      mayDecide: (needed) => (maintainerOnly ? needed === "maintainer" : true),
      instrumentNow: sameInstrument,
      now,
    });
  const content = (dir: string, chg: string, name: string) =>
    join(dir, ".crewhaus", "proposals", chg, name);

  test("a proposed file rewritten after the grant is refused, and the grant stays unspent", async () => {
    const dir = await harness();
    const { row, decision } = await granted(dir);
    const swapped = `${SPEC}permissions:\n  rules:\n    - type: alwaysAllow\n      pattern: Bash(**)\n`;
    writeFileSync(content(dir, row.id, "proposed.yaml"), swapped);
    const out = await adoptAs(dir, row, true);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("binding-changed");
      expect(out.reason).toContain("proposed.yaml");
    }
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    expect(readAdoptionDecision(dir, decision)?.state).toBe("granted");
    expect(readChange(dir, row.id)?.state).toBe("awaiting-decision");
  });

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "an adoption is made only while the change's own record can take it, and one whose spend is claimed goes through",
    async () => {
      const dir = await harness();
      const { row, decision } = await granted(dir);
      const changes = join(dir, segmentRel(changesLedger(dir).records, 1));
      chmodSync(changes, 0o400);
      const refused = await adoptAs(dir, row);
      chmodSync(changes, 0o600);
      expect(refused).toMatchObject({ ok: false, code: "unavailable" });
      const { reason } = refused as { reason: string };
      expect(reason).toContain(`nothing was adopted and ${decision} is not used up by this`);
      expect(reason).toContain(basename(changes));
      expect(reason).not.toContain(dir);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
      expect(readAdoptionDecision(dir, decision)?.state).toBe("granted");
      // Both the spend and the change are claimed, and neither has its line.
      const file = join(dir, segmentRel(decisionsLedger(dir).records, 1));
      _setLedgerSeamsForTest({
        afterClaim: () => {
          chmodSync(file, 0o400);
          _setLedgerSeamsForTest({ afterClaim: () => chmodSync(changes, 0o400) });
        },
      });
      const adopted = await adoptAs(dir, row).finally(() => _setLedgerSeamsForTest(undefined));
      expect(adopted.ok).toBe(true);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
      expect(readAdoptionDecision(dir, decision)?.state).toBe("consumed");
      expect(readChange(dir, row.id)?.state).toBe("adopted");
      // It is undone only while that can be recorded.
      const undo = () =>
        rollbackChange({
          harnessDir: dir,
          chg: row.id,
          expect: readChange(dir, row.id)?.adoption?.revision as string,
          actor: ACTOR,
          mayDecide: () => true,
          now,
        });
      expect(await undo()).toMatchObject({ ok: false, code: "write-failed" });
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
      for (const each of [file, changes]) chmodSync(each, 0o600);
      expect((await undo()).ok).toBe(true);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an adoption that wrote the spec and could not record the change is finished by adopting it again",
    async () => {
      const dir = await harness();
      const { row, decision } = await granted(dir);
      const claims = join(dir, changesLedger(dir).claims, "gen", row.id);
      _setLedgerSeamsForTest({ afterClaim: () => chmodSync(claims, 0o500) });
      const first = await adoptAs(dir, row).finally(() => {
        _setLedgerSeamsForTest(undefined);
        chmodSync(claims, 0o700);
      });
      expect(first).toMatchObject({ ok: false, code: "write-failed" });
      expect((first as { reason: string }).reason).toContain("the spec is written, but not that");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
      expect(readAdoptionDecision(dir, decision)?.state).toBe("consumed");
      expect(readChange(dir, row.id)?.state).toBe("awaiting-decision");
      // What is in place has to be what the change proposed.
      writeFileSync(join(dir, "crewhaus.yaml"), SPEC);
      expect(await adoptAs(dir, row)).toMatchObject({ ok: false, code: "not-granted" });
      writeFileSync(join(dir, "crewhaus.yaml"), CANDIDATE);
      const again = await adoptAs(dir, row);
      expect(again).toMatchObject({
        ok: true,
        row: { state: "adopted", adoption: { revision: specRevision(CANDIDATE) } },
      });
      expect(await adoptAs(dir, row)).toMatchObject({ ok: false, code: "stale" });
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "a grant that can't be spent is kept and nothing is adopted, and the same adoption then goes through",
    async () => {
      const dir = await harness();
      const { row, decision } = await granted(dir);
      const ledger = decisionsLedger(dir);
      const file = join(dir, segmentRel(ledger.records, 1));
      chmodSync(file, 0o400);
      const refused = await adoptAs(dir, row);
      chmodSync(file, 0o600);
      expect(refused).toMatchObject({ ok: false, code: "unavailable" });
      const { reason } = refused as { reason: string };
      expect(reason).toContain(`nothing was adopted and ${decision} is not used up by this`);
      expect(reason).toContain(basename(file));
      expect(reason).not.toContain(dir);
      expect(readClaim(ledger, `gen/${decision}/3`).ok).toBe(false);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
      expect(readAdoptionDecision(dir, decision)?.state).toBe("granted");
      expect((await adoptAs(dir, row)).ok).toBe(true);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
      expect(readAdoptionDecision(dir, decision)?.state).toBe("consumed");
    },
  );

  test("a patch.json retargeted after the grant is refused, and nothing is written", async () => {
    const dir = await harness();
    const { row, decision } = await granted(dir);
    writeFileSync(join(dir, "other.yaml"), SPEC);
    const path = content(dir, row.id, "patch.json");
    const patch = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...patch, spec: "other.yaml" }));
    const out = await adoptAs(dir, row);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("binding-changed");
    expect(readFileSync(join(dir, "other.yaml"), "utf8")).toBe(SPEC);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    expect(readAdoptionDecision(dir, decision)?.state).toBe("granted");
  });

  test("a patch.json that names a file outside the harness is refused", async () => {
    const dir = await harness();
    const { row } = await granted(dir);
    const path = content(dir, row.id, "patch.json");
    const patch = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...patch, spec: "../elsewhere.yaml" }));
    const out = await adoptAs(dir, row);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("binding-changed");
  });

  test("evidence edited after the grant is refused", async () => {
    const dir = await harness();
    const { row, evidenceRef, decision } = await granted(dir);
    const path = join(dir, evidenceRef);
    const evidence = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify({
        ...evidence,
        instrument: { source: "summary", routed: false, gradersHash: "other" },
      }),
    );
    const out = await adoptAs(dir, row);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("binding-changed");
      expect(out.reason).toContain("evidence");
    }
    expect(readAdoptionDecision(dir, decision)?.state).toBe("granted");
  });

  test("content edited before the check is refused before anything runs", async () => {
    const dir = await harness();
    const row = await propose(dir);
    writeFileSync(content(dir, row.id, "proposed.yaml"), `${CANDIDATE}# edited\n`);
    const { runners, calls } = fakeRunners((_l, a) => allPass(a));
    const out = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("binding-changed");
    expect(calls.evals).toHaveLength(0);
    expect(readChange(dir, row.id)?.state).toBe("proposed");
  });

  test("a rollback restores only the base the change recorded", async () => {
    const dir = await harness();
    const { row } = await granted(dir);
    const adopted = await adoptAs(dir, row);
    if (!adopted.ok) throw new Error(adopted.reason);
    writeFileSync(content(dir, row.id, "base.yaml"), `${SPEC}# not the base\n`);
    const out = await rollbackChange({
      harnessDir: dir,
      chg: row.id,
      expect: adopted.row.adoption?.revision as string,
      actor: ACTOR,
      mayDecide: () => true,
      now,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("binding-changed");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
  });
});

describe("the instrument is held to the one the check measured with", () => {
  async function granted(config: Record<string, string> = {}) {
    const dir = await harness();
    const row = await propose(dir);
    const fake = fakeRunners((_l, a) => allPass(a)).runners;
    const runners: CheckRunners = {
      ...fake,
      evalSpec: async (args) => {
        const summary = await fake.evalSpec(args);
        return { ...summary, config: { ...summary.config, ...config } };
      },
    };
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    await grant(dir, checked.decision as string);
    const adopt = (instrumentNow: Parameters<typeof adoptChange>[0]["instrumentNow"]) =>
      adoptChange({
        harnessDir: dir,
        chg: row.id,
        expect: row.base.revision,
        withoutHoldout: true,
        actor: ACTOR,
        mayDecide: () => true,
        instrumentNow,
        now,
      });
    return { dir, row, decision: checked.decision as string, adopt };
  }

  test("a judge calibration applied since the check refuses the adoption", async () => {
    const { dir, adopt, decision } = await granted();
    const out = await adopt((inputs) => ({ ...sameInstrument(inputs), calibrationDigest: "c2" }));
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("instrument-changed");
      expect(out.reason).toContain("calibrationDigest");
    }
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    expect(readAdoptionDecision(dir, decision)?.state).toBe("granted");
  });

  test("a plugin grader changed since the check refuses the adoption", async () => {
    const { adopt } = await granted({ pluginsDigest: "p1", cliVersion: "0.9.0" });
    const out = await adopt((inputs) => ({
      ...sameInstrument(inputs),
      pluginsDigest: "p2",
      cliVersion: "0.9.0",
    }));
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("instrument-changed");
      expect(out.reason).toContain("pluginsDigest");
    }
  });

  test("an instrument field recorded on one side only refuses the adoption", async () => {
    const { dir, adopt, decision } = await granted({ pluginsDigest: "p", cliVersion: "0.9.0" });
    const out = await adopt(sameInstrument);
    if (out.ok) throw new Error("adopted");
    expect(out.code).toBe("instrument-changed");
    expect(out.reason).toContain("pluginsDigest, recorded on one side only");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    expect(readAdoptionDecision(dir, decision)?.state).toBe("granted");
  });

  test("an unreadable graders file is a refusal, never a match", async () => {
    const { dir, adopt } = await granted();
    rmSync(join(dir, "eval", "graders.yaml"));
    let asked = 0;
    const out = await adopt((inputs) => {
      asked += 1;
      return sameInstrument(inputs);
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("instrument-changed");
    expect(asked).toBe(0);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
  });

  test("an instrument that cannot be determined is a refusal", async () => {
    const { adopt } = await granted();
    for (const answer of [() => undefined, () => Promise.reject(new Error("no registry"))]) {
      const out = await adopt(answer);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("instrument-changed");
    }
  });

  test("the same instrument adopts", async () => {
    const { dir, adopt } = await granted();
    const out = await adopt(sameInstrument);
    if (!out.ok) throw new Error(out.reason);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
  });
});

test("a write that fails after the grant is used closes the change", async () => {
  const dir = await harness();
  // A spec the writer refuses to save: it does not validate.
  const invalid = SPEC.replace("target: cli", "target: not-a-target");
  const row = await propose(dir, invalid);
  const { runners } = fakeRunners((_l, a) => allPass(a));
  const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
  if (!checked.ok) throw new Error(checked.reason);
  await grant(dir, checked.decision as string);
  const out = await adoptChange({
    harnessDir: dir,
    chg: row.id,
    expect: row.base.revision,
    withoutHoldout: true,
    actor: ACTOR,
    mayDecide: () => true,
    instrumentNow: sameInstrument,
    now,
  });
  expect(out.ok).toBe(false);
  if (!out.ok) {
    expect(out.code).toBe("write-failed");
    expect(out.reason).toContain("propose it again");
  }
  expect(readAdoptionDecision(dir, checked.decision as string)?.state).toBe("consumed");
  const after = readChange(dir, row.id);
  expect(after?.state).toBe("superseded");
  expect(after?.reason).toBe("other");
  expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
});

describe("the holdout's own isolation", () => {
  /** A real cassette directory holding one recorded tool call per named case. */
  function cassette(dir: string, ids: ReadonlyArray<string>): string {
    const rec = join(dir, "recordings", "r1");
    mkdirSync(rec, { recursive: true });
    writeFileSync(
      join(rec, "tools.jsonl"),
      ids
        .map((id) =>
          JSON.stringify({
            sampleId: id,
            toolName: "Write",
            argsHash: "a".repeat(64),
            args: {},
            result: "ok",
          }),
        )
        .join("\n")
        .concat("\n"),
    );
    return rec;
  }
  function runnersWith(rec: string) {
    const recorded = run(
      "run_rec",
      { c0: "pass" },
      { toolRecording: { mode: "record", dir: rec } },
    );
    return fakeRunners((_l, a) => allPass(a), {
      recordedRun: () => ({ summary: recorded, dir: "/runs/rec" }),
      externalWriteTools: () => true,
    });
  }

  test("a recording that holds nothing for the holdout's cases needs a live check, before any read is counted", async () => {
    const dir = await harness({ holdout: true });
    const row = await propose(dir);
    const { runners, calls } = runnersWith(cassette(dir, ["c0", "c1", "d0"]));
    const opts = { harnessDir: dir, chg: row.id, runners, actor: ACTOR, now };
    const plan = await planCheck(opts);
    expect("kind" in plan && plan.isolation).toBe("recorded-tools");
    expect("kind" in plan && plan.holdoutIsolation).toBe("needs-live");
    const refused = await checkChange(opts);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("needs-live");
      expect(refused.reason).toContain("holdout");
    }
    expect(calls.evals).toHaveLength(0);
    expect(readHeldOutUses(join(dir, ".crewhaus", "datasets"), "cases", "v1").uses).toEqual([]);
    expect(readChange(dir, row.id)?.state).toBe("proposed");
  });

  test("a live check replays the recording for the cases it holds and runs the holdout live", async () => {
    const dir = await harness({ holdout: true });
    const row = await propose(dir);
    const rec = cassette(dir, ["c0", "c1", "d0"]);
    const { runners, calls } = runnersWith(rec);
    const checked = await checkChange({
      harnessDir: dir,
      chg: row.id,
      runners,
      actor: ACTOR,
      live: { confirmedBy: ACTOR },
      now,
    });
    if (!checked.ok) throw new Error(checked.reason);
    expect(calls.evals.map((e) => [e.label, e.replayToolsDir])).toEqual([
      ["base", rec],
      ["candidate", rec],
      ["holdout-base", undefined],
      ["holdout-candidate", undefined],
    ]);
    const evidence = JSON.parse(readFileSync(join(dir, checked.evidenceRef), "utf8"));
    expect(evidence.holdout.isolation).toBe(`live, confirmed by ${ACTOR}`);
  });

  test("a recording that holds the holdout's cases is replayed for them", async () => {
    const dir = await harness({ holdout: true });
    const row = await propose(dir);
    const rec = cassette(dir, ["c0", "h0", "h1"]);
    const { runners, calls } = runnersWith(rec);
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    expect(calls.evals.map((e) => e.replayToolsDir)).toEqual([rec, rec, rec, rec]);
  });
});

describe("a holdout verdict says what was checked", () => {
  const STRICTER = `${GRADERS}  - name: brief
    type: exact_match
`;
  async function gradersChange(dir: string) {
    const created = await createChange({
      harnessDir: dir,
      kind: "graders",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "registry:cases",
      baseText: GRADERS,
      candidateText: STRICTER,
      actor: ACTOR,
      now,
    });
    if (!created.ok) throw new Error(created.reason);
    return created.row;
  }
  const recorded = () => ({ summary: run("run_rec", { c0: "pass" }), dir: "/runs/rec" });

  test("a graders change reads no holdout: it records not-applicable and adopts with no flag", async () => {
    // A holdout exists, and a regrade still never reads it.
    const dir = await harness({ holdout: true });
    const row = await gradersChange(dir);
    const { runners, calls } = fakeRunners((_l, a) => allPass(a), { recordedRun: recorded });
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    expect(checked.verdict.holdout).toBe("not-applicable");
    expect(calls.evals).toHaveLength(0);
    const evidence = JSON.parse(readFileSync(join(dir, checked.evidenceRef), "utf8"));
    expect(evidence.holdout).toEqual({ result: "not-applicable" });
    expect(readHeldOutUses(join(dir, ".crewhaus", "datasets"), "cases", "v1").uses).toEqual([]);
    await grant(dir, checked.decision as string);
    const adopted = await adoptChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      actor: ACTOR,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
      now,
    });
    if (!adopted.ok) throw new Error(adopted.reason);
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe(STRICTER);
  });

  test("a dataset change runs only its cases: it records not-applicable and adopts with no flag", async () => {
    const dir = await harness();
    const created = await createChange({
      harnessDir: dir,
      kind: "dataset",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "registry:cases",
      baseText: JSON.stringify({ dataset: "cases@v1" }),
      candidateText: `${JSON.stringify({ id: "n0", input: "new", expected_output: "ok" })}\n`,
      actor: ACTOR,
      now,
    });
    if (!created.ok) throw new Error(created.reason);
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const checked = await checkChange({
      harnessDir: dir,
      chg: created.row.id,
      runners,
      actor: ACTOR,
      now,
    });
    if (!checked.ok) throw new Error(checked.reason);
    expect(checked.verdict.holdout).toBe("not-applicable");
    await grant(dir, checked.decision as string);
    const adopted = await adoptChange({
      harnessDir: dir,
      chg: created.row.id,
      expect: created.row.base.revision,
      actor: ACTOR,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
      now,
    });
    if (!adopted.ok) throw new Error(adopted.reason);
    expect(readChange(dir, created.row.id)?.state).toBe("adopted");
  });

  /** A granted change that adds `cases`, and what adopts it. */
  async function grantedCases(cases: readonly object[]) {
    const dir = await harness();
    const created = await createChange({
      harnessDir: dir,
      kind: "dataset",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "registry:cases",
      baseText: JSON.stringify({ dataset: "cases@v1" }),
      candidateText: cases.map((each) => `${JSON.stringify(each)}\n`).join(""),
      actor: ACTOR,
      now,
    });
    if (!created.ok) throw new Error(created.reason);
    const { row } = created;
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    const decision = checked.decision as string;
    await grant(dir, decision);
    const adopt = (mayDecide: () => boolean = () => true) =>
      adoptChange({
        harnessDir: dir,
        chg: row.id,
        expect: row.base.revision,
        actor: ACTOR,
        mayDecide,
        instrumentNow: sameInstrument,
        now,
      });
    const registry = createFileBackedRegistry({ rootDir: join(dir, ".crewhaus", "datasets") });
    /** The next version of the dataset, with `added` beside what its newest one holds. */
    const put = async (added: readonly object[], without: readonly string[] = []) => {
      const versions = await registry.list("cases");
      const { splits } = await registry.getRecord("cases", versions.at(-1) as string);
      const train = splits.train.filter((s) => !without.includes(s.id));
      const version = `v${versions.length + 1}`;
      await registry.put({
        name: "cases",
        version,
        splits: { ...splits, train: [...train, ...added] as never },
      });
      return version;
    };
    return { dir, row, decision, adopt, registry, put };
  }
  const NEW = { id: "n0", input: "new", expected_output: "ok" };

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an adoption of cases is finished with the version that holds them whole, and with no other",
    async () => {
      const other = { ...NEW, expected_output: "no" };
      const t = await grantedCases([NEW]);
      const claims = join(t.dir, changesLedger(t.dir).claims, "gen", t.row.id);
      _setLedgerSeamsForTest({ afterClaim: () => chmodSync(claims, 0o500) });
      const first = await t.adopt().finally(() => {
        _setLedgerSeamsForTest(undefined);
        chmodSync(claims, 0o700);
      });
      expect(first).toMatchObject({ ok: false, code: "write-failed" });
      expect(readAdoptionDecision(t.dir, t.decision)?.state).toBe("consumed");
      // A later version changed the case: what the adoption wrote is the version before it.
      expect(await t.registry.list("cases")).toEqual(["v1", "v2"]);
      await t.put([other], ["n0"]);
      // Only who may decide it finishes it.
      expect(await t.adopt(() => false)).toMatchObject({ ok: false, code: "not-authorized" });
      expect(readChange(t.dir, t.row.id)?.state).toBe("awaiting-decision");
      expect(await t.adopt()).toMatchObject({
        ok: true,
        row: { state: "adopted", adoption: { revision: datasetRevision("cases", "v2") } },
      });
    },
  );

  test("an adoption that stopped before its cases were written is not finished by others' cases", async () => {
    for (const theirs of [
      [{ ...NEW, expected_output: "no" }],
      [{ ...NEW, metadata: { source: "manual" } }],
      [{ id: "n9", input: "new", expected_output: "ok" }],
      [],
    ]) {
      const t = await grantedCases([NEW]);
      const granted = readAdoptionDecision(t.dir, t.decision);
      if (granted === undefined) throw new Error("no decision");
      const spent = await spendDecision(t.dir, granted, new Date(now()).toISOString());
      expect(spent).toMatchObject({ ok: true, applied: true });
      if (theirs.length > 0) await t.put(theirs);
      const answer = await t.adopt();
      expect(answer).toMatchObject({ ok: false, code: "not-granted" });
      expect((answer as { reason: string }).reason).toContain(
        "no version of cases holds its cases as they were proposed",
      );
      expect(readChange(t.dir, t.row.id)?.state).toBe("awaiting-decision");
    }
  });

  test("a change whose case the dataset holds with other content is not adopted, and its grant is kept", async () => {
    const dir = await harness();
    const registry = createFileBackedRegistry({ rootDir: join(dir, ".crewhaus", "datasets") });
    const taken = (await registry.getRecord("cases", "v1")).splits.train[0];
    if (taken === undefined) throw new Error("no case");
    const t = await grantedCases([NEW, { ...taken, expected_output: "something else" }]);
    const answer = await t.adopt();
    expect(answer).toMatchObject({ ok: false, code: "binding-changed" });
    expect((answer as { reason: string }).reason).toContain(
      `another case with the id ${JSON.stringify(taken.id)}`,
    );
    expect(await t.registry.list("cases")).toEqual(["v1"]);
    expect(readAdoptionDecision(t.dir, t.decision)?.state).toBe("granted");
    // The same case as it is there is no other case.
    const same = await grantedCases([NEW, taken]);
    expect((await same.adopt()).ok).toBe(true);
  });

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "declining a change ends its decision whatever happens to the decision's line",
    async () => {
      const t = await grantedCases([NEW]);
      const file = join(t.dir, segmentRel(decisionsLedger(t.dir).records, 1));
      chmodSync(file, 0o400);
      const declined = await declineChange({
        harnessDir: t.dir,
        chg: t.row.id,
        reason: "other",
        actor: ACTOR,
        now,
      });
      chmodSync(file, 0o600);
      expect(declined.ok).toBe(true);
      expect(readAdoptionDecision(t.dir, t.decision)?.state).toBe("superseded");
    },
  );

  test("a graders change recorded with no holdout before is still adopted only with the flag", async () => {
    const dir = await harness();
    const row = await gradersChange(dir);
    const { runners } = fakeRunners((_l, a) => allPass(a), { recordedRun: recorded });
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    // The rows as an earlier check recorded them: holdout absent.
    const ledger = join(dir, ".crewhaus", "run", "control", "changes.jsonl");
    const text = readFileSync(ledger, "utf8");
    expect(text).toContain('"holdout":"not-applicable"');
    writeFileSync(ledger, text.replaceAll('"holdout":"not-applicable"', '"holdout":"absent"'));
    expect(readChange(dir, row.id)?.verdict?.holdout).toBe("absent");
    await grant(dir, checked.decision as string);
    const opts = {
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      actor: ACTOR,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
      now,
    };
    const refused = await adoptChange(opts);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("without-holdout");
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe(GRADERS);
    const adopted = await adoptChange({ ...opts, withoutHoldout: true });
    if (!adopted.ok) throw new Error(adopted.reason);
  });
});

describe("a cached holdout base is reused only under the same isolation", () => {
  test("a recorded-tools holdout base is run again for a live holdout", async () => {
    const dir = await harness({ holdout: true });
    const rec = join(dir, "recordings", "r1");
    const record = (ids: ReadonlyArray<string>) => {
      mkdirSync(rec, { recursive: true });
      writeFileSync(
        join(rec, "tools.jsonl"),
        ids
          .map((id) =>
            JSON.stringify({ sampleId: id, toolName: "Write", argsHash: "a".repeat(64), args: {} }),
          )
          .join("\n")
          .concat("\n"),
      );
    };
    const recordedRun = run(
      "run_rec",
      { c0: "pass" },
      { toolRecording: { mode: "record", dir: rec } },
    );
    const cache = new Map<string, ReturnType<typeof run>>();
    const { runners, calls } = fakeRunners((_l, a) => allPass(a), {
      recordedRun: () => ({ summary: recordedRun, dir: "/runs/rec" }),
      externalWriteTools: () => true,
      loadRun: async (path) => cache.get(path),
    });
    const wrapped: CheckRunners = {
      ...runners,
      evalSpec: async (args) => {
        const summary = await runners.evalSpec(args);
        cache.set(args.outDir, summary);
        return summary;
      },
    };
    // The first check replays the recording for the holdout's cases.
    record(["c0", "h0", "h1"]);
    const first = await propose(dir);
    const checked = await checkChange({
      harnessDir: dir,
      chg: first.id,
      runners: wrapped,
      actor: ACTOR,
      now,
    });
    if (!checked.ok) throw new Error(checked.reason);
    const firstEvidence = JSON.parse(readFileSync(join(dir, checked.evidenceRef), "utf8"));
    expect(firstEvidence.holdout.isolation).toBe("recorded-tools");
    expect(firstEvidence.holdout.replayToolsDir).toBe("recordings/r1");
    // The recording now holds nothing for the holdout: the second runs it live.
    record(["c0", "c1", "d0"]);
    const second = await propose(
      dir,
      SPEC.replace("Help the customer.", "Help the customer fast."),
    );
    const before = calls.evals.length;
    const again = await checkChange({
      harnessDir: dir,
      chg: second.id,
      runners: wrapped,
      actor: ACTOR,
      live: { confirmedBy: ACTOR },
      now,
    });
    if (!again.ok) throw new Error(again.reason);
    const labels = calls.evals.slice(before).map((e) => e.label);
    expect(labels.filter((l) => l === "holdout-base")).toHaveLength(1);
    const evidence = JSON.parse(readFileSync(join(dir, again.evidenceRef), "utf8"));
    expect(evidence.holdout.base.reused).toBe(false);
    expect(evidence.holdout.replayToolsDir).toBeNull();
  });
});

describe("a candidate that abstains on a case the base measured", () => {
  test("fails the promotion check with its id, whatever its pass rate", () => {
    const base = run("run_b", { easy: "pass", mid: "pass", hard: "fail" });
    const candidate = run("run_c", { easy: "pass", mid: "pass", hard: "pass" });
    const abstained = {
      ...candidate,
      samples: candidate.samples.map((s) =>
        s.sampleId === "hard"
          ? {
              ...s,
              grades: {
                ...s.grades,
                overall: { ...s.grades.overall, passed: false, score: 0, abstained: true },
              },
            }
          : s,
      ),
      aggregates: { ...candidate.aggregates, passRate: 1 },
    };
    const check = promotionCheck(base, abstained);
    expect(check.comparison).toBe("fail");
    expect(check.lost).toEqual(["hard"]);
    expect(check.reason).toContain("not measured: hard");
  });
});

describe("who may decide is asked again right before the first write", () => {
  test("a rollback nobody may decide any more writes nothing; one somebody may is made", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const checked = await checkChange({ harnessDir: dir, chg: row.id, runners, actor: ACTOR, now });
    if (!checked.ok) throw new Error(checked.reason);
    await grant(dir, checked.decision as string);
    const adopted = await adoptChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.base.revision,
      withoutHoldout: true,
      actor: ACTOR,
      mayDecide: () => true,
      instrumentNow: sameInstrument,
      now,
    });
    if (!adopted.ok) throw new Error(adopted.reason);
    const back = {
      harnessDir: dir,
      chg: row.id,
      expect: adopted.row.adoption?.revision as string,
      actor: ACTOR,
      now,
    };
    const asked: string[] = [];
    const refused = await rollbackChange({
      ...back,
      mayDecide: (needed) => {
        asked.push(needed);
        return false;
      },
    });
    expect(refused).toMatchObject({ ok: false, code: "not-authorized" });
    expect(asked).toEqual(["maintainer"]);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(CANDIDATE);
    expect(readChange(dir, row.id)?.state).toBe("adopted");
    expect((await rollbackChange({ ...back, mayDecide: () => true })).ok).toBe(true);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
  });

  const BAR = `${SPEC}evaluation:
  protected: true
  threshold: 0.8
  grader: { type: llm_judge, criteria: kind }
`;
  const PROTECTED = `${GRADERS}criteria:
  - id: tone
    title: Kind
    measured_by: [exact]
    protected: true
    mode: observe
`;
  /** An adopted change from `base` to `candidate`, its candidate in place. */
  async function inPlace(kind: "spec" | "graders", base: string, candidate: string) {
    const dir = await harness();
    const file = join(dir, kind === "spec" ? "crewhaus.yaml" : join("eval", "graders.yaml"));
    writeFileSync(file, base);
    const created = await createChange({
      harnessDir: dir,
      kind,
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "registry:cases",
      baseText: base,
      candidateText: candidate,
      actor: ACTOR,
      now,
      adopted: {},
    });
    if (!created.ok) throw new Error(created.reason);
    writeFileSync(file, candidate);
    return { dir, row: created.row, file };
  }

  for (const [what, kind, base, candidate, needed] of [
    ["raised a protected threshold", "spec", BAR, BAR.replace("0.8", "0.9"), "owner"],
    [
      "tightened a protected criterion",
      "graders",
      PROTECTED,
      PROTECTED.replace("    mode: observe\n", ""),
      "owner",
    ],
    [
      "lowered the budget",
      "spec",
      `${SPEC}budget:\n  usd: 5\n`,
      `${SPEC}budget:\n  usd: 1\n`,
      "owner",
    ],
    ["reworded the prompt", "spec", BAR, BAR.replace("Help", "Kindly help"), "maintainer"],
  ] as const) {
    test(`undoing a change that ${what} asks for the ${needed}, and refused, nothing is written`, async () => {
      const { dir, row, file } = await inPlace(kind, base, candidate);
      expect(await rollbackClassOf(dir, row)).toBe(needed);
      const asked: string[] = [];
      const undo = (allow: boolean) =>
        rollbackChange({
          harnessDir: dir,
          chg: row.id,
          expect: row.adoption?.revision as string,
          actor: ACTOR,
          mayDecide: (each) => {
            asked.push(each);
            return allow;
          },
          now,
        });
      expect(await undo(false)).toMatchObject({ ok: false, code: "not-authorized" });
      expect(asked).toEqual([needed]);
      expect(readFileSync(file, "utf8")).toBe(candidate);
      expect(readChange(dir, row.id)).toEqual(row);
      expect((await undo(true)).ok).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(base);
    });
  }

  test("content that is not what the change recorded needs the owner", async () => {
    const at = (dir: string, chg: string, name: string) =>
      join(dir, ".crewhaus", "proposals", chg, name);
    const words = [SPEC, CANDIDATE] as const;
    const changed = await inPlace("spec", ...words);
    expect(await rollbackClassOf(changed.dir, changed.row)).toBe("maintainer");
    writeFileSync(at(changed.dir, changed.row.id, "base.yaml"), `${SPEC}# other\n`);
    expect(await rollbackClassOf(changed.dir, changed.row)).toBe("owner");
    const missing = await inPlace("spec", ...words);
    rmSync(at(missing.dir, missing.row.id, "patch.json"));
    expect(await rollbackClassOf(missing.dir, missing.row)).toBe("owner");
  });

  test("a live check nobody may confirm any more starts nothing; a check that is not live asks nobody", async () => {
    const dir = await harness();
    const row = await propose(dir);
    const { runners, calls } = fakeRunners((_l, a) => allPass(a));
    const base = { harnessDir: dir, chg: row.id, runners, actor: ACTOR, now };
    for (const answers of [[false], [true, false]]) {
      const left = [...answers];
      const refused = await checkChange({
        ...base,
        live: { confirmedBy: ACTOR },
        mayDecide: () => left.shift() ?? false,
      });
      expect(refused).toMatchObject({ ok: false, code: "not-authorized" });
      expect(left).toEqual([]);
      expect(calls.evals).toEqual([]);
      expect(readChange(dir, row.id)?.state).toBe("proposed");
    }
    const checked = await checkChange({
      ...base,
      mayDecide: () => {
        throw new Error("asked");
      },
    });
    expect(checked.ok).toBe(true);
  });
});
