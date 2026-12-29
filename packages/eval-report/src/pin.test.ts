import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASELINE_MOVES_FILENAME,
  type BaselineMove,
  appendBaselineMove,
  appendBaselineMoveOutcome,
} from "./baseline-moves";
import {
  BASELINES_FILENAME,
  INDEX_FILENAME,
  type RunIndexEntry,
  appendRunIndex,
  baselineKeyFor,
  clearBaseline,
  lineageOfEntry,
  readBaselines,
  setBaseline,
} from "./history";
import {
  type PinOptions,
  type PinRunOptions,
  UNTOLD_BAR,
  clearedPinOf,
  measurementProblem,
  pinFromIndexEntry,
  pinRefusal,
  pinRun as pinRunStated,
  protectedPinChanges,
  sameInstrumentRefusal,
  untoldPinOf,
} from "./pin";

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-eval-pin-"));
  TMP_ROOTS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

/** A pin on a lineage no tool cleared, where the choice {@link pinRunStated} asks for changes nothing. */
const pinRun = (run: RunIndexEntry, ts: string, evalsDir?: string, opts: PinOptions = {}) =>
  pinRunStated(run, ts, evalsDir, { clearedPin: "hold", ...opts });

const entry = (overrides: Partial<RunIndexEntry> = {}): RunIndexEntry => ({
  runId: "run_a",
  specName: "shop",
  specHash: "h",
  datasetName: "smoke",
  datasetHash: "d",
  passRate: 1,
  meanScore: 1,
  sampleCount: 3,
  ts: "2026-11-01T00:00:00.000Z",
  outDir: "/abs/run_a",
  ...overrides,
});

describe("what a run cannot be pinned for", () => {
  test("a budget-aborted run: its aborted samples read as failures", () => {
    const refusal = pinRefusal(entry({ partial: true, errorCount: 1 }));
    expect(refusal?.code).toBe("partial");
    expect(refusal?.reason).toContain("partial (budget-aborted)");
    expect(refusal?.reason).toContain("regression read as a recovery");
  });

  test("a run from another lineage, when the caller named one", () => {
    const key = baselineKeyFor(lineageOfEntry(entry()));
    const fast = entry({ armId: "fast", routing: "candidate:fast" });
    const refusal = pinRefusal(fast, { lineageKey: key });
    expect(refusal?.code).toBe("lineage_mismatch");
    expect(refusal?.reason).toContain(`not ${key}`);
    expect(pinRefusal(fast)).toBeUndefined();
    expect(pinRefusal(entry(), { lineageKey: key })).toBeUndefined();
  });

  test("a regrade or a preview of another run, and pinRun writes nothing for it", () => {
    for (const purpose of ["regrade", "preview"] as const) {
      const refusal = pinRefusal(entry({ purpose, regradeOf: "run_src" }));
      expect(refusal?.code).toBe("regrade");
      expect(refusal?.reason).toContain(`is a ${purpose} of run run_src`);
    }
    const root = newTempRoot();
    const outcome = pinRun(entry({ purpose: "regrade", regradeOf: "run_src" }), "t", root);
    expect(outcome.ok).toBe(false);
    expect(existsSync(join(root, BASELINES_FILENAME))).toBe(false);
  });

  test("a run in which every case errored", () => {
    const refusal = pinRefusal(entry({ errorCount: 3, measuredCount: 0 }));
    expect(refusal?.code).toBe("all_errored");
    expect(refusal?.reason).toContain("every case errored");
  });

  test("a run with no verdict at all, and a run with no samples", () => {
    const abstained = pinRefusal(entry({ measuredCount: 0 }));
    expect(abstained?.code).toBe("nothing_measured");
    expect(abstained?.reason).toContain("measured nothing");
    expect(pinRefusal(entry({ sampleCount: 0 }))?.code).toBe("nothing_measured");
  });

  test("the checks run in order: partial, then lineage, then what was measured", () => {
    const key = baselineKeyFor(lineageOfEntry(entry()));
    const fast = { armId: "fast", routing: "candidate:fast" } as const;
    const all = { errorCount: 3, measuredCount: 0 };
    expect(pinRefusal(entry({ partial: true, ...fast }), { lineageKey: key })?.code).toBe(
      "partial",
    );
    expect(pinRefusal(entry({ ...fast, ...all }), { lineageKey: key })?.code).toBe(
      "lineage_mismatch",
    );
    expect(pinRefusal(entry(all))?.code).toBe("all_errored");
  });
});

describe("what a run can be pinned despite", () => {
  test("a clean row, and an old row with no columns", () => {
    expect(pinRefusal(entry())).toBeUndefined();
    expect(measurementProblem(entry())).toBeUndefined();
  });

  test("two of three errored: the one verdict left is still a measurement", () => {
    expect(pinRefusal(entry({ errorCount: 2, measuredCount: 1 }))).toBeUndefined();
  });

  test("a canary beside a measured sample", () => {
    expect(pinRefusal(entry({ sampleCount: 2, measuredCount: 1 }))).toBeUndefined();
  });

  test("a row that does not say how many samples it had is not read as all errored", () => {
    const { sampleCount: _gone, ...torn } = entry();
    expect(measurementProblem(torn as RunIndexEntry)).toBeUndefined();
  });
});

describe("pinFromIndexEntry", () => {
  test("every lineage and instrument column survives, in a stable order", () => {
    const outcome = pinFromIndexEntry(
      entry({
        specSource: "/abs/crewhaus.yaml",
        gradersHash: "g",
        judgeModel: "j",
        p95LatencyMs: 12,
        costUsd: 0.5,
        armId: "fast",
        routing: "candidate:fast",
        policyVersion: "p",
        armsDigest: "a",
      }),
      "2026-11-02T00:00:00.000Z",
    );
    if (!outcome.ok) throw new Error("expected a pin");
    expect(Object.entries(outcome.pin)).toEqual([
      ["specName", "shop"],
      ["datasetName", "smoke"],
      ["runId", "run_a"],
      ["specSource", "/abs/crewhaus.yaml"],
      ["outDir", "/abs/run_a"],
      ["datasetHash", "d"],
      ["gradersHash", "g"],
      ["judgeModel", "j"],
      ["p95LatencyMs", 12],
      ["costUsd", 0.5],
      ["armId", "fast"],
      ["routing", "candidate:fast"],
      ["policyVersion", "p"],
      ["armsDigest", "a"],
      ["ts", "2026-11-02T00:00:00.000Z"],
    ]);
  });

  test("absent columns stay absent, and a refusal carries no pin", () => {
    const outcome = pinFromIndexEntry(entry(), "t");
    if (!outcome.ok) throw new Error("expected a pin");
    expect(Object.keys(outcome.pin)).toEqual([
      "specName",
      "datasetName",
      "runId",
      "outDir",
      "datasetHash",
      "ts",
    ]);
    expect(pinFromIndexEntry(entry({ partial: true }), "t")).toMatchObject({
      ok: false,
      refusal: { code: "partial" },
    });
  });
});

describe("pinRun", () => {
  test("a refusal leaves the file absent", () => {
    const evalsDir = newTempRoot();
    const outcome = pinRun(entry({ errorCount: 3, measuredCount: 0 }), "t", evalsDir);
    expect(outcome.ok).toBe(false);
    expect(existsSync(join(evalsDir, BASELINES_FILENAME))).toBe(false);
  });

  test("a pinnable run is written under its own lineage", () => {
    const evalsDir = newTempRoot();
    const outcome = pinRun(entry(), "2026-11-02T00:00:00.000Z", evalsDir);
    expect(outcome.ok).toBe(true);
    expect(readBaselines(evalsDir)["shop::smoke"]?.runId).toBe("run_a");
  });

  test("the writer's own refusal still throws", () => {
    const evalsDir = newTempRoot();
    writeFileSync(join(evalsDir, BASELINES_FILENAME), "[]");
    expect(() => pinRun(entry(), "t", evalsDir)).toThrow(/not a JSON object/);
  });
});

describe("a pin over a different instrument records the re-anchor", () => {
  test("a manual pin over another instrument is marked manual, naming the run it replaced", () => {
    const evalsDir = newTempRoot();
    expect(pinRun(entry({ runId: "run_a", gradersHash: "g1" }), "t1", evalsDir).ok).toBe(true);
    const replaced = pinRun(entry({ runId: "run_b", gradersHash: "g2" }), "t2", evalsDir, {
      cmd: "crewhaus eval-report baseline set",
    });
    expect(replaced.ok && replaced.pin.rebaselined).toEqual({
      from: "run_a",
      reason: "manual",
      cmd: "crewhaus eval-report baseline set",
    });
    expect(readBaselines(evalsDir)["shop::smoke"]?.rebaselined?.from).toBe("run_a");
  });

  test("over the same instrument, or where a field is unverifiable, there is no mark", () => {
    const evalsDir = newTempRoot();
    pinRun(entry({ runId: "run_a", gradersHash: "g1" }), "t1", evalsDir);
    const same = pinRun(entry({ runId: "run_b", gradersHash: "g1" }), "t2", evalsDir, { cmd: "x" });
    expect(same.ok && same.pin.rebaselined).toBeUndefined();
    // A calibration digest on one side of two rows cannot be told from an old row.
    const oneSided = pinRun(
      entry({ runId: "run_c", gradersHash: "g1", calibrationDigest: "c" }),
      "t3",
      evalsDir,
      { cmd: "x" },
    );
    expect(oneSided.ok && oneSided.pin.rebaselined).toBeUndefined();
  });

  test("a caller's own re-anchor is recorded as given", () => {
    const evalsDir = newTempRoot();
    const pinned = pinRun(entry(), "t", evalsDir, {
      rebaselined: { reason: "reset", cmd: "crewhaus eval --rebaseline" },
    });
    expect(pinned.ok && pinned.pin.rebaselined).toEqual({
      reason: "reset",
      cmd: "crewhaus eval --rebaseline",
    });
  });

  test("the pin carries the run's calibration and plugin digests", () => {
    const outcome = pinFromIndexEntry(
      entry({ calibrationDigest: "c", pluginsDigest: "p", armsDigest: "a" }),
      "t",
    );
    if (!outcome.ok) throw new Error("expected a pin");
    expect(Object.keys(outcome.pin).slice(-4)).toEqual([
      "armsDigest",
      "calibrationDigest",
      "pluginsDigest",
      "ts",
    ]);
  });
});

describe("a pin that keeps only same-instrument runs requires the instrument to be verifiably the same", () => {
  test("a graders hash recorded on one side only refuses the pin, and the file is byte-identical", () => {
    const evalsDir = newTempRoot();
    expect(pinRun(entry({ runId: "run_a", gradersHash: "g1" }), "t1", evalsDir).ok).toBe(true);
    const before = readFileSync(join(evalsDir, BASELINES_FILENAME));
    const outcome = pinRun(entry({ runId: "run_b" }), "t2", evalsDir, {
      sameInstrumentOnly: true,
      cmd: "x",
    });
    if (outcome.ok) throw new Error("pinned");
    expect(outcome.refusal.code).toBe("reanchor");
    expect(outcome.refusal.reason).toContain("gradersHash, recorded on one side only");
    expect(readFileSync(join(evalsDir, BASELINES_FILENAME)).equals(before)).toBe(true);
  });

  test("without sameInstrumentOnly the same pin is made, with no re-anchor mark", () => {
    const evalsDir = newTempRoot();
    pinRun(entry({ runId: "run_a", gradersHash: "g1" }), "t1", evalsDir);
    const outcome = pinRun(entry({ runId: "run_b" }), "t2", evalsDir, { cmd: "x" });
    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.pin.rebaselined).toBeUndefined();
  });

  test("the same instrument, the same run, or nothing replaced, is no refusal", () => {
    const pinned = pinFromIndexEntry(entry({ runId: "run_a", gradersHash: "g1" }), "t");
    if (!pinned.ok) throw new Error("expected a pin");
    expect(sameInstrumentRefusal(entry({ runId: "run_b", gradersHash: "g1" }), pinned.pin)).toBe(
      undefined,
    );
    expect(sameInstrumentRefusal(entry({ runId: "run_a" }), pinned.pin)).toBeUndefined();
    expect(sameInstrumentRefusal(entry({ runId: "run_b" }), undefined)).toBeUndefined();
  });

  test("a graders hash recorded on neither side refuses the pin, and the file is byte-identical", () => {
    const evalsDir = newTempRoot();
    expect(pinRun(entry({ runId: "run_a" }), "t1", evalsDir).ok).toBe(true);
    const before = readFileSync(join(evalsDir, BASELINES_FILENAME));
    const outcome = pinRun(entry({ runId: "run_b" }), "t2", evalsDir, {
      sameInstrumentOnly: true,
      cmd: "x",
    });
    if (outcome.ok) throw new Error("pinned");
    expect(outcome.refusal.code).toBe("reanchor");
    expect(outcome.refusal.reason).toContain("(gradersHash, not recorded)");
    expect(readFileSync(join(evalsDir, BASELINES_FILENAME)).equals(before)).toBe(true);
  });

  test("a first pin, and a re-pin of the same run, are made without a graders hash", () => {
    const evalsDir = newTempRoot();
    const opts = { sameInstrumentOnly: true, cmd: "x" };
    expect(pinRun(entry({ runId: "run_a" }), "t1", evalsDir, opts).ok).toBe(true);
    expect(pinRun(entry({ runId: "run_a" }), "t2", evalsDir, opts).ok).toBe(true);
  });

  test("two sides without a graders hash are refused when asked directly", () => {
    const pinned = pinFromIndexEntry(entry({ runId: "run_a" }), "t");
    if (!pinned.ok) throw new Error("expected a pin");
    const refused = sameInstrumentRefusal(entry({ runId: "run_b" }), pinned.pin);
    expect(refused?.code).toBe("reanchor");
    expect(refused?.reason).toContain("gradersHash, not recorded");
    expect(refused?.reason.split("gradersHash").length).toBe(2);
  });

  test("a changed field is named without the one-sided note", () => {
    const pinned = pinFromIndexEntry(entry({ runId: "run_a", gradersHash: "g1" }), "t");
    if (!pinned.ok) throw new Error("expected a pin");
    const refused = sameInstrumentRefusal(entry({ runId: "run_b", gradersHash: "g2" }), pinned.pin);
    expect(refused?.code).toBe("reanchor");
    expect(refused?.reason).toContain("(gradersHash)");
  });
});

describe("a pin over a changed protected criterion needs the owner, on every path", () => {
  const guarded = (runId: string, digest: string) =>
    entry({ runId, outDir: `/abs/${runId}`, protectedCriteria: [{ id: "dates", digest }] });

  test("refused without an owner check, or when it says no, and the file is left as it was", () => {
    const root = newTempRoot();
    expect(pinRun(guarded("run_a", "d1"), "t1", root).ok).toBe(true);
    const before = readBaselines(root);
    for (const opts of [
      {},
      { ownerCheck: () => ({ ok: false as const, reason: "not the owner" }) },
    ]) {
      const outcome = pinRun(guarded("run_b", "d2"), "t2", root, opts);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.refusal.code).toBe("protected");
        expect(outcome.refusal.reason).toContain(
          "protected criterion dates is measured differently",
        );
        expect(outcome.refusal.reason).toContain("`crewhaus eval --rebaseline --reason <code>`");
      }
      expect(readBaselines(root)).toEqual(before);
    }
    // Unprotected, or gone: the same answer.
    const gone = pinRun(entry({ runId: "run_c", outDir: "/abs/run_c" }), "t3", root);
    expect(!gone.ok && gone.refusal.reason).toContain("dates is gone or unprotected");
  });

  test("with the owner it is pinned and marked; an unchanged one needs nobody", () => {
    const root = newTempRoot();
    pinRun(guarded("run_a", "d1"), "t1", root);
    let asked = 0;
    const outcome = pinRun(guarded("run_b", "d2"), "t2", root, {
      cmd: "test",
      ownerCheck: () => {
        asked += 1;
        return { ok: true };
      },
    });
    expect(asked).toBe(1);
    expect(outcome.ok && outcome.pin.rebaselined).toEqual({
      from: "run_a",
      reason: "manual",
      cmd: "test",
      protectedChange: true,
    });
    expect(outcome.ok && outcome.pin.protectedCriteria).toEqual([{ id: "dates", digest: "d2" }]);
    const same = pinRun(guarded("run_c", "d2"), "t3", root, {
      ownerCheck: () => {
        asked += 1;
        return { ok: false, reason: "never asked" };
      },
    });
    expect(same.ok).toBe(true);
    expect(asked).toBe(1);
  });

  test("the mark names the principal that allowed it, and only when the check names one", () => {
    const root = newTempRoot();
    pinRun(guarded("run_a", "d1"), "t1", root);
    const named = pinRun(guarded("run_b", "d2"), "t2", root, {
      cmd: "test",
      ownerCheck: () => ({ ok: true, principal: "prn_x" }),
    });
    expect(named.ok && named.pin.rebaselined).toEqual({
      from: "run_a",
      reason: "manual",
      cmd: "test",
      protectedChange: true,
      by: "prn_x",
    });
    expect(
      readBaselines(root)[baselineKeyFor(lineageOfEntry(guarded("run_b", "d2")))]?.rebaselined,
    ).toEqual({ from: "run_a", reason: "manual", cmd: "test", protectedChange: true, by: "prn_x" });
    const unnamed = pinRun(guarded("run_c", "d3"), "t3", root, {
      cmd: "test",
      ownerCheck: () => ({ ok: true }),
    });
    expect(unnamed.ok && unnamed.pin.rebaselined).toEqual({
      from: "run_b",
      reason: "manual",
      cmd: "test",
      protectedChange: true,
    });
  });

  test("a caller's own re-anchor mark keeps its fields and gains the allowing principal", () => {
    const root = newTempRoot();
    pinRun(guarded("run_a", "d1"), "t1", root);
    const outcome = pinRun(guarded("run_b", "d2"), "t2", root, {
      rebaselined: {
        from: "run_a",
        reason: "cases-changed",
        cmd: "crewhaus eval",
        receipt: "cmd_1",
      },
      ownerCheck: () => ({ ok: true, principal: "prn_x" }),
    });
    expect(outcome.ok && outcome.pin.rebaselined).toEqual({
      from: "run_a",
      reason: "cases-changed",
      cmd: "crewhaus eval",
      receipt: "cmd_1",
      protectedChange: true,
      by: "prn_x",
    });
  });

  test("a later row of the pinned run that records another protected digest needs the owner", () => {
    const root = newTempRoot();
    expect(pinRun(guarded("run_a", "d1"), "t1", root).ok).toBe(true);
    const before = readFileSync(join(root, BASELINES_FILENAME), "utf8");
    let asked = 0;
    const refused = pinRun(guarded("run_a", "d2"), "t2", root, {
      cmd: "test",
      ownerCheck: () => {
        asked += 1;
        return { ok: false, reason: "not the owner" };
      },
    });
    expect(asked).toBe(1);
    expect(!refused.ok && refused.refusal.code).toBe("protected");
    expect(!refused.ok && refused.refusal.reason).toContain(
      "protected criterion dates is measured differently",
    );
    expect(readFileSync(join(root, BASELINES_FILENAME), "utf8")).toBe(before);
    const allowed = pinRun(guarded("run_a", "d2"), "t3", root, {
      cmd: "test",
      ownerCheck: () => ({ ok: true, principal: "prn_x" }),
    });
    expect(allowed.ok && allowed.pin.rebaselined).toEqual({
      from: "run_a",
      reason: "manual",
      cmd: "test",
      protectedChange: true,
      by: "prn_x",
    });
    // The same row again changes nothing protected, so it needs nobody.
    const same = pinRun(guarded("run_a", "d2"), "t4", root, {
      ownerCheck: () => ({ ok: false, reason: "never asked" }),
    });
    expect(same.ok).toBe(true);
  });

  test("a plan that names the pin it replaces is refused the same way", () => {
    const replaced = pinFromIndexEntry(guarded("run_a", "d1"), "t1");
    if (!replaced.ok) throw new Error("expected a pin");
    const outcome = pinFromIndexEntry(guarded("run_b", "d2"), "t2", { replaced: replaced.pin });
    expect(!outcome.ok && outcome.refusal.code).toBe("protected");
  });
});

describe("a graders hash that is empty or null is not recorded", () => {
  for (const blank of ["", null] as const) {
    test(`a ${JSON.stringify(blank)} graders hash, on either side, refuses a same-instrument pin`, () => {
      for (const [was, now] of [
        [blank, "g1"],
        ["g1", blank],
        [blank, blank],
      ] as const) {
        const evalsDir = newTempRoot();
        const first = pinRun(
          entry({ runId: "run_a", gradersHash: was as unknown as string }),
          "t1",
          evalsDir,
        );
        expect(first.ok).toBe(true);
        const before = readFileSync(join(evalsDir, BASELINES_FILENAME));
        const outcome = pinRun(
          entry({ runId: "run_b", gradersHash: now as unknown as string }),
          "t2",
          evalsDir,
          { sameInstrumentOnly: true, cmd: "x" },
        );
        if (outcome.ok) throw new Error(`pinned ${String(was)} over ${String(now)}`);
        expect(outcome.refusal.code).toBe("reanchor");
        expect(outcome.refusal.reason).toContain(
          was === blank && now === blank
            ? "gradersHash, not recorded"
            : "gradersHash, recorded on one side only",
        );
        expect(readFileSync(join(evalsDir, BASELINES_FILENAME)).equals(before)).toBe(true);
      }
    });
  }
});

describe("protectedPinChanges reads both runs' results", () => {
  const criterion = (digest: string, measuring?: string) => ({
    id: "dates",
    digest,
    protected: true,
    graders: [{ name: "exact", digest: "g" }],
    ...(measuring !== undefined ? { measuring } : {}),
  });
  function results(
    evalsDir: string,
    runId: string,
    sampleIds: readonly string[],
    c: ReturnType<typeof criterion>,
  ): void {
    mkdirSync(join(evalsDir, runId), { recursive: true });
    writeFileSync(
      join(evalsDir, runId, "results.json"),
      JSON.stringify({
        runId,
        samples: sampleIds.map((sampleId) => ({ sampleId, grades: {} })),
        config: { criteria: [c] },
      }),
    );
  }
  const A = "run_00000000000000a1";
  const B = "run_00000000000000b1";
  const pinned = (
    protectedCriteria: { id: string; digest: string }[] = [{ id: "dates", digest: "x" }],
  ) => ({ runId: A, protectedCriteria }) as const;

  test("a dropped case inside a protected criterion's scope", () => {
    const evalsDir = newTempRoot();
    results(evalsDir, A, ["a", "b"], criterion("d1"));
    results(evalsDir, B, ["a"], criterion("d1"));
    const changes = protectedPinChanges(evalsDir, { runId: B }, pinned());
    expect(changes).toEqual(["cases inside protected criterion dates's scope are gone: b"]);
  });

  test("a changed measure digest", () => {
    const evalsDir = newTempRoot();
    results(evalsDir, A, ["a"], criterion("d1", "all"));
    results(evalsDir, B, ["a"], criterion("d1", "any"));
    const changes = protectedPinChanges(evalsDir, { runId: B }, pinned());
    expect(changes.length).toBe(1);
    expect(changes[0]).toContain("protected criterion dates is measured differently");
  });

  test("a replaced run whose results cannot be read, while it lists protected criteria", () => {
    const evalsDir = newTempRoot();
    results(evalsDir, B, ["a"], criterion("d1"));
    expect(protectedPinChanges(evalsDir, { runId: B }, pinned())).toEqual([
      "the replaced run's results cannot be read",
    ]);
    // With no protected criterion listed there is nothing the owner must see.
    expect(protectedPinChanges(evalsDir, { runId: B }, pinned([]))).toEqual([]);
    // A results.json that is a link is not read.
    results(evalsDir, "run_00000000000000c1", ["a", "b"], criterion("d1"));
    mkdirSync(join(evalsDir, A), { recursive: true });
    symlinkSync(
      join(evalsDir, "run_00000000000000c1", "results.json"),
      join(evalsDir, A, "results.json"),
    );
    expect(protectedPinChanges(evalsDir, { runId: B }, pinned())).toEqual([
      "the replaced run's results cannot be read",
    ]);
  });

  test("pinRun asks the owner for a dropped case and leaves the file as it was", () => {
    const evalsDir = newTempRoot();
    results(evalsDir, A, ["a", "b"], criterion("d1"));
    results(evalsDir, B, ["a"], criterion("d1"));
    const guarded = (runId: string) =>
      entry({
        runId,
        outDir: join(evalsDir, runId),
        protectedCriteria: [{ id: "dates", digest: "x" }],
      });
    expect(pinRun(guarded(A), "t1", evalsDir).ok).toBe(true);
    const before = readFileSync(join(evalsDir, BASELINES_FILENAME));
    const refused = pinRun(guarded(B), "t2", evalsDir, {
      cmd: "x",
      protectedChanges: "from-results",
      ownerCheck: () => ({ ok: false, reason: "not the owner" }),
    });
    if (refused.ok) throw new Error("pinned");
    expect(refused.refusal.code).toBe("protected");
    expect(refused.refusal.reason).toContain("scope are gone: b");
    expect(readFileSync(join(evalsDir, BASELINES_FILENAME)).equals(before)).toBe(true);
    const owner = pinRun(guarded(B), "t3", evalsDir, {
      cmd: "x",
      protectedChanges: "from-results",
      ownerCheck: () => ({ ok: true, principal: "prn_owner" }),
    });
    if (!owner.ok) throw new Error(owner.refusal.reason);
    expect(owner.pin.rebaselined?.protectedChange).toBe(true);
    // Both index rows carry the same protected digest: only the results show the dropped case.
    const evalsDir2 = newTempRoot();
    results(evalsDir2, A, ["a", "b"], criterion("d1"));
    results(evalsDir2, B, ["a"], criterion("d1"));
    expect(pinRun(guarded(A), "t1", evalsDir2).ok).toBe(true);
    expect(pinRun(guarded(B), "t2", evalsDir2, { cmd: "x" }).ok).toBe(true);
  });
});

/** The tool's record of one move, with how it ended when `landed` is given. */
function recordMove(
  evalsDir: string,
  from: string | null,
  to: string | null,
  landed?: boolean,
  lineage = "shop::smoke",
): void {
  const move: BaselineMove = {
    v: 1,
    ts: "2026-11-20T10:00:00.000Z",
    lineage,
    from,
    to,
    reason: "reset",
    cmd: "EvalBaselinePin",
  };
  const appended = appendBaselineMove(evalsDir, move);
  if (!appended.ok) throw new Error(appended.reason);
  if (landed !== undefined) {
    appendBaselineMoveOutcome(evalsDir, { move: appended.digest, landed, ts: move.ts });
  }
}

/** Push every line so far out of the read, then one line of another lineage. */
function leaveOut(evalsDir: string): void {
  const path = join(evalsDir, BASELINE_MOVES_FILENAME);
  truncateSync(path, 9 * 1024 * 1024);
  appendFileSync(path, "\n");
  recordMove(evalsDir, null, "run_z", true, "shop::other");
}

/** A lineage pinned to `run_a` (graders `g1`), cleared by the tool. */
function clearedLineage(overrides: Partial<RunIndexEntry> = {}): string {
  const evalsDir = newTempRoot();
  const cleared = entry({ gradersHash: "g1", ...overrides });
  appendRunIndex(cleared, evalsDir);
  expect(pinRun(cleared, "t1", evalsDir).ok).toBe(true);
  recordMove(evalsDir, "run_a", null, true);
  expect(clearBaseline("shop::smoke", evalsDir)).toBe(true);
  return evalsDir;
}

/** Take one pin out of the file, as another writer's change, or a person's edit, can. */
function dropPin(evalsDir: string, key: string): void {
  const { [key]: dropped, ...rest } = readBaselines(evalsDir);
  expect(dropped).toBeDefined();
  writeFileSync(join(evalsDir, BASELINES_FILENAME), `${JSON.stringify(rest)}\n`);
}

/** The owner's yes to a pin that needs one. */
const OWNER = () => ({ ok: true, principal: "prn_o" }) as const;

const pinsText = (evalsDir: string) => readFileSync(join(evalsDir, BASELINES_FILENAME), "utf8");
const COMMAND =
  "cleared by the tool; re-anchor with `crewhaus eval --rebaseline --reason <code>` (";

describe("what a lineage with no live pin is held to", () => {
  const key = "shop::smoke";

  test("a clear holds it to the pin that was cleared, with or without an outcome", () => {
    for (const landed of [true, undefined]) {
      const evalsDir = newTempRoot();
      appendRunIndex(entry({ gradersHash: "g1" }), evalsDir);
      recordMove(evalsDir, "run_a", null, landed);
      const held = clearedPinOf(evalsDir, key);
      expect(held).toMatchObject({ state: "cleared", pin: { runId: "run_a", gradersHash: "g1" } });
      // The caller's own rows answer the same, and another lineage is not held.
      expect(clearedPinOf(evalsDir, key, [entry({ gradersHash: "g1" })])).toEqual(held);
      expect(clearedPinOf(evalsDir, "shop::other")).toEqual({ state: "none" });
    }
  });

  test("a set after the clear is what it is held to, once that set landed", () => {
    for (const [landed, held] of [
      [false, { state: "cleared", pin: { runId: "run_a" } }],
      [undefined, { state: "cleared", pin: { runId: "run_a" } }],
      [true, { state: "cleared", pin: { runId: "run_b" }, lost: true }],
    ] as const) {
      const evalsDir = clearedLineage();
      appendRunIndex(entry({ runId: "run_b", gradersHash: "g1" }), evalsDir);
      recordMove(evalsDir, null, "run_b", landed);
      expect([landed, clearedPinOf(evalsDir, key)]).toMatchObject([landed, held]);
    }
  });

  test("a set whose run the index does not hold is named, and not known", () => {
    const evalsDir = clearedLineage();
    recordMove(evalsDir, null, "run_b", true);
    expect(clearedPinOf(evalsDir, key)).toEqual({ state: "unknown", run: "run_b", lost: true });
    const outcome = pinRunStated(entry({ runId: "run_c", gradersHash: "g1" }), "t", evalsDir, {
      clearedPin: "hold",
    });
    expect(!outcome.ok && outcome.refusal.reason).toBe(
      "its pin is gone from baselines.json; re-anchor with `crewhaus eval --rebaseline --reason <code>` (run run_b cannot be read to compare instruments)",
    );
  });

  test("a clear that did not land, or of no pin, holds it to nothing", () => {
    const refused = newTempRoot();
    recordMove(refused, "run_a", null, false);
    expect(clearedPinOf(refused, key)).toEqual({ state: "none" });
    const empty = newTempRoot();
    recordMove(empty, null, null, true);
    expect(clearedPinOf(empty, key)).toEqual({ state: "none" });
  });

  test("a resumed run's newest row is the one compared", () => {
    const evalsDir = newTempRoot();
    appendRunIndex(entry({ gradersHash: "g2", ts: "2026-11-02T00:00:00.000Z" }), evalsDir);
    appendRunIndex(entry({ gradersHash: "g1", ts: "2026-11-01T00:00:00.000Z" }), evalsDir);
    recordMove(evalsDir, "run_a", null, true);
    expect(clearedPinOf(evalsDir, key)).toMatchObject({ pin: { gradersHash: "g2" } });
  });

  test("a cleared run with no row, or whose row cannot be a pin, is named and not known", () => {
    const gone = newTempRoot();
    recordMove(gone, "run_a", null, true);
    expect(clearedPinOf(gone, key)).toEqual({ state: "unknown", run: "run_a" });
    appendRunIndex(entry({ partial: true }), gone);
    expect(clearedPinOf(gone, key)).toEqual({ state: "unknown", run: "run_a" });
  });

  test("when older lines were left out and none read here decides, it is not known", () => {
    const evalsDir = clearedLineage();
    leaveOut(evalsDir);
    expect(clearedPinOf(evalsDir, key)).toEqual({ state: "unknown" });
    // A clear among the lines that were read still decides.
    recordMove(evalsDir, "run_a", null, true);
    expect(clearedPinOf(evalsDir, key).state).toBe("cleared");
  });

  test("a record that cannot be read is not known", () => {
    const evalsDir = newTempRoot();
    mkdirSync(join(evalsDir, BASELINE_MOVES_FILENAME));
    expect(clearedPinOf(evalsDir, key)).toEqual({ state: "unknown" });
  });

  test("an index linked inside the root is read, as the tool reads it", () => {
    const evalsDir = newTempRoot();
    appendRunIndex(entry({ gradersHash: "g1" }), evalsDir);
    renameSync(join(evalsDir, INDEX_FILENAME), join(evalsDir, "rows.jsonl"));
    symlinkSync(join(evalsDir, "rows.jsonl"), join(evalsDir, INDEX_FILENAME));
    recordMove(evalsDir, "run_a", null, true);
    expect(clearedPinOf(evalsDir, key).state).toBe("cleared");
  });

  test.skipIf(process.platform === "win32")(
    "with no record of moves it is none, whatever is at the index",
    () => {
      const evalsDir = newTempRoot();
      expect(Bun.spawnSync(["mkfifo", join(evalsDir, INDEX_FILENAME)]).exitCode).toBe(0);
      expect(clearedPinOf(evalsDir, key)).toEqual({ state: "none" });
      // With a clear on record, a FIFO there is no row, and is answered at once.
      recordMove(evalsDir, "run_a", null, true);
      expect(clearedPinOf(evalsDir, key)).toEqual({ state: "unknown", run: "run_a" });
    },
  );
});

describe("a lineage is held to the newest run on record", () => {
  const key = "shop::smoke";
  const TS = "2026-11-20T10:00:00.000Z";

  /** An evals directory that knows runs a, b and d, and one step per recorded line. */
  function record() {
    const evalsDir = newTempRoot();
    for (const [runId, gradersHash] of [
      ["run_a", "g1"],
      ["run_b", "g1"],
      ["run_d", "g9"],
    ] as const) {
      appendRunIndex(entry({ runId, gradersHash }), evalsDir);
    }
    let n = 0;
    const begin = (from: string | null, to: string | null): (() => void) => {
      n += 1;
      const appended = appendBaselineMove(evalsDir, {
        v: 1,
        ts: new Date(Date.parse(TS) + n).toISOString(),
        lineage: key,
        from,
        to,
        reason: "manual",
        cmd: "EvalBaselinePin",
      });
      if (!appended.ok) throw new Error(appended.reason);
      return () => {
        appendBaselineMoveOutcome(evalsDir, { move: appended.digest, landed: true, ts: TS });
      };
    };
    const held = () => {
      const cleared = clearedPinOf(evalsDir, key);
      return cleared.state === "cleared" ? cleared.pin.runId : cleared.state;
    };
    return { evalsDir, begin, held };
  }

  test("a set and a clear that overlap, in any order, leave it held to the one that began last", () => {
    const orders = [
      ["run_b", "clear", "set", "set ends", "clear ends"],
      ["run_b", "clear", "set", "clear ends", "set ends"],
      ["run_a", "set", "clear", "clear ends", "set ends"],
      ["run_a", "set", "clear", "set ends", "clear ends"],
    ];
    for (const [last, ...order] of orders) {
      const { evalsDir, begin, held } = record();
      const ends = new Map<string, () => void>();
      for (const step of order) {
        if (step === "clear") ends.set("clear ends", begin("run_a", null));
        else if (step === "set") ends.set("set ends", begin(null, "run_b"));
        else ends.get(step)?.();
      }
      expect([order, held()]).toEqual([order, last as string]);
      const other = entry({ runId: "run_c", gradersHash: "g2" });
      const outcome = pinRunStated(other, "t", evalsDir, { clearedPin: "hold" });
      expect(!outcome.ok && outcome.refusal.code).toBe("reanchor");
    }
  });

  test("a pin that followed a hold is what it is held to, until the tool clears that one", () => {
    const { evalsDir, begin, held } = record();
    begin("run_a", null)();
    const pinned = pinRunStated(entry({ runId: "run_d", gradersHash: "g9" }), TS, evalsDir, {
      clearedPin: "replace",
    });
    expect(pinned.ok).toBe(true);
    dropPin(evalsDir, key);
    expect(held()).toBe("run_d");
    expect(clearedPinOf(evalsDir, key)).toMatchObject({ lost: true, pin: { ts: TS } });
    begin("run_d", null)();
    expect(held()).toBe("run_d");
    expect(clearedPinOf(evalsDir, key)).not.toHaveProperty("lost");
  });

  test("clear, set alike, then the pin goes with another writer's change: the set's run holds it", () => {
    const { evalsDir, begin, held } = record();
    begin("run_a", null)();
    const set = begin(null, "run_b");
    const alike = entry({ runId: "run_b", gradersHash: "g1" });
    expect(pinRunStated(alike, TS, evalsDir, { clearedPin: "hold" }).ok).toBe(true);
    set();
    dropPin(evalsDir, key);
    expect(held()).toBe("run_b");
    const before = pinsText(evalsDir);
    for (const clearedPin of ["hold", undefined] as const) {
      const other = entry({ runId: "run_c", gradersHash: "g2" });
      const outcome = pinRunStated(other, TS, evalsDir, { clearedPin } as PinRunOptions);
      expect(!outcome.ok && outcome.refusal.code).toBe("reanchor");
    }
    expect(pinsText(evalsDir)).toBe(before);
  });

  test("what is recorded or pinned on one lineage says nothing about another", () => {
    const { evalsDir, begin, held } = record();
    begin("run_a", null)();
    // Another dataset and another arm of the same one, each cleared and pinned again.
    for (const other of [
      { datasetName: "other" },
      { armId: "fast", routing: "candidate:$fast" as const },
    ]) {
      const run = entry({ runId: "run_z", gradersHash: "g7", ...other });
      const lineage = baselineKeyFor(lineageOfEntry(run));
      expect(clearedPinOf(evalsDir, lineage)).toEqual({ state: "none" });
      appendRunIndex(run, evalsDir);
      recordMove(evalsDir, "run_z", null, true, lineage);
      expect(pinRunStated(run, TS, evalsDir, { clearedPin: "replace" }).ok).toBe(true);
      dropPin(evalsDir, lineage);
      expect(clearedPinOf(evalsDir, lineage)).toMatchObject({ pin: { runId: "run_z" } });
      expect(held()).toBe("run_a");
    }
  });

  test("the cleared pin keeps the time it was made, when the record says it", () => {
    const evalsDir = newTempRoot();
    appendRunIndex(entry({ gradersHash: "g1" }), evalsDir);
    const pinnedAt = "2026-12-01T00:00:00.000Z";
    appendBaselineMove(evalsDir, {
      v: 1,
      ts: TS,
      lineage: key,
      from: "run_a",
      to: null,
      pinnedAt,
      reason: "manual",
      cmd: "EvalBaselinePin",
    });
    expect(clearedPinOf(evalsDir, key)).toMatchObject({ pin: { ts: pinnedAt } });
  });
});

describe("a line of the record that cannot be read", () => {
  const key = "shop::smoke";
  const tear = (evalsDir: string, text = '{"v":1,"ts":"2026-11') =>
    appendFileSync(join(evalsDir, BASELINE_MOVES_FILENAME), text);

  test("a clear recorded after a line that was cut short still holds", () => {
    const evalsDir = newTempRoot();
    appendRunIndex(entry({ gradersHash: "g1" }), evalsDir);
    tear(evalsDir);
    recordMove(evalsDir, "run_a", null, true);
    expect(clearedPinOf(evalsDir, key)).toMatchObject({
      state: "cleared",
      pin: { runId: "run_a" },
    });
  });

  test("newer than the line that decides, it leaves the answer unknown, and the owner's re-anchor still pins", () => {
    for (const text of ["{ not json\n", '{"v":2,"lineage":"shop::smoke"}\n']) {
      for (const landedSet of [false, true]) {
        const evalsDir = clearedLineage();
        appendRunIndex(entry({ runId: "run_b", gradersHash: "g1" }), evalsDir);
        if (landedSet) recordMove(evalsDir, null, "run_b", true);
        tear(evalsDir, text);
        expect(clearedPinOf(evalsDir, key)).toEqual({ state: "unknown" });
        const run = entry({ runId: "run_c", gradersHash: "g1" });
        const held = pinRunStated(run, "t2", evalsDir, { clearedPin: "hold" });
        expect(!held.ok && held.refusal.reason).toContain("could not be read whole");
        const rebaselined = { reason: "reset", cmd: "crewhaus eval --rebaseline" } as const;
        const opts = { clearedPin: "replace", rebaselined, ownerCheck: OWNER } as const;
        expect(pinRunStated(run, "t2", evalsDir, opts).ok).toBe(true);
      }
    }
  });

  test("when nothing decides, a line that cannot be read, or an outcome of a move not read, is unknown", () => {
    const torn = newTempRoot();
    tear(torn, "{ not json\n");
    expect(clearedPinOf(torn, key)).toEqual({ state: "unknown" });
    const orphan = newTempRoot();
    appendBaselineMoveOutcome(orphan, { move: "0".repeat(64), landed: true, ts: "2026-11-20" });
    expect(clearedPinOf(orphan, key)).toEqual({ state: "unknown" });
    // Older than a set that landed, it says nothing about the lineage now.
    appendRunIndex(entry({ runId: "run_b" }), torn);
    recordMove(torn, null, "run_b", true);
    expect(clearedPinOf(torn, key)).toMatchObject({ state: "cleared", pin: { runId: "run_b" } });
  });

  test("a lineage with no other run in an index read whole was never pinned, so nothing holds it", () => {
    const torn = newTempRoot();
    tear(torn, "{ not json\n");
    appendRunIndex(entry({ runId: "run_o", datasetName: "other" }), torn);
    const first = entry({ gradersHash: "g1" });
    appendRunIndex(first, torn);
    expect(clearedPinOf(torn, key, undefined, first.runId)).toEqual({ state: "none" });
    // Its first run is pinned; the next lineage's too, though not one with a run before it.
    expect(pinRunStated(first, "t", torn, { clearedPin: "hold" }).ok).toBe(true);
    expect(clearedPinOf(torn, "shop::other", undefined, "run_p")).toEqual({ state: "unknown" });
    const second = entry({ runId: "run_p", datasetName: "other" });
    const held = pinRunStated(second, "t", torn, { clearedPin: "hold" });
    expect(!held.ok && held.refusal.reason).toBe(
      "baseline-moves.jsonl could not be read whole; re-anchor with `crewhaus eval --rebaseline --reason <code>` (what the tool cleared here is not known)",
    );
    // An index that was not read whole does not say so.
    appendFileSync(join(torn, INDEX_FILENAME), "{ torn\n");
    expect(clearedPinOf(torn, key, undefined, first.runId)).toEqual({ state: "unknown" });
    // Nor does one line of a record whose older lines were left out.
    const cut = newTempRoot();
    appendRunIndex(first, cut);
    recordMove(cut, null, "run_z", true, "shop::other");
    leaveOut(cut);
    expect(clearedPinOf(cut, key, undefined, first.runId)).toEqual({ state: "unknown" });
  });
});

describe("a path that pins by itself holds a cleared lineage", () => {
  const HOLD = { clearedPin: "hold", cmd: "crewhaus eval" } as const;

  test("a run measured differently is refused, and the file is byte-identical", () => {
    const evalsDir = clearedLineage();
    const before = pinsText(evalsDir);
    const run = entry({ runId: "run_b", gradersHash: "g2" });
    // A caller that states no choice is held too.
    for (const opts of [HOLD, { cmd: "x" } as unknown as PinRunOptions]) {
      const outcome = pinRunStated(run, "t2", evalsDir, opts);
      if (outcome.ok) throw new Error("pinned");
      expect(outcome.refusal.code).toBe("reanchor");
      expect(outcome.refusal.reason).toBe(
        `${COMMAND}run run_b was measured differently from run run_a: gradersHash)`,
      );
      expect(pinsText(evalsDir)).toBe(before);
    }
  });

  test("a run measured like the cleared pin, or the cleared run itself, is pinned with no mark", () => {
    for (const runId of ["run_b", "run_a"]) {
      const evalsDir = clearedLineage();
      const outcome = pinRunStated(entry({ runId, gradersHash: "g1" }), "t2", evalsDir, HOLD);
      expect(outcome.ok && [outcome.pin.runId, outcome.pin.rebaselined]).toEqual([
        runId,
        undefined,
      ]);
    }
  });

  test("a run that passed against the held one is pinned with a field on one side only", () => {
    const evalsDir = clearedLineage();
    const run = entry({ runId: "run_b", gradersHash: "g1", pluginsDigest: "p1" });
    // Having passed against another run says nothing.
    for (const passedAgainst of [undefined, "run_z"]) {
      const opts = { ...HOLD, ...(passedAgainst !== undefined ? { passedAgainst } : {}) };
      const refused = pinRunStated(run, "t2", evalsDir, opts);
      expect(!refused.ok && refused.refusal.code).toBe("reanchor");
    }
    const pinned = pinRunStated(run, "t2", evalsDir, { ...HOLD, passedAgainst: "run_a" });
    expect(pinned.ok && [pinned.pin.runId, pinned.pin.rebaselined]).toEqual(["run_b", undefined]);
  });

  test("a protected criterion of the cleared run is compared, whatever pins", () => {
    const evalsDir = clearedLineage({ protectedCriteria: [{ id: "dates", digest: "d1" }] });
    const before = pinsText(evalsDir);
    const outcome = pinRunStated(
      entry({ runId: "run_b", gradersHash: "g1", protectedCriteria: [] }),
      "t2",
      evalsDir,
      HOLD,
    );
    expect(!outcome.ok && outcome.refusal.code).toBe("protected");
    expect(pinsText(evalsDir)).toBe(before);
  });

  test("a re-anchor pins, and names the cleared run", () => {
    const evalsDir = clearedLineage();
    const rebaselined = {
      reason: "instrument-changed",
      cmd: "crewhaus eval --rebaseline",
    } as const;
    const run = entry({ runId: "run_b", gradersHash: "g2" });
    const outcome = pinRunStated(run, "t2", evalsDir, { ...HOLD, rebaselined });
    expect(outcome.ok && outcome.pin.rebaselined).toEqual({ ...rebaselined, from: "run_a" });
    // Whatever run the caller took for the replaced one.
    const other = clearedLineage();
    const again = pinRunStated(run, "t2", other, {
      ...HOLD,
      rebaselined: { ...rebaselined, from: "run_primary" },
    });
    expect(again.ok && again.pin.rebaselined?.from).toBe("run_a");
  });

  test("when what was cleared is not known, every run is refused and the command is named", () => {
    const noRow = newTempRoot();
    recordMove(noRow, "run_a", null, true);
    const cut = clearedLineage();
    leaveOut(cut);
    for (const [evalsDir, reason, from] of [
      [noRow, `${COMMAND}run run_a cannot be read to compare instruments)`, "run_a"],
      [
        cut,
        "baseline-moves.jsonl could not be read whole; re-anchor with `crewhaus eval --rebaseline --reason <code>` (what the tool cleared here is not known)",
        undefined,
      ],
    ] as const) {
      const run = entry({ runId: "run_b", gradersHash: "g1" });
      const outcome = pinRunStated(run, "t2", evalsDir, HOLD);
      expect(!outcome.ok && outcome.refusal).toEqual({ code: "reanchor", reason });
      const rebaselined = { reason: "reset", cmd: "crewhaus eval --rebaseline" } as const;
      const again = pinRunStated(run, "t2", evalsDir, {
        ...HOLD,
        rebaselined,
        ownerCheck: OWNER,
      });
      expect(again.ok && again.pin.rebaselined).toMatchObject({ reason: "reset" });
      expect(again.ok && again.pin.rebaselined?.from).toBe(from as string);
    }
  });
});

describe("a person's pin replaces the pin the tool cleared", () => {
  const REPLACE = {
    clearedPin: "replace",
    cmd: "crewhaus eval-report baseline set",
    receipt: "cmd_1",
    protectedChanges: "from-results",
  } as const;
  const manual = { from: "run_a", reason: "manual", cmd: REPLACE.cmd, receipt: "cmd_1" };

  test("a run measured differently is marked manual, naming the cleared run and the receipt", () => {
    const evalsDir = clearedLineage();
    const run = entry({ runId: "run_b", gradersHash: "g2" });
    const outcome = pinRunStated(run, "t2", evalsDir, REPLACE);
    expect(outcome.ok && outcome.pin.rebaselined).toEqual(manual as never);
    expect(outcome.ok && outcome.instrumentCompared).toBeUndefined();
  });

  test("a run measured alike is pinned with no mark", () => {
    const evalsDir = clearedLineage();
    const run = entry({ runId: "run_b", gradersHash: "g1" });
    const outcome = pinRunStated(run, "t2", evalsDir, REPLACE);
    expect(outcome.ok && outcome.pin.rebaselined).toBeUndefined();
  });

  test("a protected criterion of the cleared run asks the owner", () => {
    const protectedCriteria = [{ id: "dates", digest: "d1" }];
    const evalsDir = clearedLineage({ protectedCriteria });
    const before = pinsText(evalsDir);
    // The same digests, and neither run's results can be read: the owner's to decide.
    const run = entry({ runId: "run_b", gradersHash: "g1", protectedCriteria });
    const refused = pinRunStated(run, "t2", evalsDir, REPLACE);
    expect(!refused.ok && refused.refusal.code).toBe("protected");
    expect(!refused.ok && refused.refusal.reason).toContain("the pinned run run_a");
    expect(pinsText(evalsDir)).toBe(before);
    const allowed = pinRunStated(run, "t2", evalsDir, {
      ...REPLACE,
      ownerCheck: () => ({ ok: true, principal: "prn_o" }),
    });
    expect(allowed.ok && allowed.pin.rebaselined).toMatchObject({
      from: "run_a",
      reason: "manual",
      protectedChange: true,
      by: "prn_o",
    });
  });

  test("a cleared run with no row is still named, and its results are compared", () => {
    const evalsDir = newTempRoot();
    recordMove(evalsDir, "run_a", null, true);
    const results = (runId: string, ids: string[]) => {
      mkdirSync(join(evalsDir, runId), { recursive: true });
      const criteria = [{ id: "dates", digest: "c1", protected: true, graders: [] }];
      writeFileSync(
        join(evalsDir, runId, "results.json"),
        JSON.stringify({
          runId,
          samples: ids.map((sampleId) => ({ sampleId, grades: {} })),
          config: { criteria },
        }),
      );
    };
    results("run_a", ["a", "b"]);
    results("run_b", ["a"]);
    const run = entry({ runId: "run_b", gradersHash: "g1" });
    const refused = pinRunStated(run, "t2", evalsDir, REPLACE);
    expect(!refused.ok && refused.refusal.code).toBe("protected");
    expect(!refused.ok && refused.refusal.reason).toContain("the pinned run run_a");
    results("run_b", ["a", "b"]);
    const pinned = pinRunStated(run, "t2", evalsDir, REPLACE);
    expect(pinned.ok && pinned.pin.rebaselined).toEqual(manual as never);
    // The mark says a person re-anchored, not that the instrument changed.
    expect(pinned.ok && pinned.instrumentCompared).toBe(false);
  });

  test("the cleared run itself, with no row, is pinned with no mark", () => {
    const evalsDir = newTempRoot();
    recordMove(evalsDir, "run_a", null, true);
    const outcome = pinRunStated(entry(), "t2", evalsDir, REPLACE);
    expect(outcome.ok && outcome.pin.rebaselined).toBeUndefined();
  });

  test("when no cleared run is known, the owner pins, and the mark says so and names no run", () => {
    const evalsDir = clearedLineage();
    leaveOut(evalsDir);
    const run = entry({ runId: "run_b", gradersHash: "g2" });
    const outcome = pinRunStated(run, "t2", evalsDir, { ...REPLACE, ownerCheck: OWNER });
    expect(outcome.ok && outcome.pin.runId).toBe("run_b");
    expect(outcome.ok && outcome.pin.rebaselined).toMatchObject({ protectedChange: true });
    expect(outcome.ok && outcome.pin.rebaselined?.from).toBeUndefined();
    expect(outcome.ok && outcome.instrumentCompared).toBe(false);
  });
});

describe("a pin is written only over the one it was decided against", () => {
  const live = (evalsDir: string) => readBaselines(evalsDir)["shop::smoke"]?.runId;

  test("the pin a caller planned on is another by then, or gone: refused, and nothing is written", () => {
    const evalsDir = newTempRoot();
    const other = entry({ runId: "run_p" });
    expect(pinRun(other, "t1", evalsDir).ok).toBe(true);
    const before = pinsText(evalsDir);
    const run = entry({ runId: "run_b" });
    for (const over of [null, { runId: "run_a", ts: "t1" }, { runId: "run_p", ts: "t0" }]) {
      for (const clearedPin of ["hold", "replace"] as const) {
        const outcome = pinRunStated(run, "t2", evalsDir, { clearedPin, over });
        expect(!outcome.ok && outcome.refusal).toMatchObject({
          code: "changed",
          reason: expect.stringContaining("another pin is there now, or none"),
        });
      }
    }
    expect(pinsText(evalsDir)).toBe(before);
    const seen = { runId: "run_p", ts: "t1" };
    expect(pinRunStated(run, "t2", evalsDir, { clearedPin: "hold", over: seen }).ok).toBe(true);
    expect(live(evalsDir)).toBe("run_b");
  });

  test("a pin made while the owner is asked stays", () => {
    const evalsDir = newTempRoot();
    const guarded = entry({ protectedCriteria: [{ id: "dates", digest: "d1" }] });
    expect(pinRun(guarded, "t1", evalsDir).ok).toBe(true);
    const outcome = pinRunStated(entry({ runId: "run_b" }), "t2", evalsDir, {
      clearedPin: "replace",
      ownerCheck: () => {
        setBaseline({ ...guarded, runId: "run_p", ts: "t1" }, evalsDir);
        return { ok: true };
      },
    });
    expect(!outcome.ok && outcome.refusal.code).toBe("changed");
    expect(live(evalsDir)).toBe("run_p");
  });
});

describe("what a baseline protected and nobody can read counts as protected", () => {
  const key = "shop::smoke";
  const NOBODY = () => ({ ok: false, reason: "not the owner" }) as const;
  /** A run's results, with one criterion, protected or not. */
  function results(evalsDir: string, runId: string, isProtected: boolean): void {
    mkdirSync(join(evalsDir, runId), { recursive: true });
    const criteria = [{ id: "dates", digest: "c1", protected: isProtected, graders: [] }];
    writeFileSync(
      join(evalsDir, runId, "results.json"),
      JSON.stringify({ runId, samples: [{ sampleId: "a", grades: {} }], config: { criteria } }),
    );
  }
  /** A cleared lineage whose cleared run has no index row. */
  function noRow(): string {
    const evalsDir = newTempRoot();
    recordMove(evalsDir, "run_a", null, true);
    writeFileSync(join(evalsDir, BASELINES_FILENAME), "{}\n");
    return evalsDir;
  }
  function torn(): string {
    const evalsDir = clearedLineage();
    appendFileSync(join(evalsDir, BASELINE_MOVES_FILENAME), "{ not json\n");
    return evalsDir;
  }
  function newRunGone(): string {
    const evalsDir = noRow();
    results(evalsDir, "run_a", true);
    return evalsDir;
  }

  test("each asks the owner, whatever the caller compared: refused without one, recorded with one", () => {
    for (const [what, made, said] of [
      ["no row and no results", noRow, UNTOLD_BAR],
      ["a record that cannot be read whole", torn, UNTOLD_BAR],
      ["the new run's results gone", newRunGone, "run run_b's results cannot be read"],
    ] as const) {
      for (const compared of [undefined, "from-results", [], ["something else"]] as const) {
        const evalsDir = made();
        expect(clearedPinOf(evalsDir, key).state).toBe("unknown");
        const before = pinsText(evalsDir);
        const run = entry({ runId: "run_b", gradersHash: "g1" });
        const pin = (over: Partial<PinOptions>) =>
          pinRunStated(run, "t2", evalsDir, {
            clearedPin: "replace",
            cmd: "x",
            ...(compared !== undefined ? { protectedChanges: compared } : {}),
            ...over,
          });
        for (const refused of [pin({}), pin({ ownerCheck: NOBODY })]) {
          expect([what, !refused.ok && refused.refusal.code]).toEqual([what, "protected"]);
          expect(!refused.ok && refused.refusal.reason).toContain(said);
        }
        expect(pinsText(evalsDir)).toBe(before);
        const pinned = pin({ ownerCheck: OWNER });
        expect([what, pinned.ok && pinned.pin.rebaselined]).toEqual([
          what,
          expect.objectContaining({ protectedChange: true, by: "prn_o" }),
        ]);
      }
    }
  });

  test("a lineage that never had a pin, and a named run whose results protect nothing, ask nobody", () => {
    const fresh = newTempRoot();
    const plain = noRow();
    results(plain, "run_a", false);
    for (const evalsDir of [fresh, plain, clearedLineage()]) {
      let asked = 0;
      const pinned = pinRunStated(entry({ runId: "run_b", gradersHash: "g1" }), "t2", evalsDir, {
        clearedPin: "replace",
        protectedChanges: "from-results",
        ownerCheck: () => {
          asked += 1;
          return { ok: false, reason: "not the owner" };
        },
      });
      expect([pinned.ok, asked]).toEqual([true, 0]);
    }
  });

  test("the answer names no run it cannot read, and the held run itself changes nothing", () => {
    const evalsDir = noRow();
    const over = untoldPinOf({ state: "unknown", run: "run_a" });
    expect(protectedPinChanges(evalsDir, { runId: "run_b" }, over)).toEqual([UNTOLD_BAR]);
    expect(protectedPinChanges(evalsDir, { runId: "run_a" }, over)).toEqual([]);
    const unnamed = untoldPinOf({ state: "unknown" });
    expect(protectedPinChanges(evalsDir, { runId: "run_b" }, unnamed)).toEqual([UNTOLD_BAR]);
  });
});
