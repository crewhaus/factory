/**
 * The quality area: change records (`chg_`) for a proposed edit to a harness's
 * spec, graders or cases, checked against its eval history and adopted through a
 * decision (#519, module brief 330), and the v1 operations Home's Quality section
 * reads and writes them with. Static data, like every area module: the `change`
 * lifecycle, the command kinds, the `change` and `evalrun` event families, the
 * closed vocabularies a change row uses, and the operation rows.
 *
 * Every row lives under `/api/v1/harnesses/{h}/quality`, except a run's proof
 * evidence, which hangs off the run. A read answers what it found and, when it found
 * nothing, why and what fills it. A write is a harness command: the receipt is the
 * answer, and a check, an adoption, a rollback, an eval and a re-anchor run as a job
 * that settles it.
 *
 * The core already reserves the `chg` id grammar and the `change` and `evalrun` ref
 * kinds, and declares every permission these operations need; this module declares
 * none of them again.
 */
import { deepFreeze } from "../util.js";
import type { AreaModule, OperationRow } from "./types.js";

/** What a change edits. */
export const CHANGE_KINDS = deepFreeze(["spec", "graders", "dataset", "mixed"] as const);

export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** Where a change came from. Closed: a new producer is a schema change. */
export const CHANGE_SOURCES = deepFreeze([
  "optimize",
  "flywheel",
  "advise",
  "watchme",
  "route",
  "audition",
  "sunset",
  "right-size",
  "model-scan",
  "manual",
  "guided-repair",
  "criteria-edit",
] as const);

export type ChangeSource = (typeof CHANGE_SOURCES)[number];

/** The parts of a harness a change can touch. */
export const CHANGE_SURFACES = deepFreeze([
  "prompts",
  "tools",
  "retrieval",
  "routing",
  "budgets",
  "criteria",
  "cases",
] as const);

export type ChangeSurface = (typeof CHANGE_SURFACES)[number];

/** Why a change was declined, withdrawn, rolled back or superseded. */
export const CHANGE_REASONS = deepFreeze([
  "not-worth-it",
  "wrong-direction",
  "needs-owner",
  "base-moved",
  "instrument-changed",
  "regressed",
  "slo-rollback",
  "other",
] as const);

export type ChangeReason = (typeof CHANGE_REASONS)[number];

/** The reasons a person may give on the command line (`decline`, `withdraw`). */
export const PERSON_CHANGE_REASONS = deepFreeze([
  "not-worth-it",
  "wrong-direction",
  "needs-owner",
  "other",
] as const);

/** The lifecycle states of a change. */
export const CHANGE_STATES = deepFreeze([
  "proposed",
  "checking",
  "checked",
  "failed",
  "awaiting-decision",
  "adopted",
  "activated",
  "monitoring",
  "regressed",
  "kept",
  "rolled-back",
  "declined",
  "withdrawn",
  "superseded",
] as const);

export type ChangeState = (typeof CHANGE_STATES)[number];

/** How a check isolated the candidate from the world. */
export const CHECK_ISOLATIONS = deepFreeze(["regrade-only", "recorded-tools", "live"] as const);

/** A harness's quality in one word: what the Quality header and the fleet card say first. */
export const QUALITY_HEALTH = deepFreeze([
  "healthy",
  "regressed",
  "not_measured",
  "stale",
] as const);

export type QualityHealth = (typeof QUALITY_HEALTH)[number];

/** Why a pin was moved to a new reference run. Closed: eval-report's own list. */
export const REBASELINE_REASONS = deepFreeze([
  "instrument-changed",
  "cases-changed",
  "baseline-unreadable",
  "reset",
  "manual",
] as const);

export type RebaselineReasonCode = (typeof REBASELINE_REASONS)[number];

/** A criterion's id, as `graders.yaml` declares it. */
export const CRITERION_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;

/** A grader's name in `graders.yaml`. */
export const GRADER_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** A dataset's registered name. */
export const DATASET_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** An eval run's id: `run_` and 16 hex. */
export const EVAL_RUN_ID_RE = /^run_[0-9a-f]{16}$/;

/** A file a quality request names, relative to the harness folder, never above it. */
export const QUALITY_FILE_RE =
  /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$/;

/**
 * What a change is proposed from: an optimizer run's id, the graders file Home's distill
 * writes, or a `.yaml` or `.yml` file inside the harness folder that lies under no hidden
 * folder and is named like no env file, in any letter case.
 */
export const QUALITY_PROPOSAL_RE =
  /^(?:opt_[A-Za-z0-9_-]{1,64}|\.crewhaus\/distilled\/graders\.yaml|(?=.{1,256}$)(?!(?:.*\/)?[^/]*\.[eE][nN][vV](?:\/|$))(?!-)(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.ya?ml)$/;

/** What every quality read answers beside its data: found or not, why, and what fills it. */
export type QualityReadBase = {
  readonly present: boolean;
  readonly note: string;
  /** The command that fills an empty answer or reads it in full; `null` when none. */
  readonly verb: string | null;
};

/** One eval run as the Quality section lists it. Counts are absent when unknown, never 0. */
export type QualityRunLine = {
  readonly runId: string;
  readonly ts: string;
  readonly dataset: string;
  readonly passed?: number;
  readonly failed?: number;
  readonly notMeasured?: number;
  readonly total?: number;
  /** The run stopped early (a budget or a crash): never a baseline, never in a delta. */
  readonly partial?: boolean;
  /** The spec, cases or checks changed after this run. */
  readonly stale?: boolean;
  /** A regrade or a preview: a run over recorded answers, never the live result. */
  readonly purpose?: string;
};

/** What a change's held-out check said: passed, failed, no holdout, or one never read. */
export const QUALITY_HOLDOUT_VERDICTS = ["pass", "fail", "absent", "not-applicable"] as const;
export type QualityHoldoutVerdict = (typeof QUALITY_HOLDOUT_VERDICTS)[number];

/** A dollar figure, or `"cost unknown"` when it was not priced. */
export type QualityUsd = number | "cost unknown";

/** What checking a change cost: the agent's runs and the judge's grading, apart. */
export type QualityCheckCost = { readonly agentUsd: QualityUsd; readonly judgeUsd: QualityUsd };

/**
 * One baseline pin an agent's tool moved or cleared, as Home shows it beside a person's
 * re-anchors: the lineage, the runs it moved from and to (`null`: none), the reason, the
 * run and session the call came from, and the receipt written for it (`null` until the
 * reconciler wrote it).
 */
export type QualityBaselineMove = {
  readonly ts: string;
  readonly lineage: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly reason: string;
  readonly run: string | null;
  readonly session: string | null;
  readonly toolCall: string | null;
  readonly receipt: string | null;
};

/** One change record as the Quality section shows it, with its next commands. */
export type QualityChangeLine = {
  readonly id: string;
  readonly kind: string;
  readonly source: string;
  readonly state: string;
  /** The state as a person reads it, the watch's signal included. */
  readonly effective: string;
  readonly at: string;
  /** The eval run a watch found worse than the change's base. */
  readonly regressedRun?: string;
  /** The held-out verdict the check recorded (quality-service's `HoldoutVerdict`). */
  readonly holdout?: QualityHoldoutVerdict;
  /**
   * What checking it cost, from its verified evidence: the agent's and the judge's spend
   * in dollars, each `"cost unknown"` when a run did not price it (never 0). Absent when
   * the change has no verified evidence.
   */
  readonly cost?: QualityCheckCost;
  /** Each command that moves it on, runnable as printed. */
  readonly next: readonly string[];
};

/**
 * The proof evidence a harness's recent answers carry, by rung. `unknown` says it can't be
 * told from the harness's build whether proof checks run; `verb` is then the command that
 * finds out, absent when there is none.
 */
export type QualityProofSummary = {
  readonly state:
    | "measured"
    | "not-declared"
    | "unwired"
    | "rejected"
    | "unreadable"
    | "unknown"
    | "none";
  readonly note: string;
  readonly verb?: string;
  readonly runs?: number;
  readonly grounded?: number;
};

/** `quality.overview.get`: how this harness knows its answers are good, before any score. */
export type QualityOverview = QualityReadBase & {
  readonly harness: string;
  readonly health: QualityHealth;
  readonly criteria: {
    readonly total: number;
    readonly protected: number;
    readonly observing: number;
  } | null;
  readonly latest: readonly QualityRunLine[];
  readonly changes: readonly QualityChangeLine[];
  readonly proof: QualityProofSummary;
  readonly freshness: "direct-fold";
  readonly asOf: string;
};

/** The fleet card's quality line: what the harness overview row carries for this area. */
export type FleetQualitySummary = {
  readonly health: QualityHealth;
  readonly passed?: number;
  readonly failed?: number;
  readonly notMeasured?: number;
  readonly openDecisions: number;
  readonly proof: QualityProofSummary["state"];
};

/** A reason a person may give to decline or withdraw a change. */
export type PersonChangeReason = (typeof PERSON_CHANGE_REASONS)[number];

/** One structured criteria edit; its writer checks the rest of it. */
export type QualityCriteriaEdit = { readonly op: string };

export type QualityCriteriaSaveRequest = {
  readonly edits: readonly QualityCriteriaEdit[];
  /** The graders file's revision the edits were made against. */
  readonly expect: string;
  /** The harness's name, typed to confirm a loosening the owner makes. */
  readonly confirmName?: string;
};

export type QualityCriteriaPreviewRequest = {
  readonly edits: readonly QualityCriteriaEdit[];
  readonly against?: string;
};

export type QualityEvalsRunRequest = {
  readonly dataset?: string;
  readonly graders?: string;
  readonly gate?: boolean;
  readonly repeats?: number;
  readonly budgetUsd?: number;
};

export type QualityBaselinePinRequest = {
  readonly evalrun: string;
  readonly confirmName?: string;
};

export type QualityRebaselineRequest = {
  readonly dataset?: string;
  readonly graders?: string;
  readonly reason: RebaselineReasonCode;
  readonly regrade?: boolean;
};

export type QualityHoldoutCreateRequest = {
  readonly dataset: string;
  readonly fraction: number;
  readonly seed?: number;
};

export type QualityChangeCreateRequest = {
  readonly source: ChangeSource;
  readonly from: string;
};

export type QualityChangeCheckRequest = { readonly live?: boolean };

export type QualityChangeAdoptRequest = {
  readonly expect: string;
  readonly withoutHoldout?: boolean;
};

export type QualityChangeDeclineRequest = { readonly reason: PersonChangeReason };

export type QualityChangeWithdrawRequest = { readonly reason?: PersonChangeReason };

export type QualityChangeRollbackRequest = { readonly expect: string };

/** One criterion as the Criteria view lists it, by where it is declared. */
export type QualityCriterionLine = {
  readonly id: string;
  readonly source: "criteria" | "grader" | "in-loop";
  readonly title: string;
  readonly mode: string;
  readonly protected: boolean;
  /**
   * What it would have failed, only on a criterion of the checks file that observes: from
   * `run`, the newest counted run measured with the current checks (`null` when there is
   * none). Counts of cases, each case once, and never which ones; absent, with a `note`
   * that says why, when they can't be told.
   */
  readonly observed?: {
    readonly run: string | null;
    readonly graded?: number;
    readonly wouldFail?: number;
    readonly note: string;
  };
};

export type QualityCriteria = QualityReadBase & {
  readonly criteria: readonly QualityCriterionLine[];
  /** The graders file's revision: what a save sends as `expect`. */
  readonly revision: string | null;
};

export type QualityCriterion = QualityReadBase & {
  readonly criterion: QualityCriterionLine | null;
  readonly revision: string | null;
};

export type QualityCriteriaPreview = QualityReadBase & {
  readonly deterministic: boolean;
  readonly changes: readonly { readonly criterion: string }[];
};

export type QualityEvalRuns = QualityReadBase & {
  readonly runs: readonly QualityRunLine[];
  readonly truncated: boolean;
};

export type QualityEvalRun = QualityReadBase & { readonly run: QualityRunLine | null };

export type QualityTrends = QualityReadBase & {
  readonly series: readonly { readonly dataset: string }[];
  /** The baseline moves an agent's tool recorded, newest first. */
  readonly moves: readonly QualityBaselineMove[];
};

export type QualityCases = QualityReadBase & {
  readonly datasets: readonly { readonly name: string }[];
};

/**
 * One read of a dataset version's held-out cases. `version` is the one its record is filed
 * under; a field the record does not hold in its own type is absent.
 */
export type QualityHoldoutUse = {
  readonly version: string;
  readonly at?: string;
  readonly split?: "test" | "holdout";
  readonly purpose?: string;
  readonly via?: string;
  readonly runId?: string;
  readonly change?: string;
};

export type QualityHoldoutUses = QualityReadBase & {
  readonly dataset: string;
  readonly uses: readonly QualityHoldoutUse[];
};

export type QualityChanges = QualityReadBase & {
  readonly changes: readonly QualityChangeLine[];
};

export type QualityChange = QualityReadBase & { readonly change: QualityChangeLine | null };

/** How many labelled cases fell in one bucket; the example case ids need content access. */
export type QualityAgreementCount = {
  readonly count: number;
  readonly exemplars?: readonly string[];
};

/**
 * How far one grader agrees with people's labels: figures, and nothing else of the report
 * they come from. A figure the report does not hold in its own type is absent.
 */
export type QualityAgreementReport = {
  readonly name?: string;
  readonly kind?: "deterministic" | "llm_judge" | "registry";
  readonly total?: number;
  readonly graded?: number;
  readonly agreements?: number;
  readonly agreementRate?: number;
  readonly agreementInterval?: { readonly lower: number; readonly upper: number };
  readonly kappa?: number;
  readonly scoreMae?: { readonly mae: number; readonly count: number };
  readonly falsePositives?: QualityAgreementCount;
  readonly falseNegatives?: QualityAgreementCount;
  readonly abstained?: QualityAgreementCount;
  readonly errors?: QualityAgreementCount;
  readonly at?: string | null;
  readonly note?: string;
};

export type QualityAgreement = QualityReadBase & {
  readonly grader: string;
  readonly report: QualityAgreementReport | null;
};

export type QualityProof = QualityReadBase & {
  readonly run: string;
  readonly session: string | null;
  readonly claims: readonly Readonly<Record<string, unknown>>[];
  readonly proof: QualityProofSummary;
};

const Q = "/api/v1/harnesses/{h}/quality";

const QUALITY_READ = { receipt: "none", idempotency: "none", request: "noBody" } as const;

const QUALITY_WRITE = {
  receipt: "harness",
  idempotency: "accepted",
  response: "commandAccepted",
} as const;

/** Why a command that names a file has no twin: a file path is not a placeholder. */
const FILE_ARGUMENT =
  "The command takes a file on Home's computer, which no command template can name.";

const QUALITY_OPERATIONS = [
  {
    id: "quality.overview.get",
    method: "GET",
    path: Q,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityOverview",
    cliTwin: null,
    noTwinReason: "`crewhaus criteria list` and `crewhaus eval-report history` show its parts.",
    qualifiers: [],
  },
  {
    id: "quality.criteria.list",
    method: "GET",
    path: `${Q}/criteria`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityCriteria",
    cliTwin: { argv: ["criteria", "list"] },
    qualifiers: [],
  },
  {
    id: "quality.criteria.get",
    method: "GET",
    path: `${Q}/criteria/{criterion}`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityCriterion",
    cliTwin: { argv: ["criteria", "show", "{criterion}"] },
    qualifiers: [],
  },
  {
    id: "quality.criteria.save",
    method: "POST",
    path: `${Q}/criteria`,
    permission: "h.quality.edit",
    ...QUALITY_WRITE,
    request: "qualityCriteriaSave",
    cliTwin: null,
    noTwinReason: `${FILE_ARGUMENT} \`crewhaus criteria apply <edits-file> --expect <revision>\` makes the same edits.`,
    qualifiers: [],
    modelBound: {
      confirmName: { none: true, reason: "Compared with the harness's name; no model reads it." },
    },
  },
  {
    id: "quality.criteria.preview",
    method: "POST",
    path: `${Q}/criteria/preview`,
    permission: "h.read",
    receipt: "none",
    idempotency: "none",
    noReceiptReason: "A preview compares the edited criteria in memory and writes nothing.",
    request: "qualityCriteriaPreviewRequest",
    response: "qualityCriteriaPreview",
    cliTwin: null,
    noTwinReason: `${FILE_ARGUMENT} \`crewhaus criteria preview <edits-file>\` shows the same impact.`,
    qualifiers: [],
  },
  {
    id: "quality.evalruns.list",
    method: "GET",
    path: `${Q}/runs`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityEvalRuns",
    cliTwin: { argv: ["eval-report", "history"] },
    qualifiers: [],
  },
  {
    id: "quality.evalruns.get",
    method: "GET",
    path: `${Q}/runs/{run}`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityEvalRun",
    cliTwin: null,
    noTwinReason:
      "`crewhaus eval-report export --runs <run-dir> --format jsonl` writes the same rows, unmasked.",
    qualifiers: [],
  },
  {
    id: "quality.trends.get",
    method: "GET",
    path: `${Q}/trends`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityTrends",
    cliTwin: { argv: ["eval-report", "trends"] },
    qualifiers: [],
  },
  {
    id: "quality.evals.run",
    method: "POST",
    path: `${Q}/evals`,
    permission: "h.eval.run",
    ...QUALITY_WRITE,
    request: "qualityEvalsRun",
    cliTwin: null,
    noTwinReason: `${FILE_ARGUMENT} \`crewhaus eval crewhaus.yaml --dataset <file> --graders <file>\` runs the same checks.`,
    qualifiers: [],
  },
  {
    id: "quality.baselines.pin",
    method: "POST",
    path: `${Q}/baselines`,
    permission: "h.quality.edit",
    ...QUALITY_WRITE,
    request: "qualityBaselinePin",
    cliTwin: { argv: ["eval-report", "baseline", "set", "{evalRun}"] },
    qualifiers: [],
    modelBound: {
      confirmName: { none: true, reason: "Compared with the harness's name; no model reads it." },
    },
  },
  {
    id: "quality.baselines.rebaseline",
    method: "POST",
    path: `${Q}/baselines/rebaseline`,
    permission: "h.quality.edit",
    ...QUALITY_WRITE,
    request: "qualityRebaseline",
    cliTwin: null,
    noTwinReason: `${FILE_ARGUMENT} \`crewhaus eval crewhaus.yaml --rebaseline --reason <code>\` starts a new reference.`,
    qualifiers: [],
  },
  {
    id: "quality.cases.list",
    method: "GET",
    path: `${Q}/cases`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityCases",
    cliTwin: { argv: ["datasets", "list"] },
    qualifiers: [],
  },
  {
    id: "quality.holdouts.create",
    method: "POST",
    path: `${Q}/holdouts`,
    permission: "h.data.write",
    ...QUALITY_WRITE,
    request: "qualityHoldoutCreate",
    cliTwin: { argv: ["datasets", "holdout", "{dataset}", "--fraction", "{fraction}"] },
    qualifiers: [],
  },
  {
    id: "quality.holdouts.uses",
    method: "GET",
    path: `${Q}/holdouts/{dataset}`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityHoldoutUses",
    cliTwin: { argv: ["datasets", "uses", "{dataset}"] },
    qualifiers: [],
  },
  {
    id: "quality.changes.list",
    method: "GET",
    path: `${Q}/changes`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityChanges",
    cliTwin: { argv: ["changes", "list"] },
    qualifiers: [],
  },
  {
    id: "quality.changes.get",
    method: "GET",
    path: `${Q}/changes/{chg}`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityChange",
    cliTwin: { argv: ["changes", "show", "{chg}"] },
    qualifiers: [],
  },
  {
    id: "quality.changes.create",
    method: "POST",
    path: `${Q}/changes`,
    permission: "h.quality.edit",
    ...QUALITY_WRITE,
    request: "qualityChangeCreate",
    cliTwin: null,
    noTwinReason: `${FILE_ARGUMENT} \`crewhaus changes propose --from <file>\` records the same change.`,
    qualifiers: [],
  },
  {
    id: "quality.changes.check",
    method: "POST",
    path: `${Q}/changes/{chg}/check`,
    permission: "h.quality.edit",
    ...QUALITY_WRITE,
    request: "qualityChangeCheck",
    cliTwin: { argv: ["changes", "check", "{chg}"] },
    qualifiers: ["class"],
  },
  {
    id: "quality.changes.adopt",
    method: "POST",
    path: `${Q}/changes/{chg}/adopt`,
    permission: "h.spec.edit",
    ...QUALITY_WRITE,
    request: "qualityChangeAdopt",
    cliTwin: { argv: ["changes", "adopt", "{chg}", "--expect", "{rev}"] },
    qualifiers: ["class"],
  },
  {
    id: "quality.changes.decline",
    method: "POST",
    path: `${Q}/changes/{chg}/decline`,
    permission: "h.quality.edit",
    ...QUALITY_WRITE,
    request: "qualityChangeDecline",
    cliTwin: { argv: ["changes", "decline", "{chg}", "--reason", "{changeReason}"] },
    qualifiers: [],
  },
  {
    id: "quality.changes.withdraw",
    method: "POST",
    path: `${Q}/changes/{chg}/withdraw`,
    permission: "h.quality.edit",
    ...QUALITY_WRITE,
    request: "qualityChangeWithdraw",
    cliTwin: { argv: ["changes", "withdraw", "{chg}"] },
    qualifiers: [],
  },
  {
    id: "quality.changes.rollback",
    method: "POST",
    path: `${Q}/changes/{chg}/rollback`,
    permission: "h.deploy",
    ...QUALITY_WRITE,
    request: "qualityChangeRollback",
    cliTwin: { argv: ["changes", "rollback", "{chg}", "--expect", "{rev}"] },
    qualifiers: ["class"],
  },
  {
    id: "quality.agreement.get",
    method: "GET",
    path: `${Q}/graders/{grader}/agreement`,
    permission: "h.read",
    ...QUALITY_READ,
    response: "qualityAgreement",
    cliTwin: null,
    noTwinReason: `${FILE_ARGUMENT} \`crewhaus graders test --golden <golden-file>\` measures it again.`,
    qualifiers: ["content-fields"],
  },
  {
    id: "quality.proof.get",
    method: "GET",
    path: "/api/v1/runs/{run}/proof",
    permission: "h.read.content",
    ...QUALITY_READ,
    response: "qualityProof",
    cliTwin: null,
    noTwinReason:
      "`crewhaus provability show --session <session> --json` shows it, by the run's session.",
    qualifiers: [],
  },
] as const satisfies readonly OperationRow[];

export const QUALITY_MODULE = {
  area: "quality",
  operations: QUALITY_OPERATIONS,
  refKinds: [],
  eventFamilies: [
    {
      family: "change",
      types: [
        { type: "change.proposed", sensitivity: "internal" },
        { type: "change.checking", sensitivity: "internal" },
        { type: "change.checked", sensitivity: "internal" },
        { type: "change.awaiting", sensitivity: "internal" },
        { type: "change.adopted", sensitivity: "internal" },
        { type: "change.activated", sensitivity: "internal" },
        { type: "change.regressed", sensitivity: "internal" },
        { type: "change.kept", sensitivity: "internal" },
        { type: "change.rolled_back", sensitivity: "internal" },
        { type: "change.declined", sensitivity: "internal" },
        { type: "change.withdrawn", sensitivity: "internal" },
        { type: "change.superseded", sensitivity: "internal" },
        { type: "change.failed", sensitivity: "internal" },
      ],
    },
    {
      family: "evalrun",
      types: [{ type: "evalrun.recorded", sensitivity: "internal" }],
    },
  ],
  machines: {
    change: {
      states: [...CHANGE_STATES],
      // `adopted` is an entry only for a command-line write-back, which adopts in one step.
      entry: ["proposed", "adopted"],
      terminal: ["kept", "rolled-back", "declined", "withdrawn", "superseded"],
      transitions: {
        proposed: ["checking", "withdrawn", "superseded"],
        checking: ["checked", "failed"],
        // A check that could not run can be run again.
        failed: ["checking", "withdrawn"],
        // A pass opens a decision; an edited change goes back to proposed.
        checked: ["awaiting-decision", "proposed", "withdrawn", "declined"],
        "awaiting-decision": ["adopted", "declined", "superseded"],
        adopted: ["activated", "rolled-back"],
        activated: ["monitoring"],
        // A regression in the watch is its own state: a person rolls it back or keeps it.
        monitoring: ["regressed", "kept", "rolled-back"],
        regressed: ["rolled-back", "kept"],
        kept: [],
        "rolled-back": [],
        declined: [],
        withdrawn: [],
        superseded: [],
      },
      recoveryOwner: {
        proposed: "operator",
        checking: "operator",
        checked: "operator",
        failed: "operator",
        "awaiting-decision": "operator",
        adopted: "operator",
        activated: "operator",
        monitoring: "operator",
        regressed: "operator",
        kept: "none",
        "rolled-back": "none",
        declined: "none",
        withdrawn: "none",
        superseded: "none",
      },
    },
  },
  commandKinds: [
    {
      id: "quality.criteria.save",
      permission: "h.quality.edit",
      idempotent: false,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "quality.evals.run",
      permission: "h.eval.run",
      // An eval spends model calls; a repeat runs it again.
      idempotent: false,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "quality.changes.create",
      permission: "h.quality.edit",
      idempotent: true,
      effect: "local",
      // `changes propose --from` takes a file path, which no placeholder bounds.
      cliTwin: null,
    },
    {
      id: "quality.changes.check",
      permission: "h.quality.edit",
      // A check spends model calls and a held-out use.
      idempotent: false,
      effect: "local",
      cliTwin: { argv: ["changes", "check", "{chg}"] },
    },
    {
      id: "quality.changes.adopt",
      permission: "h.spec.edit",
      idempotent: false,
      effect: "local",
      cliTwin: { argv: ["changes", "adopt", "{chg}", "--expect", "{rev}"] },
    },
    {
      id: "quality.changes.decline",
      permission: "h.quality.edit",
      idempotent: true,
      effect: "local",
      cliTwin: { argv: ["changes", "decline", "{chg}", "--reason", "{changeReason}"] },
    },
    {
      id: "quality.changes.withdraw",
      permission: "h.quality.edit",
      idempotent: true,
      effect: "local",
      cliTwin: { argv: ["changes", "withdraw", "{chg}"] },
    },
    {
      id: "quality.changes.rollback",
      permission: "h.deploy",
      idempotent: false,
      effect: "local",
      cliTwin: { argv: ["changes", "rollback", "{chg}", "--expect", "{rev}"] },
    },
    {
      id: "quality.holdouts.create",
      permission: "h.data.write",
      idempotent: false,
      effect: "local",
      cliTwin: { argv: ["datasets", "holdout", "{dataset}", "--fraction", "{fraction}"] },
    },
    {
      id: "quality.baselines.rebaseline",
      permission: "h.quality.edit",
      idempotent: false,
      effect: "local",
      // `eval --rebaseline` takes a spec, a dataset and a graders file by path.
      cliTwin: null,
    },
    {
      id: "quality.baselines.pin",
      permission: "h.quality.edit",
      idempotent: true,
      effect: "local",
      cliTwin: { argv: ["eval-report", "baseline", "set", "{evalRun}"] },
    },
  ],
  permissions: [],
  reasonCodes: { change: [...CHANGE_REASONS] },
} as const satisfies AreaModule;
