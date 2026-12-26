/**
 * The Quality fixture, read back only through the real readers: the history index the
 * header and the trends read, each run's results, the checks file, the proof bundle and
 * the file times staleness is decided by. And the older planter, byte for byte.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gradersConfigHash, parseGradersConfig } from "@crewhaus/eval-grader";
import { readRunIndexLatest } from "@crewhaus/eval-report";
import { sampleArtifactDirName } from "@crewhaus/eval-runner";
import { bundleHash, createBundleStore, proofsRoot } from "@crewhaus/provability";
import {
  PLANTED_CRITERIA,
  PLANTED_FAILURE_RATIONALE,
  PLANTED_OBSERVING_CASES,
  plantEvalResults,
  plantQuality,
} from "../journeys/planted-evals";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const SESSION = "sess_0123456789abcdef";
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A harness folder with a spec, as the fleet seed leaves one. */
function harness(): { dir: string; specName: string; target: string } {
  const dir = mkdtempSync(join(tmpdir(), "hangar-e2e-quality-"));
  dirs.push(dir);
  writeFileSync(join(dir, "crewhaus.yaml"), "name: fleet-cli\ntarget: cli\n");
  return { dir, specName: "fleet-cli", target: "cli" };
}

type Summary = {
  samples: Array<{ sampleId: string; grades: { overall: { rationale: string } } }>;
};

const results = (dir: string, run: string): Summary =>
  JSON.parse(readFileSync(join(dir, ".crewhaus", "evals", run, "results.json"), "utf8"));

describe("plantQuality", () => {
  test("two runs of one lineage, the newer one's counts as the header reads them", async () => {
    const h = harness();
    const planted = await plantQuality(h, { seed: "q", now: NOW });
    const index = readRunIndexLatest(join(h.dir, ".crewhaus", "evals"));
    expect(index.map((e) => e.runId)).toEqual([planted.olderRun, planted.newerRun]);
    const [older, newer] = index;
    expect(newer?.datasetName).toBe("smoke");
    expect(newer?.sampleCount).toBe(PLANTED_OBSERVING_CASES + 2);
    expect(newer?.measuredCount).toBe(2);
    expect(newer?.observingCount).toBe(PLANTED_OBSERVING_CASES);
    // What `crewhaus eval` records for the checks file as it is planted.
    const checks = readFileSync(join(h.dir, "eval", "graders.yaml"), "utf8");
    expect(newer?.gradersHash).toBe(gradersConfigHash(parseGradersConfig(checks).config));
    expect(newer?.passRate).toBe(0.5);
    expect(newer?.gradersHash).not.toBe(older?.gradersHash);
    expect(newer?.datasetHash).toBe(older?.datasetHash);
    // The header's "1 failed": passed is round(passRate × measured).
    expect(Math.round((newer?.passRate ?? 0) * (newer?.measuredCount ?? 0))).toBe(1);
    // The older run measured every case, so its row says nothing of it.
    expect(older?.measuredCount).toBeUndefined();
    expect(Date.parse(older?.ts ?? "")).toBeLessThan(Date.parse(newer?.ts ?? ""));
    expect(Date.parse(newer?.ts ?? "")).toBeLessThan(NOW);
  });

  test("each run's results round-trip, the failing case carrying its reason", async () => {
    const h = harness();
    const planted = await plantQuality(h, { seed: "q", now: NOW });
    const newer = results(h.dir, planted.newerRun);
    expect(newer.samples.map((s) => s.sampleId)).toEqual([
      planted.passingCase,
      planted.failingCase,
      ...planted.observingCases,
    ]);
    const failing = newer.samples.find((s) => s.sampleId === planted.failingCase);
    expect(failing?.grades.overall.rationale).toBe(PLANTED_FAILURE_RATIONALE);
    expect(results(h.dir, planted.olderRun).samples).toHaveLength(2);
  });

  test("each case of the newer run has its own folder, as the runner writes one; the older run's have none", async () => {
    const h = harness();
    const planted = await plantQuality(h, { seed: "q", now: NOW });
    const runDir = (run: string): string => join(h.dir, ".crewhaus", "evals", run);
    const newer = results(h.dir, planted.newerRun);
    for (const sample of newer.samples) {
      const dir = join(runDir(planted.newerRun), sampleArtifactDirName(sample.sampleId));
      expect(readdirSync(dir).sort()).toEqual(["grades.json", "meta.json", "transcript.jsonl"]);
      const read = (file: string): string => readFileSync(join(dir, file), "utf8");
      expect(JSON.parse(read("grades.json"))).toEqual(sample.grades);
      expect(JSON.parse(read("meta.json"))).toMatchObject({ sampleId: sample.sampleId, turns: 1 });
      const lines = read("transcript.jsonl").trimEnd().split("\n");
      expect(lines.map((line) => (JSON.parse(line) as { kind: string }).kind)).toEqual([
        "user_message",
        "assistant_message",
      ]);
    }
    expect(readdirSync(runDir(planted.newerRun))).toHaveLength(newer.samples.length + 1);
    expect(readdirSync(runDir(planted.olderRun))).toEqual(["results.json"]);
  });

  test("the checks file parses with exactly one observing and one protected criterion", async () => {
    const h = harness();
    await plantQuality(h, { seed: "q", now: NOW });
    const { config } = parseGradersConfig(
      readFileSync(join(h.dir, "eval", "graders.yaml"), "utf8"),
    );
    const criteria = config.criteria ?? [];
    expect(criteria.map((c) => c.id)).toEqual(Object.values(PLANTED_CRITERIA));
    expect(criteria.filter((c) => c.mode === "observe").map((c) => c.id)).toEqual([
      PLANTED_CRITERIA.observing,
    ]);
    expect(criteria.filter((c) => c.protected === true).map((c) => c.id)).toEqual([
      PLANTED_CRITERIA.protected,
    ]);
  });

  test("the spec and the checks file were saved before the newer run: fresh at rest", async () => {
    const h = harness();
    const planted = await plantQuality(h, { seed: "q", now: NOW });
    const ran = Date.parse(planted.newerTs);
    for (const file of [join(h.dir, "crewhaus.yaml"), join(h.dir, "eval", "graders.yaml")]) {
      expect(statSync(file).mtimeMs).toBeLessThan(ran);
    }
  });

  test("with proof, a standing bundle covers every rung and its hash verifies", async () => {
    const h = harness();
    const planted = await plantQuality(h, { seed: "q", now: NOW, proof: { sessionId: SESSION } });
    const bundle = await createBundleStore({ rootDir: proofsRoot(h.dir, h.specName) }).get(
      SESSION,
      1,
    );
    if (bundle === undefined) throw new Error("no bundle was stored");
    expect(bundle.bundleHash).toBe(bundleHash(bundle));
    expect(new Set(bundle.claims.map((c) => c.best))).toEqual(
      new Set(["cited", "grounded", "checked", "proven", "none"]),
    );
    expect(bundle.claims.map((c) => c.text)).toEqual(planted.claims.map((c) => c.text));
    const assumed = bundle.claims.flatMap((c) => c.bindings.flatMap((b) => b.assumptions ?? []));
    expect(assumed).toHaveLength(1);
    expect(planted.bundlePath).toContain(join(".crewhaus", "proofs", h.specName, SESSION));
  });

  test("without proof, nothing is written under the proofs folder", async () => {
    const h = harness();
    const planted = await plantQuality(h, { seed: "q", now: NOW });
    expect(planted.claims).toEqual([]);
    expect(planted.bundlePath).toBeNull();
    expect(() => statSync(join(h.dir, ".crewhaus", "proofs"))).toThrow();
  });

  test("the same seed plants the same ids; another seed, others", async () => {
    const a = await plantQuality(harness(), { seed: "q", now: NOW });
    const b = await plantQuality(harness(), { seed: "q", now: NOW });
    const c = await plantQuality(harness(), { seed: "r", now: NOW });
    expect(b.newerRun).toBe(a.newerRun);
    expect(b.failingCase).toBe(a.failingCase);
    expect(c.newerRun).not.toBe(a.newerRun);
  });
});

describe("plantEvalResults", () => {
  test("writes the same results as it always has, into the index's newest run", () => {
    const h = harness();
    const evals = join(h.dir, ".crewhaus", "evals");
    mkdirSync(evals, { recursive: true });
    writeFileSync(
      join(evals, "index.jsonl"),
      `${JSON.stringify({ runId: "run_00000000000000aa" })}\n${JSON.stringify({ runId: "run_00000000000000bb" })}\n`,
    );
    expect(plantEvalResults(h.dir)).toBe("run_00000000000000bb");
    const bytes = readFileSync(join(evals, "run_00000000000000bb", "results.json"));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(PLANT_EVAL_RESULTS_DIGEST);
  });
});

/** The digest of what `plantEvalResults` writes for the index above. */
const PLANT_EVAL_RESULTS_DIGEST =
  "3efe25174043c28844b63866c9360dea9739838fcdd7ec35e79d71ad09b0dbc9";
