/** One evaluation run's results, written beside the seeded eval history, for the export and link journeys. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gradersConfigHash, parseGradersConfig } from "@crewhaus/eval-grader";
import { recordEvalRun } from "@crewhaus/eval-report";
import {
  type EvalRunSummary,
  type SampleResult,
  aggregate,
  sampleArtifactDirName,
} from "@crewhaus/eval-runner";
import {
  type ProofBundle,
  type ProofClaim,
  type Rung,
  bundleHash,
  createBundleStore,
  proofsRoot,
} from "@crewhaus/provability";

/** What the planted run's one row carries, to find it in an export. */
export const PLANTED_EVAL = {
  sampleId: "planted-sample",
  grader: "exact-match",
  rationale: "matched",
};

/**
 * Write `results.json` for the seeded history's newest run and answer its id: the run
 * Quality › Results lists first. Throws when the seed wrote no history.
 */
export function plantEvalResults(harnessDir: string): string {
  const evals = join(harnessDir, ".crewhaus", "evals");
  const ids = readFileSync(join(evals, "index.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => (JSON.parse(line) as { runId?: string }).runId)
    .filter((id): id is string => typeof id === "string" && /^run_[0-9a-f]{16}$/.test(id));
  const runId = ids.at(-1);
  if (runId === undefined) throw new Error("the seed wrote no eval history");
  mkdirSync(join(evals, runId), { recursive: true });
  const summary = {
    runId,
    startedAt: "2026-11-18T00:00:00.000Z",
    endedAt: "2026-11-18T00:01:00.000Z",
    config: { specHash: "h", datasetName: "smoke", model: "test/model" },
    samples: [
      {
        sampleId: PLANTED_EVAL.sampleId,
        startedAt: "2026-11-18T00:00:01.000Z",
        endedAt: "2026-11-18T00:00:02.000Z",
        latencyMs: 1000,
        grades: {
          overall: { passed: true, score: 1, rationale: PLANTED_EVAL.rationale },
          perGrader: [
            {
              name: PLANTED_EVAL.grader,
              passed: true,
              score: 1,
              rationale: PLANTED_EVAL.rationale,
            },
          ],
        },
      },
    ],
  };
  writeFileSync(join(evals, runId, "results.json"), `${JSON.stringify(summary)}\n`);
  return runId;
}

// ---------------------------------------------------------------------------
// The Quality section's fixture: criteria, two runs of one lineage and a proof bundle
// ---------------------------------------------------------------------------

/** The graders the planted checks file declares: deterministic, so nothing spends. */
export const PLANTED_GRADERS = {
  exact: "exact-answer",
  cites: "cites-a-source",
  format: "plain-format",
} as const;

/** The planted criteria: one enforced, one observing, one protected. */
export const PLANTED_CRITERIA = {
  enforced: "answers-exact",
  observing: "cites-source",
  protected: "keeps-format",
} as const;

/**
 * One long word, as a person's own text may hold: it has to wrap at any width. No hyphen or
 * slash in it, which would offer a place to break, and no run the masker takes for a secret.
 */
const LONG_WORD = "max_rows_per_export_in_the_current_release_and_every_one_after_it";

/** The planted criteria's titles, as every screen that names a criterion shows them. */
export const PLANTED_TITLES = {
  enforced: `Answers match ${LONG_WORD}`,
  observing: "Answers cite a source",
  protected: "Answers are plain text",
} as const satisfies Readonly<Record<keyof typeof PLANTED_CRITERIA, string>>;

/** How many cases of the newer run only the observing criterion's grader graded. */
export const PLANTED_OBSERVING_CASES = 2;

/** The failing case's rationale, on its grade and on its overall grade. */
export const PLANTED_FAILURE_RATIONALE = `expected 10000 rows by ${LONG_WORD}, answered 1000 rows`;

/**
 * What the Quality header reads for the planted harness, in the fixed copy of
 * `packages/hangar-ui/assets/js/views/quality-models.js` (`overviewModel`, `runWords`,
 * `QUALITY_COPY.saved`).
 */
export const PLANTED_HEADER = {
  criteria: "3 criteria · 1 protected · 1 observing",
  criteriaEnforced: "3 criteria · 1 protected · 0 observing",
  latest: `1 of ${PLANTED_OBSERVING_CASES + 2} passed · 1 failed`,
  saved: "Saved. Runs checked from now on use these criteria.",
  staleLine: /^Stale: the spec/,
} as const;

/**
 * Each proof rung's word and the fixed line that says what it does not show, in the
 * fixed copy of `packages/hangar-ui/assets/js/views/quality-models.js` (`RUNG_WORDS`).
 */
export const RUNG_LIMITATIONS = {
  cited: ["Cited", "A source match doesn't make a claim true."],
  grounded: ["Grounded", "A source match doesn't make a claim true."],
  checked: ["Checked", "A replayed computation doesn't show the right inputs were chosen."],
  proven: ["Proven", "A proof depends on its statement and assumptions."],
  none: ["Not grounded", "No evidence met a rung for this claim."],
} as const satisfies Readonly<Record<Rung, readonly [string, string]>>;

/** The one assumption the proven claim's proof rests on. */
export const PLANTED_ASSUMPTION = "the export limit is read from the current release";

/** The ids and words the Quality journeys read. Later fixtures add their own fields. */
export type PlantedQuality = {
  /** The lineage's older run, measured by other checks. */
  readonly olderRun: string;
  /**
   * The lineage's newest run, measured by the checks file as it is planted: one pass, one
   * failure, and the observing cases, each case with its own recorded files.
   */
  readonly newerRun: string;
  readonly newerTs: string;
  readonly passingCase: string;
  readonly failingCase: string;
  readonly failingRationale: string;
  readonly observingCases: readonly string[];
  readonly criteria: typeof PLANTED_CRITERIA;
  /** The planted bundle's claims, in order, with their rungs; empty without `proof`. */
  readonly claims: ReadonlyArray<{
    readonly text: string;
    readonly rung: Rung;
    readonly assumption?: string;
  }>;
  /** The planted bundle's path; `null` without `proof`. */
  readonly bundlePath: string | null;
};

/** The planted checks file. Criteria, not ids, decide what each case's verdict means. */
export function plantedGradersYaml(): string {
  return [
    "graders:",
    `  - name: ${PLANTED_GRADERS.exact}`,
    "    type: exact_match",
    "    trim: true",
    `  - name: ${PLANTED_GRADERS.cites}`,
    "    type: regex",
    '    pattern: "\\\\[[0-9]+\\\\]"',
    `  - name: ${PLANTED_GRADERS.format}`,
    "    type: regex",
    '    pattern: "^[^#]"',
    "criteria:",
    `  - id: ${PLANTED_CRITERIA.enforced}`,
    `    title: ${PLANTED_TITLES.enforced}`,
    `    measured_by: [${PLANTED_GRADERS.exact}]`,
    `  - id: ${PLANTED_CRITERIA.observing}`,
    `    title: ${PLANTED_TITLES.observing}`,
    "    mode: observe",
    `    measured_by: [${PLANTED_GRADERS.cites}]`,
    `  - id: ${PLANTED_CRITERIA.protected}`,
    `    title: ${PLANTED_TITLES.protected}`,
    "    protected: true",
    `    measured_by: [${PLANTED_GRADERS.format}]`,
    "",
  ].join("\n");
}

const plantHex = (seed: string, ...parts: readonly string[]): string =>
  createHash("sha256")
    .update([seed, ...parts].join("\0"))
    .digest("hex")
    .slice(0, 16);

type Grade = { name: string } & SampleResult["grades"]["overall"];

/** One case's record, as the runner writes it, graded by `grades`. */
function sampleOf(
  id: string,
  at: number,
  output: string,
  overall: SampleResult["grades"]["overall"],
  grades: readonly Grade[],
): SampleResult {
  return {
    sampleId: id,
    sessionId: "",
    startedAt: new Date(at).toISOString(),
    endedAt: new Date(at + 1_000).toISOString(),
    latencyMs: 1_000,
    turns: 1,
    tokens: { input: 10, output: 5 },
    model: "claude-opus-5",
    agentOutput: output,
    grades: { overall, perGrader: [...grades] },
  };
}

/** One run's summary, its aggregates from the runner's own `aggregate`. */
function summaryOf(
  runId: string,
  startedAt: number,
  endedAt: number,
  gradersHash: string,
  outDir: string,
  samples: readonly SampleResult[],
): EvalRunSummary {
  return {
    runId,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    samples,
    aggregates: aggregate(samples),
    config: {
      specHash: "h",
      datasetName: "smoke",
      datasetHash: "d",
      gradersHash,
      graderNames: Object.values(PLANTED_GRADERS),
      model: "claude-opus-5",
      concurrency: 1,
    },
    outDir,
  };
}

/** Write a run's `results.json` and record it in the history index. */
function recordRun(harness: { dir: string; specName: string }, summary: EvalRunSummary): void {
  const evalsDir = join(harness.dir, ".crewhaus", "evals");
  mkdirSync(summary.outDir, { recursive: true });
  writeFileSync(join(summary.outDir, "results.json"), `${JSON.stringify(summary, null, 2)}\n`);
  recordEvalRun(summary, {
    specName: harness.specName,
    datasetHash: "d",
    outDir: summary.outDir,
    evalsDir,
  });
}

/** Write each case's own folder beside a run's results, as the runner leaves one. */
function plantCaseFolders(summary: EvalRunSummary): void {
  for (const sample of summary.samples) {
    const dir = join(summary.outDir, sampleArtifactDirName(sample.sampleId));
    mkdirSync(dir, { recursive: true });
    const { sampleId, sessionId, startedAt, endedAt, latencyMs, turns, tokens, model } = sample;
    const meta = { sampleId, sessionId, startedAt, endedAt, latencyMs, turns, tokens, model };
    const transcript = [
      { version: 1, kind: "user_message", payload: { content: "How many rows can I export?" } },
      {
        version: 1,
        kind: "assistant_message",
        payload: { content: [{ type: "text", text: sample.agentOutput }] },
      },
    ];
    writeFileSync(join(dir, "grades.json"), JSON.stringify(sample.grades, null, 2));
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
    writeFileSync(
      join(dir, "transcript.jsonl"),
      transcript.map((event) => `${JSON.stringify(event)}\n`).join(""),
    );
  }
}

/** The planted bundle's claims: one per rung, and one whose proof rests on an assumption. */
function plantedClaims(): PlantedQuality["claims"] {
  return [
    { text: "Exports hold up to ten thousand rows.", rung: "cited" },
    { text: "Imported dates keep the time zone they were written in.", rung: "grounded" },
    { text: "The weekly import read 412 rows.", rung: "checked" },
    {
      text: "No export can hold more rows than the limit.",
      rung: "proven",
      assumption: PLANTED_ASSUMPTION,
    },
    { text: "Most people export on Mondays.", rung: "none" },
  ];
}

/** A claim as provability records it, bound to one piece of evidence. */
function claimOf(claim: PlantedQuality["claims"][number], index: number): ProofClaim {
  const kind =
    claim.rung === "checked" ? "execution" : claim.rung === "proven" ? "formal" : "source";
  const met = claim.rung !== "none";
  return {
    index,
    text: claim.text,
    status: met ? "met" : "unmet",
    best: claim.rung,
    bindings: [
      {
        ref: `[${index + 1}]`,
        kind,
        rung: claim.rung,
        ok: met,
        ...(met ? {} : { reason: "below_floor" as const }),
        origin: `docs/limits-${index + 1}.md`,
        excerpt: claim.text,
        ...(claim.assumption !== undefined ? { assumptions: [claim.assumption] } : {}),
      },
    ],
  };
}

/** A standing bundle for one answer, its hash the store's own. */
function bundleOf(claims: PlantedQuality["claims"], createdAt: string): ProofBundle {
  const recorded = claims.map(claimOf);
  const met = recorded.filter((c) => c.status === "met").length;
  const body: Omit<ProofBundle, "bundleHash"> = {
    version: 1,
    level: "cited",
    verdict: "fail",
    score: met / recorded.length,
    threshold: 1,
    achieved: "none",
    claims: recorded,
    claimCount: recorded.length,
    met,
    unmet: recorded.length - met,
    assumptions: 0,
    hypotheses: 1,
    sources: recorded.length,
    judgeWaived: 0,
    retryIndex: 0,
    createdAt,
  };
  return { ...body, bundleHash: bundleHash(body) };
}

/**
 * Plant the Quality section's fixture into a seeded harness: a checks file with three
 * criteria (one observing, one protected), two runs of one lineage measured by
 * different checks (the newer by that file, so the trend breaks before it), the newer
 * run's cases each in their own folder, and, with `proof`, a proof bundle for that
 * session's first answer. Every id comes from `seed`; every record
 * goes through its real writer except the checks file, which a person writes. The
 * spec and the checks file are dated a minute before the newer run, so it starts fresh.
 *
 * Never call {@link plantEvalResults} on a harness this planted into: it writes into
 * the newest run, which would be the newer run planted here.
 */
export async function plantQuality(
  harness: { readonly dir: string; readonly specName: string; readonly target: string },
  opts: {
    readonly seed: string;
    readonly now?: number;
    readonly proof?: { readonly sessionId: string };
  },
): Promise<PlantedQuality> {
  const now = opts.now ?? Date.now();
  const hex = (...parts: readonly string[]): string =>
    plantHex(opts.seed, harness.target, ...parts);
  const evalsDir = join(harness.dir, ".crewhaus", "evals");
  mkdirSync(join(harness.dir, "eval"), { recursive: true });
  const gradersFile = join(harness.dir, "eval", "graders.yaml");
  writeFileSync(gradersFile, plantedGradersYaml());

  const olderRun = `run_${hex("quality-run", "older")}`;
  const newerRun = `run_${hex("quality-run", "newer")}`;
  const caseId = (label: string): string => `case-${hex("quality-case", label).slice(0, 8)}`;
  const passingCase = caseId("pass");
  const failingCase = caseId("fail");
  const observingCases = Array.from({ length: PLANTED_OBSERVING_CASES }, (_, i) =>
    caseId(`observing-${i}`),
  );
  const pass = (name: string): Grade => ({ name, passed: true, score: 1, rationale: "matched" });

  const olderStart = now - 2 * 3_600_000;
  recordRun(
    harness,
    summaryOf(
      olderRun,
      olderStart,
      olderStart + 60_000,
      `sha256:${hex("graders", "older")}`,
      join(evalsDir, olderRun),
      [
        sampleOf(
          passingCase,
          olderStart,
          "10000",
          { passed: true, score: 1, rationale: "matched" },
          [pass(PLANTED_GRADERS.exact)],
        ),
        sampleOf(
          failingCase,
          olderStart,
          "10000",
          { passed: true, score: 1, rationale: "matched" },
          [pass(PLANTED_GRADERS.exact)],
        ),
      ],
    ),
  );

  const newerStart = now - 3_600_000;
  const newerEnd = newerStart + 60_000;
  const failed = { passed: false, score: 0, rationale: PLANTED_FAILURE_RATIONALE };
  const observed = {
    passed: false,
    score: 0,
    rationale: "no source cited",
    status: "observing" as const,
  };
  const newer = summaryOf(
    newerRun,
    newerStart,
    newerEnd,
    gradersConfigHash(parseGradersConfig(plantedGradersYaml()).config),
    join(evalsDir, newerRun),
    [
      sampleOf(passingCase, newerStart, "10000", { passed: true, score: 1, rationale: "matched" }, [
        pass(PLANTED_GRADERS.exact),
      ]),
      sampleOf(failingCase, newerStart, "1000", failed, [
        { name: PLANTED_GRADERS.exact, ...failed },
      ]),
      ...observingCases.map((id) =>
        sampleOf(id, newerStart, "Exports hold ten thousand rows.", observed, [
          { name: PLANTED_GRADERS.cites, ...observed },
        ]),
      ),
    ],
  );
  recordRun(harness, newer);
  plantCaseFolders(newer);

  // Fresh at rest: the spec and the checks file were saved before the newer run ended.
  const savedAt = new Date(newerEnd - 60_000);
  utimesSync(join(harness.dir, "crewhaus.yaml"), savedAt, savedAt);
  utimesSync(gradersFile, savedAt, savedAt);

  let claims: PlantedQuality["claims"] = [];
  let bundlePath: string | null = null;
  if (opts.proof !== undefined) {
    claims = plantedClaims();
    bundlePath = await createBundleStore({
      rootDir: proofsRoot(harness.dir, harness.specName),
    }).put(bundleOf(claims, new Date(newerEnd).toISOString()), {
      sessionId: opts.proof.sessionId,
      turnNumber: 1,
    });
  }

  return {
    olderRun,
    newerRun,
    newerTs: new Date(newerEnd).toISOString(),
    passingCase,
    failingCase,
    failingRationale: PLANTED_FAILURE_RATIONALE,
    observingCases,
    criteria: PLANTED_CRITERIA,
    claims,
    bundlePath,
  };
}
