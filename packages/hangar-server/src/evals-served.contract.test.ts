/**
 * What the evals reads answer, and to whom: figures, states, ids, times and names to everyone
 * who may read the harness; what an agent or a person wrote to those who may read its content,
 * and a sentence in its place for the others; and a field no writer has, to nobody.
 *
 * The caller without content access is a service credential minted without `contentRead`: a
 * member's role, a viewer's too, carries it. The values looked for are built at run time,
 * opaque and unprefixed, so nothing but the reader itself keeps them out of an answer. A file
 * comes from its real writer where this package can reach it, and is written by its type else.
 *
 * What holds a read to its fields is here, in its answer and whatever its source looks like:
 * a field no writer has, in each object of each file, and {@link Case.shape}, every field the
 * answer may have. A field that is added, lost or handed on fails until its shape is reviewed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { buildMatrix } from "@crewhaus/eval-report";
import { runCorpusEval } from "./__test__/eval-corpus";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { pinBaseline } from "./actions";
import { WITHHELD } from "./evals-fields";
import { M3_ROUTES } from "./m3-routes";
import { RUN_MAY_HOLD } from "./v1/quality-fields";

const opaque = (...parts: string[]) => parts.join("");
/** In every field a person, an agent or a grader writes, followed by which field it is. */
const ANSWER = opaque("Hh7Jj8", "Kk9Mm1", "Nn2Pp3");
/** Under a key no writer has, in every object of every file. */
const EXTRA = opaque("Ww4Xx5", "Yy6Zz7", "Aa8Bb9");
const said = (field: string): string => `${ANSWER} ${field}`;

const RUN = "run_00000000000000e1";
const ATTACKS = "run_00000000000000e2";
const MATRIX = "matrix_00ff00ff";
const OPT = "opt_18f0a1b2c3";
const REPORT = "20261101T000000Z-optimization";
const AT = "2026-11-01T00:00:00.000Z";
const SESSION = "sess_0123456789abcdef";
const QUOTA = "429 You exceeded your current quota";

let home: V1Home;
let h: { id: string; dir: string };
let voice: { id: string; dir: string };
/** A service that may read both harnesses and none of their content. */
let blind: { secret: string };
let vic: { secret: string };
/** How many objects {@link EXTRA} was put into, by file. */
const touched = new Map<string, number>();

function put(dir: string, path: string, value: unknown): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  const text = typeof value === "string" ? value : JSON.stringify(value);
  writeFileSync(join(dir, path), text);
}

/** `value` with {@link EXTRA} in each object it holds, but for what a patch sets. */
function withExtra(value: unknown, count: { n: number }): unknown {
  if (Array.isArray(value)) return value.map((each) => withExtra(each, count));
  if (value === null || typeof value !== "object") return value;
  count.n += 1;
  return {
    ...Object.fromEntries(
      Object.entries(value).map(([key, each]) => [
        key,
        key === "value" ? each : withExtra(each, count),
      ]),
    ),
    unforeseen: EXTRA,
  };
}

/** Every field of `value`, by its place: `{a b{c}}` for an object, `[...]` for a list, whose
 *  entries are read as one. A list of plain values, or of none, is `[]`. */
function shapeOf(value: unknown): string {
  type Shape = { list?: Shape; fields?: Map<string, Shape> };
  const add = (into: Shape, each: unknown): Shape => {
    if (Array.isArray(each)) {
      into.list = each.reduce<Shape>(add, into.list ?? {});
    } else if (each !== null && typeof each === "object") {
      into.fields ??= new Map();
      for (const [name, held] of Object.entries(each)) {
        into.fields.set(name, add(into.fields.get(name) ?? {}, held));
      }
    }
    return into;
  };
  const say = ({ list, fields }: Shape): string => {
    const named = [...(fields ?? [])].map(([name, held]) => `${name}${say(held)}`).sort();
    return `${list === undefined ? "" : `[${say(list)}]`}${fields === undefined ? "" : `{${named.join(" ")}}`}`;
  };
  return say(add({}, value));
}

/** Put {@link EXTRA} into every JSON and JSONL file under `.crewhaus` and `eval`. */
function addExtras(dir: string): void {
  const files = [".crewhaus", "eval"].flatMap((root) =>
    existsSync(join(dir, root))
      ? readdirSync(join(dir, root), { recursive: true, encoding: "utf8" }).map((f) =>
          join(root, f),
        )
      : [],
  );
  for (const file of files) {
    const lines = file.endsWith(".jsonl");
    if ((!lines && !file.endsWith(".json")) || !statSync(join(dir, file)).isFile()) continue;
    const count = { n: 0 };
    const text = readFileSync(join(dir, file), "utf8");
    const more = (one: string) => JSON.stringify(withExtra(JSON.parse(one), count));
    writeFileSync(
      join(dir, file),
      lines
        ? `${text
            .split("\n")
            .filter((line) => line !== "")
            .map(more)
            .join("\n")}\n`
        : more(text),
    );
    touched.set(file.replaceAll("\\", "/"), count.n);
  }
}

const PATCH = {
  target: "cli",
  path: ["agent", "instructions"],
  op: "replace",
  value: { text: said("patch value") },
  rationale: said("patch rationale"),
};
const grade = (field: string) => ({ passed: true, score: 1, rationale: said(field) });

beforeAll(async () => {
  home = await v1Home();
  h = await home.harness("served");
  voice = await home.harness("calls", { target: "voice" });
  blind = await home.service("blind", [h.id, voice.id], { permissions: ["h.read"] });
  vic = await home.member("vic", "viewer");

  const { dir } = h;
  const evals = ".crewhaus/evals";
  const invoker = async ({ sample }: { sample: { id: string } }) => {
    if (sample.id === "s3") throw new Error(said("error"));
    return {
      agentOutput: sample.id === "s2" ? said("answer") : "yes",
      transcript: [],
      events: [],
    } as never;
  };
  const cases = { s1: "pass", s2: "fail", s3: "pass" } as const;
  const opts = { invoker: invoker as never };
  const run = await runCorpusEval(dir, cases, {
    runId: RUN,
    specName: "served",
    datasetName: "smoke",
    opts,
  });
  await runCorpusEval(
    dir,
    { s1: "pass" },
    { runId: ATTACKS, specName: "served", datasetName: "served-redteam", opts },
  );
  const pinned = pinBaseline({
    person: true,
    harnessDir: dir,
    runId: RUN,
    nowIso: AT,
    authorize: () => ({ allow: false }),
  });
  expect(pinned.outcome).toBe("ok");

  // Where the spec lay, and what moved the baseline, as `crewhaus eval` records them.
  const specSource = join(dir, "crewhaus.yaml");
  const index = join(dir, evals, "index.jsonl");
  const lines = readFileSync(index, "utf8").trim().split("\n");
  expect(lines.length).toBe(2);
  const sourced = lines.map((line) => JSON.stringify({ ...JSON.parse(line), specSource }));
  writeFileSync(index, `${sourced.join("\n")}\n`);
  const pins = JSON.parse(readFileSync(join(dir, evals, "baselines.json"), "utf8")) as Body;
  const rebaselined = { reason: "regression", cmd: said("pin command"), by: "prn_0123" };
  const kept = Object.entries(pins).map(([at, pin]) => [
    at,
    { ...(pin as Body), outDir: run.outDir, specSource, rebaselined, note: said("pin note") },
  ]);
  expect(kept.length).toBe(1);
  put(dir, `${evals}/baselines.json`, Object.fromEntries(kept));
  put(dir, `.crewhaus/advisor/reports/${REPORT}.json`, {
    v: 1,
    reportId: REPORT,
    kind: "optimization",
    generatedAt: AT,
    by: "prn_0123",
    body: {
      evalSeries: [{ runId: RUN, ts: AT, passRate: 0.5 }],
      baselines: Object.fromEntries(kept),
      optimizeRuns: [OPT],
      finding: "1 optimize run(s) recorded against 1 eval run(s)",
    },
  });

  const cell = join(dir, evals, MATRIX, "fast");
  cpSync(run.outDir, cell, { recursive: true });
  put(
    dir,
    `${evals}/${MATRIX}/matrix.json`,
    buildMatrix(
      [
        { model: "vendor/fast", armId: "fast", slug: "fast", outDir: cell, summary: run.summary },
        {
          model: "vendor/slow",
          slug: "slow",
          outDir: join(dir, evals, MATRIX, "slow"),
          error: `${QUOTA}: ${said("crash")}`,
        },
      ],
      { now: () => new Date(AT), pricing: () => 3000 },
    ),
  );
  put(dir, `${evals}/suite_fast_20261101T000000Z/suite.json`, {
    suiteName: "core",
    tier: "fast",
    startedAt: AT,
    endedAt: AT,
    outDir: dir,
    passed: false,
    entries: [
      {
        name: "core",
        passed: false,
        aggregates: { passRate: 0.5, meanScore: 0.25 },
        min_pass_rate: 0.9,
        failures: [said("failure")],
      },
    ],
  });
  put(dir, `${evals}/coverage.json`, {
    sessionsScanned: 7,
    sampleCount: 3,
    hasRunEvents: true,
    gaps: [
      { kind: "tool", subject: "Refund", sessions: 4, fraction: 0.5, detail: said("detail") },
      { kind: "tool", behavior: "Cancel", frequency: 2, sessions: [SESSION, said("no id")] },
    ],
    inputThemes: [],
  });
  put(dir, "eval/sentinel-baseline/run.json", {
    runId: RUN,
    startedAt: AT,
    config: { specHash: "spec-1", datasetHash: "data-1", gradersHash: "g-1", judgeModel: "j-1" },
  });
  put(dir, ".crewhaus/judge-calibration.json", {
    calibrations: { served: { minScore: 0.7, model: "j-1", updatedAt: AT, pairCount: 9 } },
  });
  put(dir, `.crewhaus/optimize/${OPT}/advice/decisions.json`, {
    runId: OPT,
    generatedAt: AT,
    source: join(dir, "suggestions.json"),
    baseline: { passRate: 0.5, evalDir: dir },
    evaluated: 1,
    accepted: 1,
    decisions: [
      {
        index: 1,
        findingId: "f-1",
        summary: said("summary"),
        patch: { ...PATCH, value: said("decision value") },
        status: "accepted",
        reason: said("reason"),
        passRateBefore: 0.5,
        passRateAfter: 0.75,
        regressions: 0,
        recoveries: 2,
        evalDir: dir,
      },
    ],
  });
  put(dir, `.crewhaus/optimize/${OPT}/advice/patched.yaml`, `name: ${said("spec")}\n`);
  put(dir, `.crewhaus/optimize/${OPT}/patch.json`, PATCH);
  put(dir, ".crewhaus/flywheel/state.json", { phase: EXTRA });
  put(
    dir,
    ".crewhaus/experiments/tone.jsonl",
    ["pass", "pass", "fail"]
      .map((outcome) => JSON.stringify({ version: "v1", outcome, source: "ci", ts: AT }))
      .join("\n"),
  );
  put(dir, ".crewhaus/experiments/tone.assignment.json", {
    name: "tone",
    variants: [
      { version: "v1", weight: 40 },
      { version: "v2", weight: 60 },
    ],
    salt: EXTRA,
    updatedAt: AT,
    env: "prod",
    note: said("assignment note"),
  });
  put(
    dir,
    `${evals}/${RUN}/s1/annotations.jsonl`,
    `${JSON.stringify({
      schemaVersion: 1,
      runId: RUN,
      sampleId: "s1",
      verdict: "fail",
      note: said("note"),
      correction: said("correction"),
      by: "prn_0123",
      ts: AT,
      sessionId: SESSION,
    })}\n`,
  );

  put(voice.dir, `${evals}/voice/voice-eval.json`, {
    passRate: 1,
    p50TtftMs: 210,
    p95TtftMs: 480,
    bargeInYieldRate: 1,
    contentGraded: 1,
    contentPassed: 1,
    sessions: [
      {
        sessionId: "call-1",
        metrics: { answeredTurns: 3, totalUserTurns: 4, turns: [{ agentText: EXTRA }] },
        grades: {
          voice_latency: grade("latency"),
          voice_barge_in: grade("barge-in"),
          voice_transcript: grade("transcript"),
        },
        contentGrades: [{ grader: "polite", ...grade("content") }],
        passed: true,
      },
    ],
  });
  addExtras(dir);
  addExtras(voice.dir);
}, 60_000); // loads the whole eval runner, and boots a Home

afterAll(async () => {
  await home?.t.stop();
});

type Body = Record<string, unknown>;
type Case = {
  /** Below `/api/h/:id`. */
  readonly path: string;
  readonly of?: () => { id: string; dir: string };
  /** What every reader gets, by exact value. */
  readonly figures: unknown;
  /** Every field of the answer but `withheld`, as {@link shapeOf} says it. */
  readonly shape: string;
  /** The same with content access, where that is more than words in the same places. */
  readonly contentShape?: string;
  /** The recorded words a reader with content access gets, by the field each is in. */
  readonly words?: readonly string[];
};

const SCORE = { passed: true, score: 1 };
const WITHOUT = { ...SCORE, rationale: "" };

/** One case for each evals read that needs no content access. */
const READS: Readonly<Record<string, Case>> = {
  evals: {
    path: "/evals",
    shape:
      "{baselines{served::smoke{datasetHash datasetName p95LatencyMs runId specName}} launch{note offered shapeOk verb} runs[{datasetHash datasetName errorCount meanScore measuredCount p95LatencyMs passRate retriedCount runId sampleCount specHash specName ts}] unreadable}",
    figures: {
      runs: [{ runId: ATTACKS }, { runId: RUN, specName: "served", datasetName: "smoke" }],
      baselines: { "served::smoke": { runId: RUN, specName: "served", datasetName: "smoke" } },
      unreadable: null,
    },
  },
  evalRun: {
    path: `/evals/${RUN}`,
    shape:
      "{rows[{dir flaky needsReview note sampleId score verdict}] runId sampleIds[] stats{costUsd errorCount flakyCount meanScore measuredCount partial passRate replayed sampleCount}}",
    figures: {
      runId: RUN,
      sampleIds: ["s1", "s2", "s3"],
      stats: { sampleCount: 3, errorCount: 1, measuredCount: 2 },
      rows: [
        { sampleId: "s1", dir: "s1", verdict: "pass", score: 1 },
        { sampleId: "s2", dir: "s2", verdict: "fail" },
        { sampleId: "s3", dir: "s3", verdict: "error", score: null },
      ],
    },
    words: ["error"],
  },
  evalMatrix: {
    path: "/evals/matrix",
    shape:
      "{cells[{cell costPer1kSamplesUsd crash{kind message remedy retryable} meanScore model p95LatencyMs passRate root sampleCount status}] crashed note present roots[{best{costPer1kSamplesUsd[] meanScore[] p95LatencyMs[] passRate[]} cellCount datasetName generatedAt root summarized}] verb}",
    figures: {
      cells: [
        { cell: "fast", model: "vendor/fast", status: "ok", sampleCount: 3, crash: null },
        {
          cell: "slow",
          model: "vendor/slow",
          status: "error",
          passRate: null,
          crash: { kind: "billing", retryable: false },
        },
      ],
      roots: [
        {
          root: MATRIX,
          generatedAt: AT,
          datasetName: "smoke",
          cellCount: 2,
          summarized: true,
          best: { passRate: ["vendor/fast"], meanScore: ["vendor/fast"] },
        },
      ],
      crashed: 1,
    },
    words: ["crash"],
  },
  evalMatrixCell: {
    path: "/evals/matrix/fast",
    shape:
      "{cell crash model note present root row{armId costMicros costPer1kSamplesUsd errorCount meanScore meanScoreCI95[] model p50LatencyMs p95LatencyMs passRate passRateCI95[] runId sampleCount slug status totalTokens{input output}} summary{rows[{agentOutput dir flaky needsReview note sampleId score verdict}] stats{costUsd errorCount flakyCount meanScore measuredCount partial passRate replayed sampleCount}} verb}",
    figures: {
      cell: "fast",
      root: MATRIX,
      model: "vendor/fast",
      row: {
        model: "vendor/fast",
        armId: "fast",
        slug: "fast",
        status: "ok",
        runId: RUN,
        sampleCount: 3,
        errorCount: 1,
        costMicros: 3000,
        costPer1kSamplesUsd: 1,
      },
      summary: {
        stats: { sampleCount: 3, errorCount: 1, measuredCount: 2 },
        rows: [
          { sampleId: "s1", verdict: "pass", score: 1 },
          { sampleId: "s2", verdict: "fail" },
          { sampleId: "s3", verdict: "error", score: null },
        ],
      },
      crash: null,
    },
    words: ["answer", "error"],
  },
  evalSuites: {
    path: "/evals/suites",
    shape:
      "{note present suites[{dir entries[{failures[] meanScore minMeanScore minPassRate name partial passRate passed}] partialEntries passed startedAt tier}] verb}",
    figures: {
      suites: [
        {
          dir: "suite_fast_20261101T000000Z",
          tier: "fast",
          startedAt: AT,
          passed: false,
          entries: [
            { name: "core", passed: false, passRate: 0.5, meanScore: 0.25, minPassRate: 0.9 },
          ],
        },
      ],
    },
    words: ["failure"],
  },
  evalTrends: {
    path: "/evals/trends?dataset=smoke",
    shape:
      "{filter note present series[{boundaries[] datasetName deltaPp measuredCount partialCount points[{agentCostUsd judgeCostUsd meanScore p95LatencyMs passRate pinned replayed runId sampleCount ts}] replayedCount segments[{comparability cost{pricedRuns totalUsd unpricedRuns} excluded[] index instrument{datasetHash} notes[] points[{meanScore p95LatencyMs passRate pinned runId sampleCount ts}] runCount trend trendUnavailable unverifiedJoins[]}] specName}] spend{agentUsd judgeShare judgeUsd} verb}",
    figures: {
      series: [
        {
          specName: "served",
          datasetName: "smoke",
          points: [{ runId: RUN, sampleCount: 3, pinned: true, replayed: false }],
          measuredCount: 1,
          deltaPp: null,
        },
      ],
    },
  },
  judgeCalibration: {
    path: "/evals/judge",
    shape: "{appliesTo note present specs[{calibratedAt cut judgeModel pairs spec}] verb}",
    figures: {
      specs: [{ spec: "served", cut: 0.7, judgeModel: "j-1", calibratedAt: AT, pairs: 9 }],
    },
  },
  graderCards: {
    path: "/evals/graders",
    shape:
      "{gradersFile graders[{datasets[] gradersHash judgeModel kind lastTs name runs}] instrumentCount note present verb}",
    figures: { graders: [{ kind: "instrument", runs: 2, datasets: ["served-redteam", "smoke"] }] },
  },
  redteam: {
    path: "/evals/redteam",
    shape:
      "{dataset latestAttackSuccessRate note present runs[{attackSuccessRate datasetName partial refusalRate runId sampleCount ts}] verb}",
    figures: { runs: [{ runId: ATTACKS, sampleCount: 1, attackSuccessRate: 0, partial: false }] },
  },
  evalCoverage: {
    path: "/evals/coverage",
    shape:
      "{gaps[{behavior detail frequency kind sessions[]}] generatedAt handoff note present sessionsScanned source verb}",
    figures: {
      gaps: [
        { behavior: "Refund", kind: "tool", frequency: 4, sessions: [] },
        { behavior: "Cancel", kind: "tool", frequency: 2, sessions: [SESSION], detail: "" },
      ],
      sessionsScanned: 7,
    },
    words: ["detail"],
  },
  sentinel: {
    path: "/evals/sentinel",
    shape:
      "{attribution{comparable mismatches[] providerDrift reason} baseline{datasetHash dir frozenAt gradersHash judgeModel runId specHash} lastRun{datasetHash datasetName meanScore p95LatencyMs passRate retriedCount runId sampleCount specHash specName ts} note present verb}",
    figures: {
      baseline: { runId: RUN, specHash: "spec-1", judgeModel: "j-1", frozenAt: AT },
      lastRun: { runId: ATTACKS, sampleCount: 1, passRate: 1 },
      attribution: { comparable: false },
    },
  },
  voiceEvals: {
    path: "/evals/voice",
    shape:
      "{applicable note present replays report{bargeInYieldRate contentGraded contentPassed p50TtftMs p95TtftMs passRate sessions[{contentGrades[{grader passed rationale score}] grades{voice_barge_in{passed rationale score} voice_latency{passed rationale score} voice_transcript{passed rationale score}} metrics{answeredTurns totalUserTurns} passed sessionId}]} target verb}",
    of: () => voice,
    figures: {
      applicable: true,
      report: {
        passRate: 1,
        p50TtftMs: 210,
        p95TtftMs: 480,
        bargeInYieldRate: 1,
        contentGraded: 1,
        contentPassed: 1,
        sessions: [
          {
            sessionId: "call-1",
            passed: true,
            metrics: { answeredTurns: 3, totalUserTurns: 4 },
            grades: { voice_latency: SCORE, voice_barge_in: SCORE, voice_transcript: SCORE },
            contentGrades: [{ grader: "polite", ...SCORE }],
          },
        ],
      },
    },
    words: ["latency", "barge-in", "transcript", "content"],
  },
  optimizer: {
    path: "/evals/optimize",
    shape:
      "{acceptance note present runs[{at files hasDecisions hasPatch hasPatchedYaml optRunId}] verb}",
    figures: {
      runs: [{ optRunId: OPT, hasDecisions: true, hasPatchedYaml: true, hasPatch: true }],
    },
  },
  optimizerArtifacts: {
    path: `/evals/optimize/${OPT}`,
    shape:
      "{decisions{accepted baseline{passRate} decisions[{findingId index passRateAfter passRateBefore patch reason recoveries regressions status summary}] evaluated generatedAt runId} files[{kind name size}] note optRunId patch patchedYaml patchedYamlTruncated present verb}",
    contentShape:
      "{decisions{accepted baseline{passRate} decisions[{findingId index passRateAfter passRateBefore patch{op path[] rationale target value} reason recoveries regressions status summary}] evaluated generatedAt runId} files[{kind name size}] note optRunId patchedYaml patchedYamlTruncated patch{op path[] rationale target value{text}} present verb}",
    figures: {
      optRunId: OPT,
      decisions: {
        runId: OPT,
        generatedAt: AT,
        baseline: { passRate: 0.5 },
        evaluated: 1,
        accepted: 1,
        decisions: [
          {
            index: 1,
            findingId: "f-1",
            status: "accepted",
            passRateBefore: 0.5,
            passRateAfter: 0.75,
            regressions: 0,
            recoveries: 2,
          },
        ],
      },
    },
    words: ["summary", "reason", "decision value", "patch value", "patch rationale", "spec"],
  },
  flywheel: {
    path: "/evals/flywheel",
    shape:
      "{datasetPrecedence{conventionalPath note registryRef shadowing} lastRunAt launches{eval{note offered shapeOk verb} flywheel{note offered shapeOk verb} optimize{note offered shapeOk verb}} note present scaffolded state{at} verb workflows[]}",
    figures: { scaffolded: true, state: { at: expect.any(String) } },
  },
  experiments: {
    path: "/evals/experiments",
    shape:
      "{boundary experiments[{assignment{environment name note updatedAt variants[{version weight}]} control name totalObservations variants[{ci95[] n sources[] successRate successRateDelta successes version}]}] note present verb}",
    figures: {
      experiments: [
        {
          name: "tone",
          control: "v1",
          variants: [{ version: "v1", n: 3, successes: 2, sources: ["ci"] }],
          assignment: {
            name: "tone",
            variants: [
              { version: "v1", weight: 40 },
              { version: "v2", weight: 60 },
            ],
            updatedAt: AT,
            environment: "prod",
          },
        },
      ],
    },
    words: ["assignment note"],
  },
  annotations: {
    path: "/evals/annotations",
    shape:
      "{annotations[{by correction join{reason state upstreamFix} note runId sampleId sessionId ts verdict}] join{reason resolvable sinks[] total unresolvable upstreamFix} note present verb}",
    figures: {
      annotations: [
        {
          runId: RUN,
          sampleId: "s1",
          verdict: "fail",
          by: "prn_0123",
          ts: AT,
          sessionId: SESSION,
          join: { state: "recorded-not-joinable" },
        },
      ],
    },
    words: ["note", "correction"],
  },
};

/** The advisor's reads that answer from the same files. */
const ADVICE: Readonly<Record<string, Case>> = {
  advisorTrend: {
    path: "/advisor/trend",
    figures: {
      evalSeries: [{ runId: ATTACKS, passRate: 1, datasetName: "served-redteam" }],
      baselines: { "served::smoke": { runId: RUN, specName: "served", datasetName: "smoke" } },
    },
    shape:
      "{baselines{served::smoke{datasetHash datasetName p95LatencyMs runId specName}} boundaries[] decisions{acted dismissed last14d{acted dismissed} total} evalSeries[{datasetName passRate runId ts}] lineage{id label} note present spendDays[{calls day usdMicros}] summary verb}",
  },
  advisorReport: {
    path: `/advisor/reports/${REPORT}`,
    figures: {
      reportId: REPORT,
      kind: "optimization",
      report: {
        by: "prn_0123",
        body: {
          evalSeries: [{ runId: RUN, ts: AT, passRate: 0.5 }],
          baselines: { "served::smoke": { runId: RUN } },
          optimizeRuns: [OPT],
        },
      },
    },
    shape:
      "{generatedAt kind note present reportId report{body{baselines{served::smoke{datasetHash datasetName p95LatencyMs runId specName}} evalSeries[{passRate runId ts}] finding optimizeRuns[]} by generatedAt kind reportId v} verb}",
  },
  advisorReports: {
    path: "/advisor/reports",
    figures: { reports: [{ reportId: REPORT, kind: "optimization", generatedAt: AT }] },
    shape: "{kinds[] note present reports[{by generatedAt kind reportId}] verb}",
  },
};

const harnessOf = (of: Case["of"]) => (of === undefined ? h : of());
const read = async (each: Case, secret?: string) =>
  await home.call(
    "GET",
    `/api/h/${harnessOf(each.of).id}${each.path}`,
    secret === undefined ? {} : { secret },
  );

describe("each evals read, and each read of the advisor over the same files", () => {
  test("has its case here", () => {
    const table = M3_ROUTES.filter((row) => row.group === "evals" && row.method === "GET");
    expect(Object.keys(READS).sort()).toEqual(
      [...table.map((r) => r.key), "evals", "evalRun"].sort(),
    );
  });

  test("is read from files that hold a field no writer has, in each of their objects", () => {
    const files = [
      `.crewhaus/evals/${RUN}/results.json`,
      ".crewhaus/evals/index.jsonl",
      ".crewhaus/evals/baselines.json",
      `.crewhaus/evals/${MATRIX}/matrix.json`,
      `.crewhaus/evals/${MATRIX}/fast/results.json`,
      ".crewhaus/evals/suite_fast_20261101T000000Z/suite.json",
      ".crewhaus/evals/coverage.json",
      "eval/sentinel-baseline/run.json",
      ".crewhaus/judge-calibration.json",
      `.crewhaus/optimize/${OPT}/advice/decisions.json`,
      `.crewhaus/optimize/${OPT}/patch.json`,
      ".crewhaus/experiments/tone.jsonl",
      ".crewhaus/experiments/tone.assignment.json",
      `.crewhaus/evals/${RUN}/s1/annotations.jsonl`,
      ".crewhaus/evals/voice/voice-eval.json",
      `.crewhaus/advisor/reports/${REPORT}.json`,
    ];
    expect(files.filter((file) => (touched.get(file) ?? 0) === 0)).toEqual([]);
    // The matrix, its two rows and its best; the report, its decision, its patch, its baseline.
    expect(touched.get(`.crewhaus/evals/${MATRIX}/matrix.json`)).toBeGreaterThanOrEqual(4);
    expect(touched.get(`.crewhaus/optimize/${OPT}/advice/decisions.json`)).toBe(4);
  });

  for (const [key, each] of Object.entries({ ...READS, ...ADVICE })) {
    const { figures, words, shape } = each;
    const rest =
      words === undefined ? "the same for every reader" : "and its words with content access";
    test(`${key} answers its figures, ${rest}`, async () => {
      const answers = {
        blind: await read(each, blind.secret),
        viewer: await read(each, vic.secret),
        owner: await read(each),
      };
      for (const [who, { status, body }] of Object.entries(answers)) {
        expect([who, status, body["present"] ?? true]).toEqual([who, 200, true]);
        // Every field there is, by name: none is lost, and none is there unnamed.
        const { withheld: _said, ...fields } = body;
        const whole = who === "blind" ? shape : (each.contentShape ?? shape);
        expect([who, shapeOf(fields)]).toEqual([who, whole]);
        expect(body).toMatchObject(figures as Body);
        const text = JSON.stringify(body);
        expect(text).not.toContain(EXTRA);
        // Where the harness lies on this computer is no part of an answer.
        expect(text).not.toContain(JSON.stringify(harnessOf(each.of).dir).slice(1, -1));
      }
      if (words === undefined) {
        expect("withheld" in answers.owner.body).toBe(false);
        expect(JSON.stringify(answers.owner.body)).not.toContain(ANSWER);
        expect(answers.blind.body).toEqual(answers.owner.body);
        expect(answers.viewer.body).toEqual(answers.owner.body);
        return;
      }
      expect(JSON.stringify(answers.blind.body)).not.toContain(ANSWER);
      expect(answers.blind.body["withheld"]).toEqual(WITHHELD);
      for (const { body } of [answers.viewer, answers.owner]) {
        const text = JSON.stringify(body);
        expect(words.filter((field) => !text.includes(said(field)))).toEqual([]);
        expect(body["withheld"]).toBeNull();
      }
    });
  }

  test("a place a page reads words from stays there, empty", async () => {
    const bodyOf = async (key: string) => (await read(READS[key] as Case, blind.secret)).body;
    const cell = (await bodyOf("evalMatrixCell")) as { summary: { rows: Body[] } };
    expect(cell.summary.rows.map((r) => [r["note"], r["agentOutput"]])).toEqual([
      ["", ""],
      ["", ""],
      ["", ""],
    ]);
    const suites = (await bodyOf("evalSuites")) as { suites: Array<{ entries: Body[] }> };
    expect(suites.suites[0]?.entries[0]?.["failures"]).toEqual([]);
    const calls = (await bodyOf("voiceEvals")) as { report: { sessions: Array<{ grades: Body }> } };
    expect(calls.report.sessions[0]?.grades).toEqual({
      voice_latency: WITHOUT,
      voice_barge_in: WITHOUT,
      voice_transcript: WITHOUT,
    });
    expect(await bodyOf("optimizerArtifacts")).toMatchObject({
      patch: null,
      patchedYaml: null,
      patchedYamlTruncated: false,
      decisions: { decisions: [{ summary: "", reason: "", patch: null }] },
    });
  });

  test("the crashed cell of a matrix answers its kind and remedy, and its error with content access", async () => {
    const cell: Case = { path: "/evals/matrix/slow", figures: {}, shape: "" };
    const { body } = await read(cell, blind.secret);
    expect(body).toMatchObject({
      row: { status: "error", model: "vendor/slow", error: "" },
      summary: null,
      crash: { kind: "billing", retryable: false, message: "" },
      withheld: WITHHELD,
    });
    expect((body["crash"] as Body)["remedy"]).toContain("add credits");
    const owner = (await read(cell)).body;
    expect([owner["row"], owner["crash"]]).toMatchObject([
      { error: expect.stringContaining(said("crash")) },
      { message: expect.stringContaining(said("crash")) },
    ]);
  });
});

describe("what has another type than its writer gives it", () => {
  const LONG = "n".repeat(201);

  test("is left out, and the read answers the rest", async () => {
    const g = await home.harness("wrong-types");
    const { secret } = await home.service("blind-types", [g.id], { permissions: ["h.read"] });
    const get = async (path: string) => {
      const res = await home.call("GET", `/api/h/${g.id}/evals${path}`, { secret });
      expect([path, res.status]).toEqual([path, 200]);
      expect(JSON.stringify(res.body)).not.toContain(ANSWER);
      return res.body;
    };
    const evals = ".crewhaus/evals";
    put(g.dir, `${evals}/${MATRIX}/matrix.json`, {
      generatedAt: `Jan 1 2001 (${ANSWER})`,
      datasetName: LONG,
      rows: [
        { model: LONG, slug: "fast", status: ANSWER, passRate: "0.9", passRateCI95: ["0", 1] },
      ],
      best: { passRate: [{ text: ANSWER }, "vendor/fast", LONG], meanScore: ANSWER },
    });
    const matrix = await get("/matrix");
    const [root] = matrix["roots"] as Body[];
    expect(root?.["best"]).toEqual({ passRate: ["vendor/fast"] });
    expect(root?.["datasetName"]).toBeNull();
    expect(Number.isFinite(Date.parse(String(root?.["generatedAt"])))).toBe(true);
    expect(matrix["cells"]).toMatchObject([{ cell: "fast", model: "(model)", passRate: null }]);
    expect((await get("/matrix/fast"))["row"]).toEqual({ slug: "fast" });

    const line = { specName: "s", datasetName: "smoke", passRate: 1, meanScore: 1, sampleCount: 1 };
    const good = { ...line, runId: RUN, ts: AT };
    const bad = [
      // The newest line of a run is no run: its good older one stands for it.
      { ...good, ts: "2026-11-02T00:00:00.000Z", passRate: ANSWER },
      { runId: ATTACKS, specName: "s", ts: AT },
      { ...line, runId: ATTACKS, ts: `Jan 1 2001 (${ANSWER})` },
    ];
    mkdirSync(join(g.dir, evals), { recursive: true });
    for (const each of [good, ...bad]) {
      appendFileSync(join(g.dir, evals, "index.jsonl"), `${JSON.stringify(each)}\n`);
    }
    put(g.dir, `${evals}/baselines.json`, {
      "s::smoke": { runId: RUN, p95LatencyMs: "1", judgeModel: `two\nlines ${ANSWER}` },
      [`${ANSWER}${"k".repeat(500)}`]: { runId: RUN },
      [`s::${ANSWER}${LONG}`]: { runId: RUN },
      [`s::two\nlines ${ANSWER}`]: { runId: RUN },
      list: [ANSWER],
    });
    const trends = (await get("/trends"))["series"] as Array<{ points: Body[] }>;
    expect(trends.map((s) => s.points.map((p) => [p["runId"], p["passRate"]]))).toEqual([
      [[RUN, 1]],
    ]);
    expect((await get("/redteam"))["present"]).toBe(false);
    const history = await get("");
    expect(history["baselines"]).toEqual({ "s::smoke": { runId: RUN } });
    // The history, the trends and the run's own page tell of the same line.
    expect(history["runs"]).toMatchObject([{ runId: RUN, passRate: 1, ts: AT }]);
    expect(history["unreadable"]).toBeNull();

    put(g.dir, "eval/sentinel-baseline/run.json", { runId: 7, config: { specHash: LONG } });
    const sentinel = await get("/sentinel");
    expect(sentinel["baseline"]).toMatchObject({ runId: null, specHash: null });
    expect((sentinel["lastRun"] as Body)["runId"]).toBe(RUN);

    put(g.dir, `${evals}/${RUN}/results.json`, {
      samples: [{ sampleId: `a\n${ANSWER}`, agentOutput: { text: ANSWER } }],
    });
    const page = await get(`/${RUN}`);
    expect(page["rows"]).toMatchObject([{ sampleId: "(case)", dir: null }]);
    expect((page["stats"] as Body)["passRate"]).toBe(1);

    put(g.dir, `.crewhaus/optimize/${OPT}/advice/decisions.json`, {
      runId: [ANSWER],
      accepted: "1",
      baseline: ANSWER,
      decisions: [ANSWER, { index: -1, status: ANSWER, reason: 7 }],
    });
    put(g.dir, `.crewhaus/optimize/${OPT}/patch.json`, { path: ANSWER });
    expect(await get(`/optimize/${OPT}`)).toMatchObject({
      decisions: { baseline: {}, decisions: [{ patch: null }] },
      patch: null,
      withheld: null,
    });

    put(
      g.dir,
      ".crewhaus/experiments/tone.jsonl",
      `${JSON.stringify({ version: `${ANSWER}${LONG}`, outcome: "pass" })}\n`,
    );
    put(g.dir, ".crewhaus/experiments/tone.assignment.json", {
      name: [ANSWER],
      variants: [{ version: LONG }, ANSWER, { version: "v1", weight: ANSWER }],
      updatedAt: ANSWER,
    });
    expect((await get("/experiments"))["experiments"]).toEqual([
      {
        name: "tone",
        control: null,
        variants: [],
        totalObservations: 0,
        assignment: { variants: [{ version: "v1" }] },
      },
    ]);

    put(
      g.dir,
      `${evals}/${RUN}/s1/annotations.jsonl`,
      `${JSON.stringify({ verdict: ANSWER, by: `${ANSWER}${LONG}`, ts: ANSWER, sessionId: ANSWER })}\n`,
    );
    expect((await get("/annotations"))["annotations"]).toMatchObject([
      { verdict: null, by: null, ts: null, sessionId: null, note: "" },
    ]);
  }, 20_000); // a dozen reads through a Home of its own
});

describe("a name on a line of the run index that is none", () => {
  const LINES = `two\nlines ${ANSWER}`;
  const LONG = `${ANSWER}${"n".repeat(201 - ANSWER.length)}`;
  const TYPED = { text: ANSWER };
  const good = {
    runId: RUN,
    ts: AT,
    specName: "names",
    datasetName: "names-redteam",
    passRate: 1,
    meanScore: 1,
    sampleCount: 1,
  };
  /** Every other text a line holds, each with `value`. */
  const texts = (value: string) =>
    Object.fromEntries(
      RUN_MAY_HOLD.filter(([name, check]) => check("text") && name !== "specSource").map(
        ([name]) => [name, value] as const,
      ),
    );

  test("is served by no read: a line without its spec or dataset is no run, another text is left off", async () => {
    const g = await home.harness("names");
    const { secret } = await home.service("blind-names", [g.id], {
      permissions: ["h.read", "home.read"],
    });
    expect(Object.keys(texts("x")).length).toBeGreaterThan(8);
    const line = (n: number, more: Body) => ({
      ...good,
      runId: `run_00000000000000f${n}`,
      ts: `2026-11-0${n + 2}T00:00:00.000Z`,
      ...more,
    });
    const lines = [
      good,
      // Both are runs, without the texts that are none.
      line(1, texts(LINES)),
      line(2, texts(LONG)),
      // None of these is a run.
      line(3, { specName: LINES }),
      line(4, { specName: LONG }),
      line(5, { datasetName: `names-redteam+${LINES}` }),
      line(6, { datasetName: `names-redteam+${LONG}` }),
      line(7, { ts: `zz ${ANSWER}`, passRate: TYPED }),
    ];
    put(
      g.dir,
      ".crewhaus/evals/index.jsonl",
      `${lines.map((each) => JSON.stringify(each)).join("\n")}\n`,
    );
    const runs = [RUN, "run_00000000000000f1", "run_00000000000000f2"];
    const at = `/api/h/${g.id}`;
    const answers = new Map<string, Body>();
    for (const path of [
      `${at}/evals`,
      `${at}/evals/trends`,
      `${at}/evals/graders`,
      `${at}/evals/redteam`,
      `${at}/evals/sentinel`,
      `${at}/advisor`,
      `${at}/advisor/trend`,
      `${at}/data/status`,
      `${at}/memory/learning`,
      at,
      "/api/harnesses",
      "/api/activity?since=2026-01-01T00:00:00.000Z",
      `/api/v1/harnesses/${g.id}/quality`,
      `/api/v1/harnesses/${g.id}/quality/trends`,
    ]) {
      const { status, body } = await home.call("GET", path, { secret });
      expect([path, status]).toEqual([path, 200]);
      expect([path, JSON.stringify(body).includes(ANSWER)]).toEqual([path, false]);
      answers.set(path, body);
    }
    const of = (path: string) => answers.get(`${at}${path}`) as Body;
    const ids = (rows: unknown) => (rows as Body[]).map((row) => row["runId"]).sort();
    expect(ids(of("/evals")["runs"])).toEqual(runs);
    expect((of("/evals")["runs"] as Body[])[0]).toEqual(line(2, {}));
    const [series] = of("/evals/trends")["series"] as Body[];
    expect(ids(series?.["points"])).toEqual(runs);
    expect(of("/evals/graders")["graders"]).toMatchObject([
      { name: "(unrecorded)", judgeModel: "(default judge)", runs: 3, datasets: ["names-redteam"] },
    ]);
    expect(ids(of("/evals/redteam")["runs"])).toEqual(runs);
    expect(of("/advisor/trend")["lineage"]).toMatchObject({ label: "names/names-redteam" });
    expect(answers.get(at)).toMatchObject({
      rollup: { lastEval: { datasetName: "names-redteam", passRate: 1, ts: line(2, {}).ts } },
    });

    // The figures Home kept of a harness go by the same rule.
    const kept = join(home.t.hangarRoot, "cache", `${g.id}.json`);
    const rollup = JSON.parse(readFileSync(kept, "utf8")) as Body;
    writeFileSync(
      kept,
      JSON.stringify({
        ...rollup,
        lastEval: { datasetName: LINES, passRate: TYPED, ts: `zz ${ANSWER}` },
      }),
    );
    const { body: again } = await home.call("GET", at, { secret });
    expect(JSON.stringify(again)).not.toContain(ANSWER);
    expect(again).toMatchObject({ rollup: { lastEval: { datasetName: "names-redteam" } } });
  }, 20_000); // fifteen reads through a Home
});

describe("where nothing is left out", () => {
  test("the answer says so: a matrix whose cells ran, a cell with no results, an optimizer run with no artifacts", async () => {
    const g = await home.harness("nothing-withheld");
    const { secret } = await home.service("blind-nothing", [g.id], { permissions: ["h.read"] });
    put(g.dir, `.crewhaus/evals/${MATRIX}/matrix.json`, {
      generatedAt: AT,
      rows: [{ model: "vendor/fast", slug: "fast", status: "ok", passRate: 1 }],
      best: {},
    });
    // A matrix that was never summarized, and one of its cells that wrote no results.
    mkdirSync(join(g.dir, ".crewhaus/evals/matrix_00aa00aa/slow"), { recursive: true });
    mkdirSync(join(g.dir, ".crewhaus/optimize", OPT), { recursive: true });
    const get = async (path: string) =>
      (await home.call("GET", `/api/h/${g.id}/evals${path}`, { secret })).body;
    const matrix = await get("/matrix");
    expect(matrix["withheld"]).toBeNull();
    // Home's own sentence is everyone's to read.
    const cells = matrix["cells"] as Array<{ cell: string; crash: Body | null }>;
    expect(cells.find((c) => c.cell === "slow")?.crash?.["message"]).toBe(
      "cell produced no results.json",
    );
    expect(await get(`/optimize/${OPT}`)).toMatchObject({
      present: true,
      decisions: null,
      patch: null,
      patchedYaml: null,
      withheld: null,
    });
    for (const path of ["/suites", "/coverage", "/experiments", "/annotations", "/voice"]) {
      expect([path, (await get(path))["withheld"]]).toEqual([path, null]);
    }
  });
});
