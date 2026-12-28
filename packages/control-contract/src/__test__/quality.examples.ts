/** One minimal valid value per quality schema. */
import { mintId } from "../index.js";

const REV = `sha256:${"ab".repeat(32)}`;
const RUN = "run_0123456789abcdef";
const AT = "2026-11-30T00:00:00.000Z";
const CHANGE = {
  id: mintId("chg"),
  kind: "spec",
  source: "optimize",
  state: "regressed",
  effective: `regressed (run ${RUN})`,
  at: AT,
  regressedRun: RUN,
  holdout: "absent",
  cost: { agentUsd: 0.12, judgeUsd: "cost unknown" },
  next: [`crewhaus changes rollback chg_x --expect ${REV}`],
};
const LINE = { runId: RUN, ts: AT, dataset: "support", passed: 42, failed: 2, total: 45 };
const PROOF = { state: "not-declared", note: "Proof checks are off for this harness." };
const PROOF_UNKNOWN = {
  state: "unknown",
  note: "It can't be told yet whether proof checks run. This harness has no build yet.",
  verb: "crewhaus compile",
};
const HELD_OUT_USE = {
  version: "v1",
  at: AT,
  split: "holdout",
  purpose: "release",
  via: "cli",
  runId: RUN,
  change: CHANGE.id,
};
const AGREEMENT = {
  name: "judge",
  kind: "llm_judge",
  total: 50,
  graded: 40,
  agreements: 34,
  agreementRate: 0.85,
  agreementInterval: { lower: 0.71, upper: 0.93 },
  kappa: 0.6,
  scoreMae: { mae: 0.1, count: 12 },
  falsePositives: { count: 4, exemplars: ["case-1"] },
  falseNegatives: { count: 2 },
  abstained: { count: 6, exemplars: [] },
  errors: { count: 4, exemplars: ["case-9"] },
  at: AT,
  note: "Agreement with people's labels, not accuracy.",
};
const READ = { present: true, note: "", verb: null };

export const EXAMPLES = {
  qualityCriteriaSave: {
    edits: [{ op: "setMode", id: "dates-local", value: "enforce" }],
    expect: REV,
  },
  qualityCriteriaPreviewRequest: {
    edits: [{ op: "setProtected", id: "dates-local", value: true }],
  },
  qualityEvalsRun: { dataset: "eval/dataset.jsonl", graders: "eval/graders.yaml", gate: true },
  qualityBaselinePin: { evalrun: RUN },
  qualityRebaseline: { reason: "instrument-changed" },
  qualityHoldoutCreate: { dataset: "support", fraction: 0.2 },
  qualityChangeCreate: { source: "manual", from: "proposed.yaml" },
  qualityChangeCheck: { live: false },
  qualityChangeAdopt: { expect: REV, withoutHoldout: true },
  qualityChangeDecline: { reason: "not-worth-it" },
  qualityChangeWithdraw: {},
  qualityChangeRollback: { expect: REV },
  qualityOverview: {
    ...READ,
    harness: "hrn_0123456789abcdef",
    health: "regressed",
    criteria: { total: 5, protected: 2, observing: 1 },
    latest: [LINE],
    changes: [CHANGE],
    proof: PROOF,
    freshness: "direct-fold",
    asOf: AT,
  },
  qualityCriteria: {
    ...READ,
    criteria: [
      { id: "dates-local", source: "criteria", title: "Dates", mode: "enforce", protected: true },
      {
        id: "answers-kind",
        source: "criteria",
        title: "Answers are kind",
        mode: "observe",
        protected: false,
        observed: { run: RUN, graded: 3, wouldFail: 2, note: "" },
      },
    ],
    revision: REV,
  },
  qualityCriterion: {
    ...READ,
    criterion: {
      id: "answers-kind",
      source: "criteria",
      title: "Answers are kind",
      mode: "observe",
      protected: false,
      observed: { run: null, note: "No run has measured it with the current checks yet." },
    },
    revision: REV,
  },
  qualityCriteriaPreview: { ...READ, deterministic: true, changes: [{ criterion: "dates-local" }] },
  qualityEvalRuns: { ...READ, runs: [LINE], truncated: false },
  qualityEvalRun: { ...READ, run: LINE },
  qualityTrends: {
    ...READ,
    series: [{ dataset: "support" }],
    moves: [
      {
        ts: AT,
        lineage: "support::cases",
        from: RUN,
        to: null,
        reason: "reset",
        run: RUN,
        session: "sess_0123456789abcdef",
        toolCall: "not recorded",
        receipt: null,
      },
    ],
  },
  qualityCases: { ...READ, datasets: [{ name: "support" }] },
  qualityHoldoutUses: { ...READ, dataset: "support", uses: [HELD_OUT_USE] },
  qualityChanges: { ...READ, changes: [CHANGE] },
  qualityChange: { ...READ, change: CHANGE },
  qualityAgreement: { ...READ, grader: "judge", report: AGREEMENT },
  qualityProof: { ...READ, run: RUN, session: null, claims: [], proof: PROOF_UNKNOWN },
};
