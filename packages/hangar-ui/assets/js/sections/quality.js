/**
 * Quality: how well this harness does its job, and the cases and ratings it
 * is measured by. The index is the Quality header, which answers "how do we know
 * it is good?" before any score, and the change records. Rows as in `overview.js`.
 */

import { stack } from "./stack.js";

export const QUALITY = Object.freeze({
  id: "quality",
  label: "Quality",
  describe: "How well it does its job, and what it is measured against.",
  index: {
    load: () => import("../views/quality-index.js"),
    render: (m, root, ctx) => m.renderQualityIndex(root, ctx),
  },
  // biome-ignore format: one row per line, so an area appends its row without touching the shell
  views: Object.freeze([
    { id: "results", label: "Results", describe: "Evaluation runs, one case at a time, and the lab that compares them.", load: () => Promise.all([import("../views/evals.js"), import("../views/evals-lab.js")]), render: async ([evals, lab], root, ctx) => { await evals.renderEvals(root, ctx); await lab.renderEvalsLab(stack(root), ctx); }, capture: ["runId", "sampleId"] },
    { id: "datasets", label: "Cases", describe: "The test cases it is measured against.", load: () => import("../views/data.js"), render: (m, root, ctx) => m.renderData(root, ctx), rest: true },
    { id: "feedback", label: "Feedback", describe: "Ratings and comments people left, and what was learned from them.", load: () => import("../views/feedback.js"), render: (m, root, ctx) => m.renderFeedback(root, ctx), rest: true, gate: { shapes: ["cli", "channel", "managed"], why: "this target's schema admits no feedback: block, so the ratings loop — reactions, distill sinks, advice — is not wired here", plain: "This kind of harness does not collect feedback." } },
    { id: "criteria", label: "Criteria", describe: "What a good answer looks like, and how to change it.", load: () => import("../views/quality-criteria.js"), render: (m, root, ctx) => m.renderCriteria(root, ctx) },
    { id: "graders", label: "Graders", describe: "How each criterion is measured, and how far each check agrees with people.", load: () => import("../views/quality-graders.js"), render: (m, root, ctx) => m.renderGraders(root, ctx) },
    { id: "proof", label: "Proof evidence", describe: "The evidence behind one run's answers, claim by claim.", load: () => import("../views/quality-proof.js"), render: (m, root, ctx) => m.renderProof(root, ctx), capture: ["runId"], deep: true },
  ]),
});
