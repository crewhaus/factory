/**
 * Eval health says three things: healthy, regressed, or not measured. "No news"
 * must not read as good news, and a history nobody could read must not read as
 * an empty one.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunIndexEntry, appendRunIndex, pinRun, readBaselines } from "@crewhaus/eval-report";
import {
  CORPUS_CASES,
  runCorpusCase,
  runCorpusEval,
  runCorpusPartial,
  runCorpusResumed,
} from "./__test__/eval-corpus";
import { MAX_JSONL_LINES } from "./constants";
import {
  evalHealth,
  evalHealthyFlag,
  evalRunView,
  evalSampleView,
  evalsView,
  isOptRunId,
} from "./evals";

const TMP_ROOTS: string[] = [];
function harness(): string {
  const dir = mkdtempSync(join(tmpdir(), "hangar-evals-"));
  TMP_ROOTS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

const SPEC = "corpus-harness";
const evalsDirOf = (dir: string): string => join(dir, ".crewhaus", "evals");

const row = (runId: string, passRate: number, ts: string, extra: Partial<RunIndexEntry> = {}) =>
  ({
    runId,
    specName: SPEC,
    specHash: "h",
    datasetName: "smoke",
    datasetHash: "d",
    passRate,
    meanScore: passRate,
    sampleCount: 2,
    ts,
    outDir: "/gone",
    ...extra,
  }) satisfies RunIndexEntry;

/** A pinned baseline at `base`, then a newer run. */
function pinned(latest: RunIndexEntry, base = row("run_base", 0.8, "2026-01-01T00:00:00Z")) {
  const dir = evalsDirOf(harness());
  appendRunIndex(base, dir);
  appendRunIndex(latest, dir);
  const pin = pinRun(base, base.ts, dir, { clearedPin: "replace" });
  if (!pin.ok) throw new Error("the baseline must be pinnable");
  return dir;
}

const NEXT = "2026-01-02T00:00:00Z";

describe("evalHealth", () => {
  test("no runs at all", () => {
    expect(evalHealth(evalsDirOf(harness()), SPEC)).toEqual({
      state: "not_measured",
      note: "no eval runs recorded",
    });
  });

  test("runs, but nothing pinned", () => {
    const dir = evalsDirOf(harness());
    appendRunIndex(row("run_a", 0.5, NEXT), dir);
    expect(evalHealth(dir, SPEC)).toEqual({ state: "not_measured", note: "no baseline pinned" });
  });

  test("a pin whose run is gone from the index", () => {
    const dir = pinned(row("run_a", 0.9, NEXT));
    const other = evalsDirOf(harness());
    appendRunIndex(row("run_a", 0.9, NEXT), other);
    writeFileSync(
      join(other, "baselines.json"),
      JSON.stringify({ [`${SPEC}::smoke`]: readBaselines(dir)[`${SPEC}::smoke`] }),
    );
    expect(evalHealth(other, SPEC)).toEqual({
      state: "not_measured",
      note: "baseline run missing from index",
    });
  });

  test.each([
    [{ partial: true }, "the latest run stopped at its budget"],
    [{ errorCount: 2, measuredCount: 0 }, "every case in the latest run errored"],
    [{ measuredCount: 0 }, "the latest run measured nothing"],
  ])("a latest run that measured nothing (%j)", (columns, note) => {
    // Its passRate of 0 would otherwise read as a regression.
    const dir = pinned(row("run_a", 0, NEXT, columns));
    expect(evalHealth(dir, SPEC)).toEqual({ state: "not_measured", note });
  });

  test("holding the baseline, and falling below it", () => {
    expect(evalHealth(pinned(row("run_a", 0.8, NEXT)), SPEC).state).toBe("healthy");
    const fell = evalHealth(pinned(row("run_a", 0.5, NEXT)), SPEC);
    expect(fell.state).toBe("regressed");
    expect(fell.note).toContain("below baseline");
  });

  test("a resumed baseline counts its newest line, not its oldest", () => {
    // Baseline run lines 0.4 then 0.9, latest 0.6: read raw, 0.6 "holds" 0.4.
    const dir = evalsDirOf(harness());
    const older = row("run_base", 0.4, "2026-01-01T00:00:00Z");
    const resumed = row("run_base", 0.9, "2026-01-01T06:00:00Z");
    appendRunIndex(older, dir);
    appendRunIndex(resumed, dir);
    appendRunIndex(row("run_a", 0.6, NEXT), dir);
    if (!pinRun(resumed, resumed.ts, dir, { clearedPin: "replace" }).ok)
      throw new Error("must pin");
    expect(evalHealth(dir, SPEC).state).toBe("regressed");
  });

  test("an unreadable index names the file and nothing else", () => {
    const dir = evalsDirOf(harness());
    mkdirSync(join(dir, "index.jsonl"), { recursive: true });
    const health = evalHealth(dir, SPEC);
    expect(health.state).toBe("not_measured");
    expect(health.note).toBe(
      "Couldn't read the eval history: .crewhaus/evals/index.jsonl is not readable.",
    );
    expect(health.note).not.toContain(dir);
    expect(health.unreadable).toBe(true);
  });

  test("an index whose text holds no run was not read; a torn last line beside a run is passed over and told of", () => {
    const dir = evalsDirOf(harness());
    appendRunIndex(row("run_a", 0.5, NEXT), dir);
    const index = join(dir, "index.jsonl");
    const whole = readFileSync(index, "utf8");
    const seen = { state: "not_measured", note: "no baseline pinned" } as const;
    for (const cut of [`${whole}{"runId":"ru`, whole + whole.slice(0, -2), `${whole}[]\n\n`]) {
      writeFileSync(index, cut);
      expect(evalHealth(dir, SPEC)).toEqual({ ...seen, unreadable: true });
    }
    // One that a whole row follows hides no newest run.
    writeFileSync(index, `{"runId":"ru\n${whole}`);
    expect(evalHealth(dir, SPEC)).toEqual(seen);
    writeFileSync(index, whole.slice(0, whole.length / 2));
    expect(evalHealth(dir, SPEC)).toMatchObject({ state: "not_measured", unreadable: true });
    writeFileSync(index, "");
    expect(evalHealth(dir, SPEC)).toEqual({ state: "not_measured", note: "no eval runs recorded" });
  });

  test("the verdict is drawn from lines that are runs; a run's last good line stands for it", () => {
    const dir = pinned(row("run_a", 0.9, NEXT));
    const verdict = { state: "healthy", note: "latest 90.0% holds baseline 80.0%" } as const;
    expect(evalHealth(dir, SPEC)).toEqual(verdict);
    for (const datasetName of ["two\nlines", "x".repeat(201)]) {
      appendRunIndex(row("run_a", 0.1, NEXT, { datasetName }), dir);
      appendRunIndex(row("run_b", 0.1, "2026-01-03T00:00:00Z", { datasetName }), dir);
      expect(evalHealth(dir, SPEC)).toEqual(verdict);
    }
    expect(readFileSync(join(dir, "index.jsonl"), "utf8").trim().split("\n")).toHaveLength(6);
  });

  test("an unreadable pin file names itself, with no parser text", () => {
    const dir = evalsDirOf(harness());
    appendRunIndex(row("run_a", 0.5, NEXT), dir);
    for (const text of ["{ not json", ""]) {
      writeFileSync(join(dir, "baselines.json"), text);
      expect(evalHealth(dir, SPEC)).toEqual({
        state: "not_measured",
        note: "Couldn't read the eval history: .crewhaus/evals/baselines.json is not readable.",
        unreadable: true,
      });
    }
  });
});

describe("evalHealthyFlag", () => {
  test("only a measured answer becomes a boolean", () => {
    expect(evalHealthyFlag({ state: "healthy", note: "" })).toBe(true);
    expect(evalHealthyFlag({ state: "regressed", note: "" })).toBe(false);
    expect(evalHealthyFlag({ state: "not_measured", note: "" })).toBeNull();
  });
});

describe("evalsView", () => {
  test("an unreadable history is reported, not read as no evals", () => {
    const dir = harness();
    mkdirSync(join(evalsDirOf(dir), "index.jsonl"), { recursive: true });
    const view = evalsView(dir);
    expect(view.runs).toEqual([]);
    expect(view.unreadable).toContain(".crewhaus/evals/index.jsonl");
    expect(view.unreadable).not.toContain(dir);
  });

  test("a missing history is simply empty", () => {
    expect(evalsView(harness()).unreadable).toBeNull();
  });

  test("a row that cannot be pinned says why; a clean row carries no such field", async () => {
    const dir = harness();
    await runCorpusCase(dir, "all-errored", { runId: "run_00000000000000e1" });
    await runCorpusCase(dir, "pass", { runId: "run_00000000000000e2" });
    const byId = new Map(evalsView(dir).runs.map((r) => [r.runId, r]));
    expect(byId.get("run_00000000000000e1")?.pinRefusal).toBe(
      "Every case errored, so it can't be a baseline.",
    );
    expect(byId.get("run_00000000000000e2")).not.toHaveProperty("pinRefusal");
  }, 20_000); // loads the whole eval runner

  test("the console's reason is plain words, whatever a tool is told", async () => {
    const dir = harness();
    await runCorpusPartial(dir, { runId: "run_00000000000000e3" });
    await runCorpusCase(dir, "zero-measured", { runId: "run_00000000000000e4" });
    const byId = new Map(evalsView(dir).runs.map((r) => [r.runId, r]));
    expect(byId.get("run_00000000000000e3")?.pinRefusal).toBe(
      "Stopped at its budget, so it can't be a baseline.",
    );
    expect(byId.get("run_00000000000000e4")?.pinRefusal).toBe(
      "No case got a verdict, so it can't be a baseline.",
    );
    for (const run of evalsView(dir).runs) {
      expect(run.pinRefusal).not.toContain(run.runId);
      expect(run.pinRefusal).not.toContain("budget-aborted");
    }
  }, 20_000); // loads the whole eval runner
});

describe("evalRunView reads what the runner wrote", () => {
  test.each(Object.keys(CORPUS_CASES) as Array<keyof typeof CORPUS_CASES>)(
    "%s",
    async (name) => {
      const dir = harness();
      const runId = "run_00000000000000c1";
      const { summary, row: index } = await runCorpusCase(dir, name, { runId });
      const view = evalRunView(dir, runId);
      expect(view?.stats.passRate).toBe(summary.aggregates.passRate);
      expect(view?.stats.sampleCount).toBe(summary.samples.length);
      expect(view?.stats.errorCount).toBe(index.errorCount ?? 0);
      expect(view?.stats.measuredCount).toBe(index.measuredCount ?? summary.samples.length);
      expect(view?.rows.map((r) => r.sampleId)).toEqual(Object.keys(CORPUS_CASES[name]));
      // Every row links to a directory on disk, a repeat run's trials aside.
      for (const r of view?.rows ?? []) expect(view?.sampleIds).toContain(r.dir as string);
      expect(view?.rows.every((r) => r.verdict !== "unknown")).toBe(true);
    },
    20_000,
  );

  test("a resumed run reads as its newest self", async () => {
    const dir = harness();
    const runId = "run_00000000000000c2";
    const { second } = await runCorpusResumed(dir, { runId });
    const view = evalRunView(dir, runId);
    expect(view?.stats.passRate).toBe(second.summary.aggregates.passRate);
    expect(view?.rows.map((r) => r.verdict)).toEqual(["pass", "pass"]);
  }, 20_000);

  test("a sample id that needed sanitizing joins to its directory", async () => {
    const dir = harness();
    const runId = "run_00000000000000c3";
    await runCorpusCase(dir, "sanitized", { runId });
    expect(evalRunView(dir, runId)?.rows[0]).toMatchObject({ sampleId: "a/b", dir: "a_b" });
  }, 20_000);

  test("a canary reads as one, and is not measured", async () => {
    const dir = harness();
    const runId = "run_00000000000000c4";
    await runCorpusEval(dir, { s1: "pass" }, { runId, canaries: { c1: "pass" } });
    const view = evalRunView(dir, runId);
    expect(view?.rows.find((r) => r.sampleId === "c1")?.verdict).toBe("canary");
    expect(view?.stats.measuredCount).toBe(1);
  }, 20_000);

  test("a partial run says so, though its results file records an object", async () => {
    const dir = harness();
    const runId = "run_00000000000000c5";
    await runCorpusPartial(dir, { runId });
    expect(evalRunView(dir, runId)?.stats.partial).toBe(true);
  }, 20_000);

  test("cost is the index row's, and an unpriced run's is null", async () => {
    const dir = harness();
    const runId = "run_00000000000000c6";
    await runCorpusCase(dir, "pass", { runId });
    expect(evalRunView(dir, runId)?.stats.costUsd).toBeNull();
  }, 20_000);
});

test("optimizer ids are the minted shape, and only that", () => {
  expect(isOptRunId(`opt_${Date.now().toString(16)}`)).toBe(true);
  expect(isOptRunId("run_00000000000000aa")).toBe(false);
  expect(isOptRunId("opt_")).toBe(false);
  expect(isOptRunId("opt_XYZ")).toBe(false);
  expect(isOptRunId(`opt_${"a".repeat(33)}`)).toBe(false);
});

describe("a sample's page and its run's table say the same thing", () => {
  const RUN = "run_00000000000000f1";

  test("for every verdict, read from what the runner really wrote", async () => {
    const dir = harness();
    await runCorpusEval(
      dir,
      { good: "pass", bad: "fail", broken: "error", unsure: "abstain" },
      { runId: RUN, canaries: { planted: "pass" } },
    );
    const rows = evalRunView(dir, RUN, { content: true })?.rows ?? [];
    expect(rows.map((r) => [r.sampleId, r.verdict]).sort()).toEqual([
      ["bad", "fail"],
      ["broken", "error"],
      ["good", "pass"],
      ["planted", "canary"],
      ["unsure", "abstained"],
    ]);
    for (const row of rows) {
      const view = evalSampleView(dir, RUN, row.dir as string);
      expect(view?.verdict).toBe(row.verdict);
      expect(view?.note).toBe(row.note);
    }
    expect(rows.filter((r) => r.note !== "").length).toBeGreaterThan(0);
    expect(evalRunView(dir, RUN, { content: true })?.withheld).toBeNull();
    // Without content access the run says the same of each case, and that its notes are left out.
    const figures = evalRunView(dir, RUN);
    expect(figures?.rows).toEqual(rows.map((r) => ({ ...r, note: "" })));
    expect(figures?.withheld?.needs).toBe("h.read.content");
  }, 20_000); // loads the whole eval runner

  test("a crash says so, though its grades.json reads as a plain failure", async () => {
    const dir = harness();
    await runCorpusCase(dir, "all-errored", { runId: RUN });
    const view = evalSampleView(dir, RUN, "s1");
    expect((view?.grades as { overall: { passed: boolean } }).overall.passed).toBe(false);
    expect(view?.verdict).toBe("error");
    expect(view?.note).toContain("invoker failed on s1");
  }, 20_000); // loads the whole eval runner

  test("a torn results file falls back to the sample's own record of a crash", async () => {
    const dir = harness();
    await runCorpusCase(dir, "all-errored", { runId: RUN });
    writeFileSync(join(evalsDirOf(dir), RUN, "results.json"), "{ torn");
    const view = evalSampleView(dir, RUN, "s1");
    expect(view?.verdict).toBe("error");
    expect(view?.note).toContain("invoker failed on s1");
  }, 20_000); // loads the whole eval runner

  test("a sample serves its trace events, capped and saying so", async () => {
    const dir = harness();
    await runCorpusEval(dir, { s1: "pass" }, { runId: RUN });
    const sample = join(evalsDirOf(dir), RUN, "s1");
    writeFileSync(join(sample, "events.jsonl"), `${JSON.stringify({ kind: "turn_start" })}\n`);
    const one = evalSampleView(dir, RUN, "s1");
    expect(one?.events).toEqual([{ kind: "turn_start" }]);
    expect(one?.eventsTruncated).toBe(false);
    const lines = Array.from({ length: MAX_JSONL_LINES + 5 }, (_, i) =>
      JSON.stringify({ kind: "turn_end", turn: i }),
    );
    writeFileSync(join(sample, "events.jsonl"), `${lines.join("\n")}\n`);
    const many = evalSampleView(dir, RUN, "s1");
    expect(many?.events).toHaveLength(MAX_JSONL_LINES);
    expect(many?.eventsTruncated).toBe(true);
  }, 20_000); // loads the whole eval runner

  test("with nothing recorded about it, a sample claims no verdict", async () => {
    const dir = harness();
    await runCorpusEval(dir, { s1: "fail" }, { runId: RUN });
    writeFileSync(join(evalsDirOf(dir), RUN, "results.json"), "{ torn");
    const view = evalSampleView(dir, RUN, "s1");
    expect(view?.verdict).toBeNull();
    expect(typeof view?.note).toBe("string");
  }, 20_000); // loads the whole eval runner
});

describe("the criterion behind each of a case's checks", () => {
  const RUN = "run_00000000000000f2";
  /** One titled criterion, one without a title that observes, and a check no criterion binds. */
  const CHECKS = `graders:
  - name: exact
    type: exact_match
  - name: cites
    type: regex
    pattern: "yes"
  - name: loose
    type: regex
    pattern: "."
criteria:
  - id: answers-exact
    title: Answers match
    measured_by: [exact]
  - id: cites-source
    mode: observe
    measured_by: [cites]
`;
  const checksFile = (dir: string): string => join(dir, "eval", "graders.yaml");
  /** A harness whose one case failed, graded by {@link CHECKS} through the real runner. */
  async function graded(opts: { readonly recorded?: boolean } = {}): Promise<string> {
    const dir = harness();
    mkdirSync(join(dir, "eval"));
    writeFileSync(checksFile(dir), CHECKS);
    await runCorpusEval(
      dir,
      { s1: "fail" },
      { runId: RUN, ...(opts.recorded === false ? {} : { graders: CHECKS }) },
    );
    return dir;
  }
  const criteriaOf = (dir: string) =>
    evalSampleView(dir, RUN, "s1", { mayEditCriteria: true })?.criteria;
  const NOT_TOLD = "so Home can't say which criterion each one measured.";
  /** No binding, nothing to change, and a reason that names no path and quotes no parser. */
  const untold = (state: string, note: string) => ({ state, note, mayEdit: false, bindings: [] });

  test("is told from the checks as they are now, when they are the run's", async () => {
    const dir = await graded();
    expect(criteriaOf(dir)).toEqual({
      state: "current",
      note: "",
      mayEdit: true,
      bindings: [
        { grader: "exact", id: "answers-exact", title: "Answers match" },
        { grader: "cites", id: "cites-source", title: "cites-source" },
      ],
    });
    expect(evalSampleView(dir, RUN, "s1")?.criteria.mayEdit).toBe(false);
    // Naming a plain criterion again measures nothing else, so it is still told, as it reads now.
    writeFileSync(checksFile(dir), CHECKS.replace("title: Answers match", "title: Exact answers"));
    expect(criteriaOf(dir)?.bindings[0]?.title).toBe("Exact answers");
  }, 20_000); // loads the whole eval runner

  test("is not told once the checks measure something else", async () => {
    const dir = await graded();
    writeFileSync(checksFile(dir), CHECKS.replace("    mode: observe\n", ""));
    expect(criteriaOf(dir)).toEqual(
      untold(
        "changed",
        `The checks changed since this run, ${NOT_TOLD} Run the checks again to see.`,
      ),
    );
  }, 20_000); // loads the whole eval runner

  test("is not told for a run that did not record which checks it used", async () => {
    const dir = await graded({ recorded: false });
    expect(criteriaOf(dir)).toEqual(
      untold(
        "unrecorded",
        `This run didn't record which version of the checks it used, ${NOT_TOLD}`,
      ),
    );
  }, 20_000); // loads the whole eval runner

  test("is not told when the checks can't be read: gone, not parsing, or no regular file", async () => {
    const dir = await graded();
    const unreadable = untold("unreadable", `Couldn't read the checks, ${NOT_TOLD}`);
    writeFileSync(checksFile(dir), "graders: [");
    expect(criteriaOf(dir)).toEqual(unreadable);
    rmSync(checksFile(dir));
    expect(criteriaOf(dir)).toEqual(unreadable);
    if (process.platform !== "win32") {
      // Nothing ever writes to it: a read that waited for a writer would never return.
      const made = Bun.spawnSync(["mkfifo", checksFile(dir)]);
      expect(made.exitCode).toBe(0);
      expect(criteriaOf(dir)).toEqual(unreadable);
    }
  }, 20_000); // loads the whole eval runner

  test("is not told when the run's own results can't be read", async () => {
    const dir = await graded();
    writeFileSync(join(evalsDirOf(dir), RUN, "results.json"), "{ torn");
    expect(criteriaOf(dir)).toEqual(
      untold("unreadable", `Couldn't read this run's results, ${NOT_TOLD}`),
    );
  }, 20_000); // loads the whole eval runner
});
