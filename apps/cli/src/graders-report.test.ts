/**
 * The agreement reports the CLI keeps: one file per `graders test` run, the latest
 * `judge calibrate` figures, each 0600 inside the harness and never through a link.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GRADER_TESTS_REL,
  JUDGE_CALIBRATION_REPORT_REL,
  persistGraderTestReport,
  persistJudgeCalibrationReport,
} from "./graders-report";

const DIRS: string[] = [];
afterAll(() => {
  for (const dir of DIRS) rmSync(dir, { recursive: true, force: true });
});
const harness = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "graders-report-"));
  DIRS.push(dir);
  return dir;
};

describe("the kept agreement reports", () => {
  test("a judge calibration report keeps the figures and no disagreeing text", () => {
    const dir = harness();
    const kept = persistJudgeCalibrationReport(dir, {
      pairCount: 12,
      correlation: 0.8,
      bias: 0.1,
      accuracyAtDefault: 0.75,
      confusionAtDefault: { tp: 4, fp: 1, tn: 5, fn: 2 } as never,
      disagreements: [{ text: "a turn's words" } as never],
    });
    expect(kept.ok).toBe(true);
    const path = join(dir, JUDGE_CALIBRATION_REPORT_REL);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const text = readFileSync(path, "utf8");
    expect(JSON.parse(text)).toMatchObject({
      pairCount: 12,
      agreementAtDefault: 0.75,
      disagreements: 1,
    });
    expect(text).not.toContain("a turn's words");
  });

  test("a report is never written through a link", () => {
    const dir = harness();
    const outside = harness();
    mkdirSync(join(dir, ".crewhaus", "evals"), { recursive: true });
    symlinkSync(outside, join(dir, GRADER_TESTS_REL));
    const kept = persistGraderTestReport(dir, { reports: [], skipped: [], goldens: 0 });
    expect(kept.ok).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
  });
});
