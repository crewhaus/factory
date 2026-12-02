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
    ],
    revision: REV,
  },
  qualityCriterion: { ...READ, criterion: null, revision: null },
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
  qualityHoldoutUses: { ...READ, dataset: "support", uses: [] },
  qualityChanges: { ...READ, changes: [CHANGE] },
  qualityChange: { ...READ, change: CHANGE },
  qualityAgreement: { ...READ, grader: "judge", report: null },
  qualityProof: { ...READ, run: RUN, session: null, claims: [], proof: PROOF },
};
