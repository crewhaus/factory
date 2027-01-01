/**
 * When applying a judge calibration is the owner's part: a criterion is protected in the
 * checks file, in the file the calibration reads, or in a baseline the spec is held to, or
 * one of them cannot be read.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type RunIndexEntry,
  appendBaselineMove,
  appendBaselineMoveOutcome,
  appendRunIndex,
} from "@crewhaus/eval-report";
import { FALLBACK_CALIBRATION_KEY } from "@crewhaus/eval-runner";
import { type CalibrationTarget, calibrationNeedsOwner } from "./calibration-owner";

const DIRS: string[] = [];
afterAll(() => {
  for (const dir of DIRS) rmSync(dir, { recursive: true, force: true });
});

const EVALS = join(".crewhaus", "evals");
const PINS = join(EVALS, "baselines.json");
const MOVES = join(EVALS, "baseline-moves.jsonl");
const GRADERS = join("eval", "graders.yaml");
const CHECKS = (isProtected: boolean): string =>
  [
    "graders:",
    "  - name: exact",
    "    type: exact_match",
    "criteria:",
    "  - id: tone",
    "    measured_by: [exact]",
    ...(isProtected ? ["    protected: true"] : []),
    "",
  ].join("\n");
const GUARDED = [{ id: "dates", digest: "d1" }];

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

const run = (over: Partial<RunIndexEntry> = {}): RunIndexEntry => ({
  runId: "run_00000000000000a1",
  specName: "shop",
  specHash: "s",
  datasetName: "smoke",
  datasetHash: "d",
  gradersHash: "g1",
  passRate: 1,
  meanScore: 1,
  sampleCount: 1,
  ts: "2026-12-01T00:00:00.000Z",
  outDir: "x",
  ...over,
});

/** A pins file with one pin, under `key`. */
const pins = (key: string, over: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ [key]: { ...run(), protectedCriteria: GUARDED, ...over } })}\n`;

/** The tool's record of a pin it cleared, which landed. */
function cleared(dir: string, lineage = "shop::smoke", from = "run_00000000000000a1"): void {
  const evals = join(dir, EVALS);
  mkdirSync(evals, { recursive: true });
  const ts = "2026-12-02T00:00:00.000Z";
  const move = appendBaselineMove(evals, {
    v: 1,
    ts,
    lineage,
    from,
    to: null,
    reason: "reset",
    cmd: "EvalBaselinePin",
  });
  if (!move.ok) throw new Error(move.reason);
  appendBaselineMoveOutcome(evals, { move: move.digest, landed: true, ts });
}

/** So many lineages whose pins were cleared, each run in the index and none protected. */
function heldLineages(dir: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    const runId = `run_${String(i).padStart(16, "0")}`;
    cleared(dir, `shop::smoke-${i}`, runId);
    appendRunIndex(run({ runId, datasetName: `smoke-${i}` }), join(dir, EVALS));
  }
}

type Row = readonly [
  what: string,
  arrange: (dir: string) => void,
  want: string | undefined,
  over?: Partial<CalibrationTarget>,
];

const NOTHING = (): void => {};
const UNTOLD = "what a baseline of this spec protected cannot be read";

const ROWS: readonly Row[] = [
  ["no file at all", NOTHING, undefined],
  ["no file at all, and no spec name", NOTHING, undefined, { specName: undefined }],
  ["a checks file with nothing protected", (d) => put(d, GRADERS, CHECKS(false)), undefined],
  [
    "a protected criterion in the checks file",
    (d) => put(d, GRADERS, CHECKS(true)),
    "criterion tone in eval/graders.yaml is protected",
  ],
  [
    "a protected criterion only in the file the calibration names",
    (d) => put(d, GRADERS, CHECKS(false)),
    "criterion tone in the graders file it reads is protected",
    { graders: { text: CHECKS(true) } },
  ],
  [
    "a named file with nothing protected",
    (d) => put(d, GRADERS, CHECKS(false)),
    undefined,
    { graders: { text: CHECKS(false) } },
  ],
  [
    "a named file that cannot be read",
    NOTHING,
    "the graders file it reads cannot be read",
    { graders: "unreadable" },
  ],
  [
    "a named file that is no checks file",
    NOTHING,
    "the graders file it reads cannot be read as a checks file",
    { graders: { text: "graders: [unclosed\n" } },
  ],
  [
    "a checks file that does not parse",
    (d) => put(d, GRADERS, "graders: [unclosed\n"),
    "eval/graders.yaml cannot be read as a checks file",
  ],
  [
    "a checks file that is a link",
    (d) => {
      put(d, "plain.yaml", CHECKS(false));
      mkdirSync(join(d, "eval"));
      symlinkSync(join(d, "plain.yaml"), join(d, GRADERS));
    },
    "eval/graders.yaml cannot be read",
  ],
  [
    "a checks file that is a link to nothing",
    (d) => {
      mkdirSync(join(d, "eval"));
      symlinkSync(join(d, "gone.yaml"), join(d, GRADERS));
    },
    "eval/graders.yaml cannot be read",
  ],
  [
    "a checks file over the limit",
    (d) => {
      put(d, GRADERS, CHECKS(false));
      truncateSync(join(d, GRADERS), 8 * 1024 * 1024 + 1);
    },
    "eval/graders.yaml cannot be read",
  ],
  [
    "a folder at the checks file's name",
    (d) => mkdirSync(join(d, GRADERS), { recursive: true }),
    "eval/graders.yaml cannot be read",
  ],
  [
    "a pin of this spec measured with a protected criterion",
    (d) => put(d, PINS, pins("shop::smoke")),
    "criterion dates is protected in a baseline of this spec",
  ],
  [
    "a pin under one arm's key",
    (d) => put(d, PINS, pins("arm|shop::smoke::fast", { armId: "fast" })),
    "criterion dates is protected in a baseline of this spec",
  ],
  [
    "a pin of this spec with nothing protected",
    (d) => put(d, PINS, pins("shop::smoke", { protectedCriteria: [] })),
    undefined,
  ],
  [
    "a pin of another spec",
    (d) => put(d, PINS, pins("other::smoke", { specName: "other" })),
    undefined,
  ],
  [
    "a pin of a spec whose name only starts the same",
    (d) => put(d, PINS, pins("shop2::smoke", { specName: "shop2" })),
    undefined,
  ],
  [
    "any pin, when the spec has no name that can be read",
    (d) => put(d, PINS, pins("other::smoke", { specName: "other" })),
    "criterion dates is protected in a baseline of this spec",
    { specName: undefined },
  ],
  [
    "any pin, when the spec is called like the key every spec falls back to",
    (d) => put(d, PINS, pins("other::smoke", { specName: "other" })),
    "criterion dates is protected in a baseline of this spec",
    { specName: FALLBACK_CALIBRATION_KEY },
  ],
  [
    "another spec's unprotected pin, when the spec is called like that key",
    (d) => put(d, PINS, pins("other::smoke", { specName: "other", protectedCriteria: [] })),
    undefined,
    { specName: FALLBACK_CALIBRATION_KEY },
  ],
  [
    "a pin of a spec called like that key, for a spec with a name of its own",
    (d) => put(d, PINS, pins("default::smoke", { specName: "default" })),
    undefined,
  ],
  [
    "a key that fits this spec and one with a longer name",
    (d) => put(d, PINS, pins("shop::eu::smoke", { specName: "shop::eu" })),
    "criterion dates is protected in a baseline of this spec",
  ],
  [
    "a cleared key that fits this spec and one with a shorter name",
    (d) => cleared(d, "shop::eu::smoke"),
    UNTOLD,
    { specName: "shop::eu" },
  ],
  [
    "a pin whose criterion id is no id",
    (d) =>
      put(d, PINS, pins("shop::smoke", { protectedCriteria: [{ id: "a b\nc", digest: "x" }] })),
    "a criterion is protected in a baseline of this spec",
  ],
  ...(["not json", "[]", '{"shop::smoke": 1}', '{"shop::smoke": {}}'] as const).map(
    (text): Row => [
      `pins that are ${text}`,
      (d) => put(d, PINS, text),
      ".crewhaus/evals/baselines.json cannot be read",
    ],
  ),
  [
    "pins that are a link",
    (d) => {
      put(d, "pins.json", "{}\n");
      mkdirSync(join(d, EVALS), { recursive: true });
      symlinkSync(join(d, "pins.json"), join(d, PINS));
    },
    ".crewhaus/evals/baselines.json cannot be read",
  ],
  [
    "pins over the limit",
    (d) => {
      put(d, PINS, "{}\n");
      truncateSync(join(d, PINS), 64 * 1024 * 1024 + 1);
    },
    ".crewhaus/evals/baselines.json cannot be read",
  ],
  [
    "a cleared pin that was measured with a protected criterion",
    (d) => {
      cleared(d);
      appendRunIndex(run({ protectedCriteria: GUARDED }), join(d, EVALS));
    },
    "criterion dates is protected in a baseline this spec is still held to",
  ],
  [
    "a cleared pin with nothing protected",
    (d) => {
      cleared(d);
      appendRunIndex(run(), join(d, EVALS));
    },
    undefined,
  ],
  ["a cleared pin whose run is not in the index", (d) => cleared(d), UNTOLD],
  [
    "a cleared pin of another spec whose run is not in the index",
    (d) => cleared(d, "other::smoke"),
    undefined,
  ],
  [
    "a cleared pin of another spec, when this one has no name",
    (d) => cleared(d, "other::smoke"),
    UNTOLD,
    { specName: undefined },
  ],
  ["a cleared pin under one arm's key", (d) => cleared(d, "arm|shop::smoke::fast"), UNTOLD],
  [
    "a cleared lineage that is pinned again with nothing protected",
    (d) => {
      cleared(d);
      put(d, PINS, pins("shop::smoke", { protectedCriteria: [] }));
    },
    undefined,
  ],
  [
    "as many held lineages as are looked up, nothing protected in any",
    (d) => heldLineages(d, 50),
    undefined,
  ],
  ["one held lineage more than are looked up", (d) => heldLineages(d, 51), UNTOLD],
  [
    "a cleared pin, and a run index that is a link",
    (d) => {
      cleared(d);
      put(d, "index.jsonl", `${JSON.stringify(run())}\n`);
      symlinkSync(join(d, "index.jsonl"), join(d, EVALS, "index.jsonl"));
    },
    UNTOLD,
  ],
  [
    "a record of moves with a torn line",
    (d) => {
      cleared(d, "other::smoke");
      appendFileSync(join(d, MOVES), "{ not json\n");
    },
    "baseline-moves.jsonl cannot be read whole",
  ],
  [
    "a record of moves whose older lines are left out",
    (d) => {
      cleared(d, "other::smoke");
      truncateSync(join(d, MOVES), 9 * 1024 * 1024);
      appendFileSync(join(d, MOVES), "\n");
    },
    "baseline-moves.jsonl cannot be read whole",
  ],
  [
    "a record of moves that is a link",
    (d) => {
      put(d, "moves.jsonl", "");
      mkdirSync(join(d, EVALS), { recursive: true });
      symlinkSync(join(d, "moves.jsonl"), join(d, MOVES));
    },
    "baseline-moves.jsonl cannot be read whole",
  ],
];

describe("who applies a judge calibration", () => {
  test("the owner, whenever something it could move is protected or cannot be read", () => {
    for (const [what, arrange, want, over] of ROWS) {
      const harnessDir = mkdtempSync(join(tmpdir(), "calibration-owner-"));
      DIRS.push(harnessDir);
      arrange(harnessDir);
      const said = calibrationNeedsOwner({ harnessDir, specName: "shop", ...over });
      expect([what, said]).toEqual([what, want]);
    }
  }, 30_000); // makes some forty harness folders, two of them with a large file
});
