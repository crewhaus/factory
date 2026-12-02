/**
 * The agreement reports `crewhaus graders test` and `crewhaus judge calibrate` keep in
 * the harness, so a later reader (Home's Quality section) shows how far each grader
 * agrees with people without running anything:
 *
 *   .crewhaus/evals/grader-tests/<ts>.json         one per `graders test` run
 *   .crewhaus/evals/judge-calibration-report.json  the latest `judge calibrate`
 *
 * Both are written 0600, inside the harness, never through a link. They hold counts,
 * rates and case ids, never an answer's text: agreement with people's labels, not
 * accuracy.
 */
import { join } from "node:path";
import type { GraderTestReport } from "@crewhaus/eval-ops/graders-test";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import type { CalibrationCard } from "./judge-calibrate";

export const GRADER_TESTS_REL = join(".crewhaus", "evals", "grader-tests");
export const JUDGE_CALIBRATION_REPORT_REL = join(
  ".crewhaus",
  "evals",
  "judge-calibration-report.json",
);

/** What every agreement report says about what it measures. */
export const AGREEMENT_NOTE =
  "Agreement with people's labels, not accuracy: a grader that agrees with mistaken labels scores high.";

/** A report file's name for a time: sortable, one per run. */
export function graderTestFileName(at: Date): string {
  return `${at.toISOString().replace(/[:.]/g, "-")}.json`;
}

/**
 * Keep one `graders test` run's report. Answers where it went, or why it was not
 * written: the report is a courtesy, and a failure never fails the command.
 */
export function persistGraderTestReport(
  harnessDir: string,
  run: {
    readonly reports: ReadonlyArray<GraderTestReport>;
    readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
    readonly goldens: number;
    readonly at?: Date;
  },
): { readonly ok: true; readonly rel: string } | { readonly ok: false; readonly reason: string } {
  const at = run.at ?? new Date();
  const rel = join(GRADER_TESTS_REL, graderTestFileName(at));
  const body = {
    v: 1,
    at: at.toISOString(),
    goldens: run.goldens,
    note: AGREEMENT_NOTE,
    graders: run.reports,
    skipped: run.skipped.map((s) => ({ name: s.name, reason: s.reason })),
  };
  const written = writeFileSafe(harnessDir, rel, `${JSON.stringify(body, null, 2)}\n`, {
    overwrite: false,
    createParents: true,
    mode: 0o600,
  });
  return written.ok ? { ok: true, rel } : { ok: false, reason: written.reason };
}

/** Keep the latest `judge calibrate` card's figures, without the disagreeing text. */
export function persistJudgeCalibrationReport(
  harnessDir: string,
  card: CalibrationCard,
  at: Date = new Date(),
): { readonly ok: true; readonly rel: string } | { readonly ok: false; readonly reason: string } {
  const body = {
    v: 1,
    at: at.toISOString(),
    note: AGREEMENT_NOTE,
    ...(card.specName !== undefined ? { specName: card.specName } : {}),
    ...(card.model !== undefined ? { model: card.model } : {}),
    pairCount: card.pairCount,
    correlation: card.correlation,
    bias: card.bias,
    agreementAtDefault: card.accuracyAtDefault,
    confusionAtDefault: card.confusionAtDefault,
    ...(card.recommendedCut !== undefined ? { recommendedCut: card.recommendedCut } : {}),
    disagreements: card.disagreements.length,
  };
  const written = writeFileSafe(
    harnessDir,
    JUDGE_CALIBRATION_REPORT_REL,
    `${JSON.stringify(body, null, 2)}\n`,
    { overwrite: true, createParents: true, mode: 0o600 },
  );
  return written.ok
    ? { ok: true, rel: JUDGE_CALIBRATION_REPORT_REL }
    : { ok: false, reason: written.reason };
}

/** The line a command prints about its kept report. */
export function reportLine(
  verb: "graders test" | "judge calibrate",
  kept:
    | { readonly ok: true; readonly rel: string }
    | { readonly ok: false; readonly reason: string },
): string {
  return kept.ok
    ? `[${verb}] kept the agreement report in ${kept.rel}\n`
    : `[${verb}] the agreement report was not kept: ${kept.reason}\n`;
}
