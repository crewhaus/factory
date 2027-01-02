/**
 * The quality area in Home's versioned API (#519): how a harness knows its answers are
 * good. Reads fold what the harness folder already holds (the eval index's tail, one
 * run's results, the pinned baselines and an agent's recorded moves of them, the graders
 * file and its history, the spec, the change records and their check evidence, the
 * held-out use logs, the agreement reports and the proof bundles), every file contained
 * to the harness and read only when it is a regular file, without waiting, and answer
 * `{present, note, verb}` with a reason when they found nothing. No read writes.
 *
 * Writes are harness commands: one receipt each. A refusal Home decides before acting
 * (a permission, a typed name, a stale revision, a change that cannot move from where
 * it is, a protected criterion a pin would change) writes none; one only the act itself
 * finds (a record that moved in between, a job the supervisor would not queue) settles
 * its receipt as rejected. A criteria save, a change's creation, decline or withdrawal
 * and a pin act in place; a held-out split, a check, an adoption, a rollback, an eval
 * and a re-anchor run as a Home job that runs the CLI's own verb with a command line
 * built from a closed vocabulary. Before a check with live confirmation, an adoption or
 * a rollback starts, Home decides from its own records whether the caller holds the
 * class it needs (`./quality-decide.ts`); a re-anchor, and an eval's own promotion over
 * a protected criterion, are the owner's, and only a job whose handler decided that
 * carries the standing to make them.
 *
 * Every writer first brings the change records up to date (the watch, including a
 * regression against a change's base run) and receipts an agent's recorded baseline
 * moves; the `quality-changes` sweep does the same for every live harness about once a
 * minute. The fleet card reads the `quality` projection.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ChangeSource,
  EVAL_RUN_ID_RE,
  type FleetQualitySummary,
  QUALITY_HOLDOUT_VERDICTS,
  QUALITY_PROPOSAL_RE,
  type QualityAgreementReport,
  type QualityBaselineMove,
  type QualityChangeLine,
  type QualityCheckCost,
  type QualityCriterionLine,
  type QualityHealth,
  type QualityHoldoutUse,
  type QualityHoldoutVerdict,
  type QualityProofSummary,
  type QualityRunLine,
  SESSION_ID_RE,
} from "@crewhaus/control-contract";
import {
  type ChangeAdoptionRow,
  readChangeAdoptions,
  readDeployments,
  withMutatingLease,
} from "@crewhaus/control-records";
import { type Projection, outcomeOf } from "@crewhaus/control-service";
import {
  type GradersConfig,
  type GradersEdit,
  type GradersEditResult,
  GradersEditsSchema,
  GradersRuleError,
  applyGradersEdits,
  criteriaChanged,
  gradersConfigHash,
  kindOfGraderSpec,
} from "@crewhaus/eval-grader";
import {
  type RunIndexEntry,
  clearedPinOf,
  clearedPinRefusal,
  latestRunIndexEntries,
  lineageOfEntry,
  lookupBaseline,
  parseRunIndex,
  protectedDigestChanges,
  protectedPinChanges,
  readBaselineMoveReceipts,
  readBaselineMoves,
  untoldPinOf,
} from "@crewhaus/eval-report";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { BUNDLE_DIR_CANDIDATES, entryFileFor } from "@crewhaus/harness-supervisor";
import {
  QUALITY_CHANGE_JOB_KIND,
  type QualityChangeJob,
  qualityChangeArgv,
} from "@crewhaus/harness-supervisor/job-kinds";
import { SUPPORT_MANIFEST, featureSupport } from "@crewhaus/ir/support";
import {
  CRITERIA_APPLY_CMD,
  type ChangeRow,
  DECLINE_FROM,
  type EffectiveChange,
  WITHDRAW_FROM,
  appendCriteriaHistory,
  createChange,
  declineChange,
  deploymentViewOf,
  effectiveChangeState,
  gradersRevision,
  hasUnreceiptedMoves,
  nextCommandsOf,
  observeChanges,
  observeInputs,
  readChange,
  readChanges,
  readCriteriaHistory,
  reconcileBaselineMoves,
  requiredClassFor,
  rollbackClassOf,
  verifiedEvidence,
  watchSignals,
  withdrawChange,
} from "@crewhaus/quality-service";
import { criteriaRowsOf } from "@crewhaus/quality-service/criteria-rows";
import { parseYamlOnly } from "@crewhaus/spec-patch/commit";
import {
  chainUnchanged,
  openForReadSync,
  recordChain,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import { pinBaseline } from "../actions";
import { isPerson, mayMoveBars } from "../bars";
import { criteriaLoosenings, newlyMaskedSpan } from "../builders";
import {
  GRADERS,
  GRADERS_NOT_PARSED,
  type Read,
  isRegular,
  parseGraders,
  readGradersText,
} from "../checks-file";
import { MAX_TEXT_BYTES } from "../constants";
import { readEvalIndex, readPinnedBaselines } from "../eval-files";
import { evalArgv, launchOffers } from "../eval-inputs";
import { isRunId } from "../evals";
import { HttpError } from "../http";
import { readJsonCapped, readTextCapped, readTextTail } from "../jsonl";
import { ownMarksWords, placeOfHit } from "../masked-values";
import { sessionWithheld } from "../people-marks";
import { MAX_PROOF_BYTES, type ProofHarness, proofTenants, proofView } from "../proofs";
import { resolveContained, resolveInside } from "../safety";
import type { Sweep } from "../scheduler-host";
import {
  SPEC_SECURITY_PERMISSION,
  UNREADABLE_SPEC_REFUSAL,
  UNREADABLE_TEXT_REFUSAL,
  securityNeedOf,
} from "../spec-edit";
import { readSpecFile } from "../spec-read";
import { bundleCompiledWith } from "../spec-view";
import { type HomePorts, step } from "../sweeps";
import type { HomeAreaRuntime } from "./areas";
import { readCompiledWith } from "./compiler";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { type QualityDecideClass, requireDecider } from "./quality-decide";
import {
  agreementReportOf,
  holdoutUseOf,
  observedCountsOf,
  runEntryOf,
  useVersionOf,
} from "./quality-fields";
import { harnessOf, liveDirOr409 } from "./resolve";
import { peopleRefused, peopleWithheld, runOf } from "./runs";
import { acceptedAnswer, submitCommand } from "./submit";

// ---------------------------------------------------------------------------
// Where things are, and how much of them is read
// ---------------------------------------------------------------------------

const EVALS = [".crewhaus", "evals"] as const;
/** The most of the eval index's tail a read folds. */
export const QUALITY_INDEX_TAIL_BYTES = 2 * 1024 * 1024;
/** The most runs a list answers. */
const RUN_LIST_MAX = 200;
/** The most change rows a read shows. */
const CHANGE_LIST_MAX = 200;

const RUN_CHECKS =
  "crewhaus eval crewhaus.yaml --dataset eval/dataset.jsonl --graders eval/graders.yaml";

/** Every file a quality read opens, by its harness-relative path: what a work count counts. */
export type QualityReader = {
  text(path: string, maxBytes: number): { text: string; truncated: boolean };
  tail(path: string, maxBytes: number): { text: string; truncated: boolean };
};

/** The reader Home uses: regular files only, never waiting. */
export const QUALITY_FILES: QualityReader = { text: readTextCapped, tail: readTextTail };

/**
 * The runs of the eval index's newest lines, contained to the harness and read only as a
 * regular file. A line that is no run ({@link runEntryOf}) is skipped.
 */
export function readIndexTail(
  dir: string,
  files: QualityReader = QUALITY_FILES,
): Read<RunIndexEntry[]> {
  const path = resolveInside(dir, [...EVALS, "index.jsonl"]);
  if (path === undefined)
    return { state: "unreadable", reason: "the eval folder is outside the harness" };
  const regular = isRegular(path);
  if (regular === undefined) return { state: "absent" };
  if (!regular)
    return { state: "unreadable", reason: ".crewhaus/evals/index.jsonl is not a regular file" };
  const { text, truncated } = files.tail(path, QUALITY_INDEX_TAIL_BYTES);
  try {
    const runs = parseRunIndex(text).flatMap((line) => runEntryOf(line) ?? []);
    return { state: "present", value: runs, truncated };
  } catch (err) {
    return { state: "unreadable", reason: err instanceof Error ? err.message : String(err) };
  }
}

/** The spec as plain data, or `undefined` when it cannot be read or parsed. */
function specDocOf(dir: string): Record<string, unknown> | undefined {
  const path = resolveContained(dir, "crewhaus.yaml");
  const text = path === undefined ? undefined : readSpecFile(path);
  if (text === undefined) return undefined;
  try {
    const doc = parseYamlOnly(text);
    return doc !== null && typeof doc === "object" && !Array.isArray(doc)
      ? (doc as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function mtimeMs(path: string | undefined): number | undefined {
  if (path === undefined) return undefined;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** What an error says, whatever was thrown. */
const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A line break of any kind, and the space after it. */
const LINE_BREAK_RE = /[\r\n\u2028\u2029]\s*/g;

/**
 * Words a refusal takes from a file or a service, in one line, with this harness's own
 * secret values replaced by their names. Names a caller types back to confirm do not pass
 * here: they are compared as they are.
 */
const said = (ctx: V1Context, dir: string, text: string): string =>
  ctx.deps.harnessScrub(dir)(text).replace(LINE_BREAK_RE, " ");

/** {@link said}, for a list. */
const saidEach = (ctx: V1Context, dir: string, texts: readonly string[]): string[] => {
  const scrub = ctx.deps.harnessScrub(dir);
  return texts.map((text) => scrub(text).replace(LINE_BREAK_RE, " "));
};

// ---------------------------------------------------------------------------
// Runs and changes, as the views show them
// ---------------------------------------------------------------------------

/**
 * One index entry as a run line. Counts come from the entry: a count it does not record
 * is left out, never shown as zero. `stale` says the spec or the checks file was saved
 * after the run (by the files' times).
 */
export function runLineOf(entry: RunIndexEntry, changedAt?: number): QualityRunLine {
  const measured = entry.measuredCount;
  const passed =
    measured !== undefined && Number.isFinite(entry.passRate)
      ? Math.round(entry.passRate * measured)
      : undefined;
  const ts = Date.parse(entry.ts);
  return {
    runId: entry.runId,
    ts: entry.ts,
    dataset: entry.datasetName,
    ...(passed !== undefined && measured !== undefined
      ? { passed, failed: Math.max(0, measured - passed) }
      : {}),
    ...(entry.notMeasuredCount !== undefined ? { notMeasured: entry.notMeasuredCount } : {}),
    total: entry.sampleCount,
    ...(entry.partial === true ? { partial: true } : {}),
    ...(changedAt !== undefined && Number.isFinite(ts) && changedAt > ts ? { stale: true } : {}),
    ...(entry.purpose !== undefined ? { purpose: entry.purpose } : {}),
  };
}

/** When the spec or the checks file was last saved, whichever is later. */
function changedAtOf(dir: string): number | undefined {
  const times = [
    mtimeMs(resolveContained(dir, "crewhaus.yaml")),
    mtimeMs(resolveInside(dir, [...GRADERS])),
  ].filter((t): t is number => t !== undefined);
  return times.length === 0 ? undefined : Math.max(...times);
}

type ChangesView = {
  readonly state: "present" | "absent" | "unreadable";
  readonly reason?: string;
  readonly rows: readonly ChangeRow[];
  readonly lines: readonly QualityChangeLine[];
};

/** A recorded holdout verdict, as the contract names it; anything else is left out. */
function holdoutOf(row: ChangeRow): QualityHoldoutVerdict | undefined {
  const verdict = row.verdict?.holdout;
  return (QUALITY_HOLDOUT_VERDICTS as readonly unknown[]).includes(verdict)
    ? (verdict as QualityHoldoutVerdict)
    : undefined;
}

/** A dollar figure from evidence: a number, or "cost unknown" (never 0 for unpriced). */
function usdOf(value: unknown): number | "cost unknown" {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : "cost unknown";
}

/**
 * What checking a change cost, from its evidence read through its `evidenceRef` and
 * checked against its `evidenceDigest`; `undefined` when it has none that verifies.
 */
async function checkCostOf(dir: string, row: ChangeRow): Promise<QualityCheckCost | undefined> {
  if (row.evidenceRef === undefined) return undefined;
  const verified = await verifiedEvidence(dir, row);
  if (!verified.ok) return undefined;
  const cost = (verified.evidence as { cost?: { agentUsd?: unknown; judgeUsd?: unknown } }).cost;
  if (cost === undefined || cost === null || typeof cost !== "object") return undefined;
  return { agentUsd: usdOf(cost.agentUsd), judgeUsd: usdOf(cost.judgeUsd) };
}

/** A change row's line: its effective state, the watch's signal and its next commands. */
function changeLineOf(
  row: ChangeRow,
  effective: EffectiveChange | undefined,
  cost: QualityCheckCost | undefined,
): QualityChangeLine {
  const regressedRun = row.regressedRun ?? effective?.regressedRun;
  const holdout = holdoutOf(row);
  const display = effective?.display ?? row.state;
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    state: row.state,
    effective: display,
    at: row.at,
    ...(regressedRun !== undefined ? { regressedRun } : {}),
    ...(holdout !== undefined ? { holdout } : {}),
    ...(cost !== undefined ? { cost } : {}),
    next:
      effective?.regressedRun !== undefined && row.state === "monitoring"
        ? nextCommandsOf({ ...row, state: "regressed" }, effective.decision)
        : nextCommandsOf(row, effective?.decision),
  };
}

/** Every change row, newest last, with what a reader shows for each. Writes nothing. */
export async function changesView(dir: string, now: number): Promise<ChangesView> {
  const read = readChanges(dir);
  if (read.state === "absent") return { state: "absent", rows: [], lines: [] };
  if (read.state === "unreadable")
    return { state: "unreadable", reason: read.reason, rows: [], lines: [] };
  const rows = read.rows.slice(-CHANGE_LIST_MAX);
  // What the watch says now, before a writer records it: read, never written.
  const inputs = await observeInputs(dir, { audit: false });
  const deployments = readDeployments(dir);
  const views =
    deployments.state === "present"
      ? deployments.records.flatMap((r) => {
          const v = deploymentViewOf(r);
          return v === undefined ? [] : [v];
        })
      : [];
  const decisions = readChangeAdoptions(dir);
  const adoptions: readonly ChangeAdoptionRow[] =
    decisions.state === "present" ? decisions.rows : [];
  const effective = effectiveChangeState(
    rows,
    views,
    adoptions,
    now,
    watchSignals(rows, inputs, now),
  );
  const byChg = new Map(effective.map((e) => [e.chg, e]));
  const lines: QualityChangeLine[] = [];
  for (const row of rows) {
    lines.push(changeLineOf(row, byChg.get(row.id), await checkCostOf(dir, row)));
  }
  return { state: "present", rows, lines };
}

// ---------------------------------------------------------------------------
// Proof evidence
// ---------------------------------------------------------------------------

/** What a proof summary says while the harness's build can't tell whether proof checks run. */
const PROOF_UNKNOWN = "It can't be told yet whether proof checks run.";
/** Why, for a spec whose type this release has no record of. The type's own text is not quoted. */
const TYPE_UNKNOWN = "This version of CrewHaus does not know this harness's type.";

/** Whether a spec's `provability` value turns proof checks off: absent, `off`, or level `off`. */
function provabilityOff(value: unknown): boolean {
  if (value === undefined || value === "off") return true;
  return (
    typeof value === "object" && value !== null && (value as { level?: unknown }).level === "off"
  );
}

/**
 * Whether this harness's answers can carry proof evidence, and why not: proof checks off,
 * accepted but not wired for its shape, rejected by its shape, kept outside the harness's
 * folder, or not known yet from its build, with the command that finds out when there is
 * one. `measured` only when the build is known to run them.
 */
export function proofSummaryOf(
  dir: string,
  shape: string,
  compiledWith: string | undefined,
): QualityProofSummary {
  const doc = specDocOf(dir);
  if (doc === undefined) {
    return { state: "unreadable", note: "Couldn't read the spec, so proof checks can't be told." };
  }
  if (provabilityOff(doc["provability"])) {
    return { state: "not-declared", note: "Proof checks are off for this harness." };
  }
  const target = typeof doc["target"] === "string" ? doc["target"] : shape;
  const support = featureSupport({
    shape: target,
    declared: [{ feature: "provability", path: "provability" }],
    ...(compiledWith !== undefined ? { compiledWith } : {}),
  });
  const answer = support.features.find((f) => f.feature === "provability");
  const status = answer?.status;
  if (status === "unwired") {
    return { state: "unwired", note: `Proof checks aren't wired for ${target} harnesses yet.` };
  }
  if (status === "rejected") {
    return { state: "rejected", note: "Proof checks aren't available for this harness type." };
  }
  const tenants = proofTenants(dir, target);
  if (tenants !== undefined && !tenants.readable) {
    return {
      state: "unreadable",
      note: "Proof records are kept outside this harness's folder, so Home can't read them. Set CREWHAUS_TENANTS_ROOT=.crewhaus/tenants.",
    };
  }
  if (status === "wired" || status === "degraded") {
    return { state: "measured", note: "Proof checks run on this harness's answers." };
  }
  if (!SUPPORT_MANIFEST.shapes.includes(target)) {
    return { state: "unknown", note: `${PROOF_UNKNOWN} ${TYPE_UNKNOWN}` };
  }
  return {
    state: "unknown",
    note: answer?.reason !== undefined ? `${PROOF_UNKNOWN} ${answer.reason}` : PROOF_UNKNOWN,
    ...(answer?.verb !== undefined ? { verb: answer.verb } : {}),
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function read200(body: Record<string, unknown>, dir: string) {
  return { status: 200, body, scrubDir: dir } as const;
}

function harnessDir(ctx: V1Context): { readonly entry: HangarHarnessEntry; readonly dir: string } {
  const entry = harnessOf(ctx);
  return { entry, dir: liveDirOr409(entry) };
}

/** The harness's health word, from its latest live run and its watched changes. */
export function healthOf(latest: QualityRunLine | undefined, regressed: boolean): QualityHealth {
  if (regressed) return "regressed";
  if (latest === undefined || latest.partial === true || latest.passed === undefined)
    return "not_measured";
  if (latest.stale === true) return "stale";
  return "healthy";
}

/**
 * `QualityOverview`: the criteria counts, each lineage's latest live run, the watched and
 * open changes, the proof summary, and the health word. Opens the index tail, the
 * graders file, the spec and the changes ledger, and nothing else.
 */
export async function qualityOverviewOf(
  entry: HangarHarnessEntry,
  dir: string,
  now: number,
  files: QualityReader = QUALITY_FILES,
) {
  const graders = readGradersText(dir, files);
  const config = graders.state === "present" ? parseGraders(graders.value) : undefined;
  const criteria =
    config === undefined
      ? null
      : {
          total: (config.criteria ?? []).length,
          protected: (config.criteria ?? []).filter((c) => c.protected === true).length,
          observing: (config.criteria ?? []).filter((c) => c.mode === "observe").length,
        };
  const index = readIndexTail(dir, files);
  const changedAt = changedAtOf(dir);
  const latest =
    index.state === "present"
      ? latestRunIndexEntries(index.value.filter((e) => e.purpose === undefined)).map((e) =>
          runLineOf(e, changedAt),
        )
      : [];
  const changes = await changesView(dir, now);
  const open = changes.lines.filter((c) =>
    [
      "proposed",
      "checking",
      "checked",
      "failed",
      "awaiting-decision",
      "adopted",
      "activated",
      "monitoring",
      "regressed",
    ].includes(c.state),
  );
  const newest = [...latest].sort((a, b) => (a.ts < b.ts ? 1 : -1))[0];
  const health = healthOf(
    newest,
    open.some(
      (c) => c.regressedRun !== undefined && (c.state === "monitoring" || c.state === "regressed"),
    ),
  );
  const note =
    index.state === "unreadable"
      ? `Couldn't read the eval history: ${index.reason}.`
      : latest.length === 0
        ? "Not measured yet."
        : "";
  return {
    present: latest.length > 0,
    note,
    verb: latest.length === 0 ? RUN_CHECKS : null,
    harness: entry.id,
    health,
    criteria,
    latest,
    changes: open,
    proof: proofSummaryOf(dir, entry.target, readCompiledWith(entry)),
    freshness: "direct-fold" as const,
    asOf: new Date(now).toISOString(),
  };
}

const overview: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  return read200(await qualityOverviewOf(entry, dir, ctx.deps.now()), dir);
};

type Observed = NonNullable<QualityCriterionLine["observed"]>;

/**
 * What an observing criterion would have failed, for each one the checks hold, by its id:
 * from the newest counted run measured with the checks as they are now. A regrade, a
 * preview and a run that stopped early are not counted runs. The run is found and read once
 * for all of them, and only when a criterion observes.
 */
function observedByCriterion(dir: string, config: GradersConfig): ReadonlyMap<string, Observed> {
  const observing = (config.criteria ?? []).filter((c) => c.mode === "observe");
  if (observing.length === 0) return new Map();
  const each = (answer: (id: string) => Observed) =>
    new Map(observing.map((c) => [c.id, answer(c.id)]));
  const index = readIndexTail(dir);
  if (index.state === "unreadable") {
    return each(() => ({ run: null, note: "Couldn't read the eval history." }));
  }
  const hash = gradersConfigHash(config);
  const counted =
    index.state === "present"
      ? latestRunIndexEntries(index.value).filter(
          (e) => e.purpose === undefined && e.partial !== true && e.gradersHash === hash,
        )
      : [];
  const newest = counted.reduce<RunIndexEntry | undefined>(
    (best, e) => (best === undefined || Date.parse(e.ts) >= Date.parse(best.ts) ? e : best),
    undefined,
  );
  if (newest === undefined) {
    const note =
      index.state === "present" && index.truncated
        ? "No recent run has measured it with the current checks."
        : "No run has measured it with the current checks yet.";
    return each(() => ({ run: null, note }));
  }
  const path = isRunId(newest.runId)
    ? resolveInside(dir, [...EVALS, newest.runId, "results.json"])
    : undefined;
  const results = path === undefined ? undefined : readJsonCapped(path);
  // A grader measures one criterion at most: the checks file does not parse otherwise.
  const criterionOf = new Map(observing.flatMap((c) => c.measured_by.map((name) => [name, c.id])));
  const counts = observedCountsOf(results, criterionOf);
  if (counts === undefined) {
    const note = "Couldn't read the newest run's results.";
    return each(() => ({ run: newest.runId, note }));
  }
  return each((id) => ({
    run: newest.runId,
    ...(counts.get(id) ?? { graded: 0, wouldFail: 0 }),
    note: "",
  }));
}

const criteriaList: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const graders = readGradersText(dir);
  if (graders.state !== "present") {
    return read200(
      {
        present: false,
        note:
          graders.state === "absent"
            ? "No criteria yet. Criteria say what a good answer looks like."
            : `Couldn't read the checks: ${graders.reason}.`,
        verb: "crewhaus criteria list",
        criteria: [],
        revision: null,
      },
      dir,
    );
  }
  const config = parseGraders(graders.value);
  if (config === undefined) {
    return read200(
      {
        present: false,
        note: GRADERS_NOT_PARSED,
        verb: "crewhaus criteria lint",
        criteria: [],
        revision: gradersRevision(graders.value),
      },
      dir,
    );
  }
  const rows = criteriaRowsOf(config, specDocOf(dir), readCriteriaHistory(dir));
  const observed = observedByCriterion(dir, config);
  const observedOf = (row: (typeof rows)[number]) => {
    const answer = row.source === "graders" ? observed.get(row.id) : undefined;
    return answer === undefined ? {} : { observed: answer };
  };
  const criteria = rows.map((row) => ({
    id: row.id,
    source:
      row.source === "graders" ? "criteria" : row.source === "implicit" ? "grader" : "in-loop",
    title:
      row.title ??
      (row.source === "implicit"
        ? "No description yet"
        : row.source === "spec"
          ? "Checked during every run"
          : row.id),
    mode: row.mode,
    protected: row.protected,
    kinds: row.kinds,
    revision: row.revision,
    ...observedOf(row),
  }));
  return read200(
    {
      present: criteria.length > 0,
      note:
        criteria.length > 0 ? "" : "No criteria yet. Criteria say what a good answer looks like.",
      verb: "crewhaus criteria list",
      criteria,
      graders: config.graders.map((g) => ({ name: g.name, kind: kindOfGraderSpec(g) ?? "custom" })),
      revision: gradersRevision(graders.value),
    },
    dir,
  );
};

const criteriaGet: V1Handler = async (ctx) => {
  const answer = (await criteriaList(ctx)) as {
    status: number;
    body: Record<string, unknown>;
    scrubDir: string;
  };
  const id = String(ctx.params["criterion"]);
  const list = answer.body["criteria"] as ReadonlyArray<{ readonly id: string }>;
  const criterion = list.find((c) => c.id === id) ?? null;
  return read200(
    {
      present: criterion !== null,
      note: criterion !== null ? "" : `No criterion "${id}" in eval/graders.yaml.`,
      verb: `crewhaus criteria show ${id}`,
      criterion,
      revision: answer.body["revision"] ?? null,
    },
    answer.scrubDir,
  );
};

const evalRunsList: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const index = readIndexTail(dir);
  const changedAt = changedAtOf(dir);
  const entries = index.state === "present" ? index.value : [];
  const runs = entries
    .slice(-RUN_LIST_MAX)
    .reverse()
    .map((e) => runLineOf(e, changedAt));
  return read200(
    {
      present: runs.length > 0,
      note:
        index.state === "unreadable"
          ? `Couldn't read the eval history: ${index.reason}.`
          : runs.length === 0
            ? "Not measured yet."
            : "",
      verb: runs.length === 0 ? RUN_CHECKS : "crewhaus eval-report history",
      runs,
      truncated: entries.length > RUN_LIST_MAX || (index.state === "present" && index.truncated),
    },
    dir,
  );
};

const evalRunGet: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const runId = String(ctx.params["run"]);
  const index = readIndexTail(dir);
  const entry =
    index.state === "present" && EVAL_RUN_ID_RE.test(runId)
      ? [...index.value].reverse().find((e) => e.runId === runId)
      : undefined;
  return read200(
    {
      present: entry !== undefined,
      note: entry !== undefined ? "" : `No eval run ${runId} in this harness's recent history.`,
      verb: "crewhaus eval-report history",
      run: entry === undefined ? null : runLineOf(entry, changedAtOf(dir)),
    },
    dir,
  );
};

const trends: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const index = readIndexTail(dir);
  const entries = index.state === "present" ? latestRunIndexEntries(index.value) : [];
  const { trendSeries } = await import("../evals-ops");
  let pinned = new Set<string>();
  const evals = resolveInside(dir, [...EVALS]);
  if (evals !== undefined) {
    try {
      pinned = new Set(Object.values(readPinnedBaselines(evals)).map((b) => b.runId));
    } catch {
      pinned = new Set();
    }
  }
  const series = trendSeries(entries, pinned).map((s) => ({ ...s, dataset: s.datasetName }));
  const moves = evals === undefined ? [] : baselineMovesOf(evals);
  return read200(
    {
      present: series.length > 0,
      note:
        index.state === "unreadable"
          ? `Couldn't read the eval history: ${index.reason}.`
          : series.length === 0
            ? "Not measured yet."
            : "",
      verb: "crewhaus eval-report trends",
      series,
      moves,
    },
    dir,
  );
};

/** The most baseline moves a trends answer lists. */
const MOVES_MAX = 50;

/**
 * The baseline pins an agent's tool moved or cleared, newest first, each with the receipt
 * the reconciler wrote for it (`null` until it has). A move known not to have landed is
 * left out: nothing moved. Both files are read contained to the evals directory, from their
 * newest end, only as regular files and without waiting.
 */
export function baselineMovesOf(evals: string): QualityBaselineMove[] {
  const { moves } = readBaselineMoves(evals);
  const { receipts } = readBaselineMoveReceipts(evals);
  return moves
    .filter((m) => m.landed ?? receipts.get(m.digest)?.landed ?? true)
    .slice(-MOVES_MAX)
    .reverse()
    .map(({ move, digest }) => {
      const receipt = receipts.get(digest);
      return {
        ts: move.ts,
        lineage: move.lineage,
        from: move.from,
        to: move.to,
        reason: move.reason,
        run: move.run ?? null,
        session: move.session ?? null,
        toolCall: receipt?.toolCall ?? null,
        receipt: receipt?.cmd ?? null,
      };
    });
}

const casesList: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const root = resolveInside(dir, [".crewhaus", "datasets"]);
  const { readdirSync } = await import("node:fs");
  let names: string[] = [];
  if (root !== undefined && existsSync(root)) {
    try {
      names = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(d.name))
        .map((d) => d.name)
        .sort();
    } catch {
      names = [];
    }
  }
  const conventional = resolveInside(dir, ["eval", "dataset.jsonl"]);
  const datasets = [
    ...(conventional !== undefined && isRegular(conventional) === true
      ? [{ name: "eval/dataset.jsonl", registered: false }]
      : []),
    ...names.map((name) => ({ name, registered: true })),
  ];
  return read200(
    {
      present: datasets.length > 0,
      note:
        datasets.length > 0
          ? ""
          : "No cases yet. Cases are the examples this harness is tested on.",
      verb: "crewhaus datasets list",
      datasets,
    },
    dir,
  );
};

const holdoutUses: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const dataset = String(ctx.params["dataset"]);
  const folder = resolveInside(dir, [".crewhaus", "datasets", dataset]);
  const uses: QualityHoldoutUse[] = [];
  let truncated = false;
  if (folder !== undefined && existsSync(folder)) {
    const { readdirSync } = await import("node:fs");
    let files: string[] = [];
    try {
      files = readdirSync(folder)
        .filter((f) => useVersionOf(f) !== undefined)
        .sort();
    } catch {
      files = [];
    }
    for (const file of files) {
      const version = useVersionOf(file);
      const path = resolveInside(dir, [".crewhaus", "datasets", dataset, file]);
      if (version === undefined || path === undefined) continue;
      const { text, truncated: cut } = readTextTail(path, 256 * 1024);
      truncated ||= cut;
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        try {
          const use = holdoutUseOf(JSON.parse(line), version);
          if (use !== undefined) uses.push(use);
        } catch {
          // A torn line is skipped; the rest still answer.
        }
      }
    }
  }
  return read200(
    {
      present: uses.length > 0,
      note: uses.length > 0 ? "" : "No held-out check: every case was seen while tuning.",
      verb: `crewhaus datasets uses ${dataset}`,
      dataset,
      uses: uses.slice(-RUN_LIST_MAX),
      truncated,
    },
    dir,
  );
};

const changesList: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const view = await changesView(dir, ctx.deps.now());
  return read200(
    {
      present: view.lines.length > 0,
      note:
        view.state === "unreadable"
          ? `Couldn't read the change records: ${view.reason}.`
          : view.lines.length > 0
            ? ""
            : "No changes yet. A proposed improvement becomes a change record to check and decide.",
      verb: "crewhaus changes list",
      changes: [...view.lines].reverse(),
    },
    dir,
  );
};

const changesGet: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const chg = String(ctx.params["chg"]);
  const view = await changesView(dir, ctx.deps.now());
  const line = view.lines.find((c) => c.id === chg) ?? null;
  return read200(
    {
      present: line !== null,
      note: line !== null ? "" : `No change ${chg} in this harness.`,
      verb: `crewhaus changes show ${chg}`,
      change: line,
    },
    dir,
  );
};

const agreementGet: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  const grader = String(ctx.params["grader"]);
  const folder = resolveInside(dir, [...EVALS, "grader-tests"]);
  let report: QualityAgreementReport | null = null;
  if (folder !== undefined && existsSync(folder)) {
    const { readdirSync } = await import("node:fs");
    let files: string[] = [];
    try {
      files = readdirSync(folder)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .reverse()
        .slice(0, 20);
    } catch {
      files = [];
    }
    for (const file of files) {
      const path = resolveInside(dir, [...EVALS, "grader-tests", file]);
      const body = path === undefined ? undefined : readJsonCapped(path, MAX_TEXT_BYTES);
      const graders = (body as { graders?: unknown } | undefined)?.graders;
      if (!Array.isArray(graders)) continue;
      const found = graders.find(
        (g) => g !== null && typeof g === "object" && (g as { name?: unknown }).name === grader,
      );
      if (found !== undefined) {
        // The figures are anyone's who may read the harness; which cases they name is content.
        const content = ctx.access.authorize("h.read.content", { harness: entry.id }).allow;
        report = agreementReportOf(
          found as Record<string, unknown>,
          (body as { at?: unknown }).at,
          content,
        );
        break;
      }
    }
  }
  return read200(
    {
      present: report !== null,
      note:
        report !== null
          ? "This is agreement, not accuracy."
          : "No agreement measured yet: test this grader against labelled cases.",
      verb: "crewhaus graders test --golden <golden-file>",
      grader,
      report,
    },
    dir,
  );
};

/** The most claims a proof answer lists. */
const PROOF_CLAIMS_MAX = 200;

/** Each claim of each answer's standing bundle: its text, rung, evidence and assumptions. */
function claimsOf(
  bundles: ReadonlyArray<{ readonly turn: number; readonly bundle: Record<string, unknown> }>,
) {
  const out: Record<string, unknown>[] = [];
  for (const { turn, bundle } of bundles) {
    const claims = Array.isArray(bundle["claims"]) ? (bundle["claims"] as unknown[]) : [];
    for (const raw of claims) {
      if (out.length >= PROOF_CLAIMS_MAX) return out;
      if (raw === null || typeof raw !== "object") continue;
      const claim = raw as Record<string, unknown>;
      const bindings = Array.isArray(claim["bindings"]) ? (claim["bindings"] as unknown[]) : [];
      const evidence = bindings.flatMap((b) => {
        if (b === null || typeof b !== "object") return [];
        const binding = b as Record<string, unknown>;
        const pick = (key: string) =>
          typeof binding[key] === "string" ? { [key]: binding[key] as string } : {};
        return [
          {
            ...pick("ref"),
            ...pick("kind"),
            ...pick("rung"),
            ...pick("excerpt"),
            ...pick("origin"),
            ...pick("checker"),
            ...pick("statement"),
            ok: binding["ok"] === true,
          },
        ];
      });
      const assumptions = bindings.flatMap((b) =>
        b !== null &&
        typeof b === "object" &&
        Array.isArray((b as Record<string, unknown>)["assumptions"])
          ? ((b as Record<string, unknown>)["assumptions"] as unknown[]).filter(
              (a): a is string => typeof a === "string",
            )
          : [],
      );
      out.push({
        turn,
        text: typeof claim["text"] === "string" ? claim["text"] : "",
        status: typeof claim["status"] === "string" ? claim["status"] : "unmet",
        rung: typeof claim["best"] === "string" ? claim["best"] : "none",
        evidence,
        assumptions,
      });
    }
  }
  return out;
}

/**
 * The session a run recorded, from the first of its rows (newest first) that names one:
 * a run records its session when it starts, so a finished run's newest row carries none.
 * A value that is not a session id counts as none.
 */
function sessionOfRun(rows: ReadonlyArray<Record<string, unknown>>): string | null {
  for (const row of rows) {
    const session = row["session"];
    if (typeof session === "string" && SESSION_ID_RE.test(session)) return session;
  }
  return null;
}

const proofGet: V1Handler = async (ctx) => {
  const found = runOf(ctx);
  const verdict = ctx.access.authorize("h.read.content", { harness: found.entry.id });
  if (!verdict.allow) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "permission",
      needs: "h.read.content",
      message: "You can see results but not answers. Ask an owner for content access.",
    });
  }
  // Before any other answer: what a run's proof says of its conversation goes with it.
  const session = sessionOfRun(found.rows);
  if (
    peopleWithheld(ctx, found, found.runId) ||
    (session !== null && sessionWithheld(ctx.deps, ctx.access, found.entry.id, found.dir, session))
  ) {
    throw peopleRefused();
  }
  const proof = proofSummaryOf(found.dir, found.entry.target, readCompiledWith(found.entry));
  if (session === null) {
    return read200(
      {
        present: false,
        note: "This run has no session yet, so it has no proof evidence yet.",
        verb: null,
        run: found.runId,
        session: null,
        claims: [],
        proof,
      },
      found.dir,
    );
  }
  // A build that can't be read says nothing about the runs before it: what they recorded
  // is still shown.
  if (proof.state !== "measured" && proof.state !== "unknown") {
    return read200(
      {
        present: false,
        note: proof.note,
        verb: null,
        run: found.runId,
        session,
        claims: [],
        proof,
      },
      found.dir,
    );
  }
  const tenants = proofTenants(found.dir, found.entry.target);
  const harness: ProofHarness = {
    id: found.entry.id,
    dir: found.dir,
    specName: found.entry.specName,
    ...(tenants !== undefined ? { tenants } : {}),
  };
  const view = proofView([harness], session);
  const claims = claimsOf(view.bundles.filter((b) => b.standing));
  const undecided = claims.length === 0 && proof.state === "unknown";
  return read200(
    {
      present: claims.length > 0,
      note:
        claims.length > 0
          ? ""
          : undecided
            ? proof.note
            : "No proof records for this run's session.",
      verb: undecided
        ? (proof.verb ?? null)
        : `crewhaus provability show --session ${session} --json`,
      run: found.runId,
      session,
      claims,
      proof,
      truncated: view.truncated,
      maxBytes: MAX_PROOF_BYTES,
    },
    found.dir,
  );
};

/**
 * The stored graders file and what a caller's edits make of it. The stored file is judged
 * before any edit, and refused in fixed words when it is no graders config. An edit is
 * refused by the rule it breaks, which names criteria and graders as the criteria list
 * does; any other refusal is told in fixed words, and the command line says more.
 */
function editedGradersOr409(
  ctx: V1Context,
  dir: string,
  stored: string,
  edits: readonly GradersEdit[],
): { readonly before: GradersConfig; readonly edited: GradersEditResult } {
  const before = parseGraders(stored);
  if (before === undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "graders_unreadable",
      message: GRADERS_NOT_PARSED,
      verb: "crewhaus criteria lint",
    });
  }
  try {
    return { before, edited: applyGradersEdits(stored, edits) };
  } catch (err) {
    const why =
      err instanceof GradersRuleError ? err.message : "they would leave no valid checks file.";
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "edits",
      message: said(ctx, dir, `The edits do not apply: ${why}`),
      verb: "crewhaus criteria preview <edits-file>",
    });
  }
}

const preview: V1Handler = async (ctx) => {
  const { dir } = harnessDir(ctx);
  const graders = readGradersText(dir);
  if (graders.state !== "present") {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: graders.state === "absent" ? "no_graders" : "graders_unreadable",
      message:
        graders.state === "absent"
          ? "This harness has no checks file to preview edits against."
          : said(ctx, dir, `Couldn't read the checks: ${graders.reason}.`),
    });
  }
  const edits = GradersEditsSchema.safeParse(ctx.body["edits"]);
  if (!edits.success) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "edits",
      message: "The edits are not criteria edits.",
    });
  }
  const { before, edited } = editedGradersOr409(ctx, dir, graders.value, edits.data);
  const changed = criteriaChanged(before, edited.config);
  // A judge regrades only from the CLI, which shows its cost first.
  const touched = new Set(changed.map((c) => c.criterion));
  const judged = edited.config.graders.some((g) => {
    const bound = (edited.config.criteria ?? []).some(
      (c) => touched.has(c.id) && c.measured_by.includes(g.name),
    );
    return bound && kindOfGraderSpec(g) === "model";
  });
  if (judged) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "needs_judge",
      message:
        "This preview needs your judge model, which costs money: run it from the command line, which shows its cost first.",
      verb: "crewhaus criteria preview <edits-file> --yes",
    });
  }
  const { paths } = criteriaLoosenings(graders.value, edited.config);
  return read200(
    {
      present: true,
      note:
        changed.length === 0
          ? "These edits change no criterion."
          : "Which criteria change, and whether the owner must make it. To see which cases change, regrade recorded answers from the command line.",
      verb: "crewhaus criteria preview <edits-file> --dataset <dataset-file>",
      deterministic: true,
      changes: changed.map((c) => ({
        criterion: c.criterion,
        added: c.before === undefined,
        removed: c.after === undefined,
      })),
      needsOwner: paths,
      gradersHash: edited.gradersHash,
    },
    dir,
  );
};

// ---------------------------------------------------------------------------
// The writer pass
// ---------------------------------------------------------------------------

/**
 * What every quality writer does first, and the sweep does on its tick: bring the change
 * records up to date (activation, the watch with each change's base run and its
 * lineage's runs, the SLO rollback) and receipt an agent's recorded baseline moves.
 * `interruptedCheck` is given only by a caller that holds the harness's mutating lease.
 */
export async function qualityWriterPass(
  dir: string,
  target: string,
  now: () => number,
  submit: Parameters<typeof reconcileBaselineMoves>[1],
  interruptedCheck?: (row: ChangeRow) => boolean,
): Promise<void> {
  if (readChanges(dir).state === "present") {
    const inputs = await observeInputs(dir);
    await observeChanges({
      harnessDir: dir,
      now,
      baseOf: inputs.baseOf,
      undecided: inputs.undecided,
      runsOf: inputs.runsOf,
      audit: inputs.audit,
      ...(interruptedCheck !== undefined ? { interruptedCheck } : {}),
    });
  }
  if (hasUnreceiptedMoves(dir)) {
    await reconcileBaselineMoves(dir, submit, { target, now });
  }
}

function submitOf(ctx: V1Context): Parameters<typeof reconcileBaselineMoves>[1] {
  return (request, effect) =>
    ctx.deps.control.commands.submit(request, effect) as ReturnType<
      Parameters<typeof reconcileBaselineMoves>[1]
    >;
}

async function writerPass(ctx: V1Context, entry: HangarHarnessEntry, dir: string): Promise<void> {
  try {
    await qualityWriterPass(dir, `home/harness/${entry.id}`, ctx.deps.now, submitOf(ctx));
  } catch {
    // Bringing the records up to date never stops the write a person asked for.
  }
}

// ---------------------------------------------------------------------------
// Writes in place
// ---------------------------------------------------------------------------

/** The spec's name, as a typed confirmation compares it. */
function specNameOf(entry: HangarHarnessEntry, dir: string): string {
  const doc = specDocOf(dir);
  return typeof doc?.["name"] === "string" ? (doc["name"] as string) : entry.specName;
}

function httpToV1(ctx: V1Context, dir: string, err: unknown): never {
  if (err instanceof HttpError) {
    throw new V1Error({
      status: err.status,
      code: err.status === 403 ? "forbidden" : "conflict",
      message: said(ctx, dir, err.message),
    });
  }
  throw err;
}

/** The graders file, relative to the harness, as the contained reader and writer name it. */
const GRADERS_REL = GRADERS.join("/");

/** Why a save's act refused, decided on the file as it is when the write happens. */
type SaveRefused = "stale" | "unreadable" | "unwritable";

const criteriaSave: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  // Records first, so nothing awaited later stands between the checks and the write.
  await writerPass(ctx, entry, dir);
  const graders = readGradersText(dir);
  if (graders.state !== "present") {
    // A capped or unreadable file is a view, never a source for a write.
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: graders.state === "absent" ? "no_graders" : "graders_unreadable",
      message:
        graders.state === "absent"
          ? "This harness has no checks file to edit yet."
          : said(ctx, dir, `Couldn't read the checks whole: ${graders.reason}.`),
      verb: "crewhaus criteria apply <edits-file> --expect <revision>",
    });
  }
  const current = gradersRevision(graders.value);
  const expect = ctx.body["expect"];
  if (expect !== current) {
    throw new V1Error({
      status: 412,
      code: "precondition_failed",
      reason: "stale",
      message: "The checks changed since you loaded them. Reload, then save again.",
      current: { revision: current },
    });
  }
  const edits = GradersEditsSchema.safeParse(ctx.body["edits"]);
  if (!edits.success) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "edits",
      message: "The edits are not criteria edits.",
    });
  }
  const { edited } = editedGradersOr409(ctx, dir, graders.value, edits.data);
  // The criteria a person sees are served masked: a save never writes a masked span back
  // over the value it hid. A span the file already holds at its place stays the author's.
  const hit = newlyMaskedSpan(graders.value, edited.yaml, ctx.deps.harnessScrub(dir));
  if (hit !== null && "unbounded" in hit) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "graders_unreadable",
      message: `Nothing was saved: ${hit.unbounded}.`,
      verb: CRITERIA_APPLY_CMD,
    });
  }
  if (hit !== null) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "masked_span",
      message: said(
        ctx,
        dir,
        `Nothing was saved: ${hit.mark} at ${placeOfHit(hit)} could stand for a value Home does not show. Type the value in full, make this edit from the command line, or take the hidden entry out in a save of its own.${ownMarksWords(hit, "eval/graders.yaml")}`,
      ),
      verb: CRITERIA_APPLY_CMD,
    });
  }
  const { owed, paths } = criteriaLoosenings(graders.value, edited.config);
  if (owed.length > 0) {
    // The owner's move: a person holding the security edit permission, never a token.
    if (!mayMoveBars(ctx.access, entry.id)) {
      throw new V1Error({
        status: 403,
        code: "forbidden",
        reason: "permission",
        needs: SPEC_SECURITY_PERMISSION,
        message: "Only someone with the security edit permission can loosen this.",
        details: { paths: saidEach(ctx, dir, paths) },
      });
    }
    const name = specNameOf(entry, dir);
    if (ctx.body["confirmName"] !== name) {
      const warning = said(ctx, dir, owed.map((o) => o.why).join("; "));
      throw new V1Error({
        status: 409,
        code: "conflict",
        reason: "needs_owner",
        needs: SPEC_SECURITY_PERMISSION,
        message: `This change loosens a protected criterion (${warning}). Type the harness's name to confirm.`,
        details: {
          warning,
          paths: saidEach(ctx, dir, paths),
          confirmName: name,
        },
      });
    }
  }
  // Under the harness's mutating lease, so no other writer of this harness interleaves.
  const held = await withMutatingLease(
    dir,
    { head: "server", kind: "quality.criteria.save" },
    () =>
      submitCommand<{ revision?: string; refused?: SaveRefused }>(ctx, {
        target: `home/harness/${entry.id}`,
        ledger: { harness: dir },
        effect: async (receipt) => {
          // Decided again on the file as it is now, with nothing awaited before the write:
          // the same revision is the same text, so every check above still holds.
          const now = openForReadSync(dir, GRADERS_REL, {
            maxBytes: MAX_TEXT_BYTES,
            followLeafSymlink: false,
          });
          const refuse = (refused: SaveRefused) => ({
            settle: { state: "rejected" as const, outcome: outcomeOf("conflict") },
            value: { refused },
          });
          if (!now.ok || now.truncated) return refuse("unreadable");
          if (gradersRevision(now.text) !== current) return refuse("stale");
          // A new file renamed into place: never through a link, never outside the
          // harness, and the replaced file's permissions kept.
          const wrote = writeFileSafe(dir, GRADERS_REL, edited.yaml, { overwrite: true });
          if (!wrote.ok) return refuse("unwritable");
          appendCriteriaHistory(dir, edited.changed, {
            at: new Date(ctx.deps.now()).toISOString(),
            cmd: CRITERIA_APPLY_CMD,
            by: receipt.actor,
          });
          return {
            settle: { state: "succeeded" },
            value: { revision: gradersRevision(edited.yaml) },
          };
        },
      }),
    { waitMs: 0 },
  );
  if (!held.ok) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "busy",
      message: "Another command is changing this harness. Try again when it finishes.",
    });
  }
  const submitted = held.value;
  const refused = submitted.value?.refused;
  if (refused === "stale") {
    throw new V1Error({
      status: 412,
      code: "precondition_failed",
      reason: "stale",
      message: "The checks changed since you loaded them. Reload, then save again.",
    });
  }
  if (refused !== undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "graders_unreadable",
      message: "Couldn't read and replace eval/graders.yaml as a regular file inside the harness.",
      verb: "crewhaus criteria apply <edits-file> --expect <revision>",
    });
  }
  return acceptedAnswer(submitted, { revision: submitted.value?.revision ?? null }, dir);
};

/**
 * What pinning `runId` would change about a protected criterion, decided before anything
 * is recorded: the digests the index rows record, and (from both runs' results) a case
 * inside a protected criterion's scope that the run no longer holds, or a replaced run
 * whose results cannot be read while its pin lists protected criteria. On a lineage with
 * no live pin, the pin an agent's tool cleared is the one replaced, as the pin itself
 * takes it, and `held` says why only a person pins this run there, when that is so. A
 * baseline before it that cannot be told counts as protected.
 * `undefined` when the run is not in the index (the pin itself refuses that).
 */
function protectedMovesOf(
  dir: string,
  runId: string,
):
  | { readonly moves: readonly string[]; readonly specName: string; readonly held?: string }
  | undefined {
  const evals = resolveInside(dir, [...EVALS]);
  if (evals === undefined) return undefined;
  let index: ReturnType<typeof readEvalIndex>;
  try {
    index = readEvalIndex(evals);
  } catch {
    // An index Home cannot read is the pin's to refuse, by its own reader.
    return undefined;
  }
  const run = [...index].reverse().find((r) => r.runId === runId);
  if (run === undefined) return undefined;
  let lookup: ReturnType<typeof lookupBaseline>;
  try {
    lookup = lookupBaseline(readPinnedBaselines(evals), lineageOfEntry(run));
  } catch {
    // A pin file Home cannot read is the pin's to refuse; nothing protected is known moved.
    return { moves: [], specName: run.specName };
  }
  let replaced: Parameters<typeof protectedPinChanges>[2] = lookup.entry;
  let held: string | undefined;
  if (replaced === undefined) {
    const cleared = clearedPinOf(evals, lookup.key, index, runId);
    held = clearedPinRefusal(run, cleared)?.reason;
    if (cleared.state === "cleared") replaced = cleared.pin;
    // What the baseline before it protected cannot be told: it counts as protected.
    else if (cleared.state === "unknown") replaced = untoldPinOf(cleared);
  }
  const hold = held !== undefined ? { held } : {};
  if (replaced === undefined) return { moves: [], specName: run.specName, ...hold };
  const digests =
    "known" in replaced
      ? []
      : protectedDigestChanges(replaced.protectedCriteria, run.protectedCriteria);
  const results = protectedPinChanges(evals, run, replaced);
  return {
    moves: [...digests, ...results.filter((r) => !digests.includes(r))],
    specName: run.specName,
    ...hold,
  };
}

const pin: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  const runId = String(ctx.body["evalrun"]);
  await writerPass(ctx, entry, dir);
  // The owner's part is decided before anything is recorded: a refusal writes no receipt.
  const planned = protectedMovesOf(dir, runId);
  const person = isPerson(ctx.access);
  if (planned?.held !== undefined && !person) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "pin_refused",
      message: said(ctx, dir, planned.held),
    });
  }
  const owner = planned !== undefined && planned.moves.length > 0;
  if (owner) {
    // The owner's move: a person holding the security edit permission, never a token.
    if (!mayMoveBars(ctx.access, entry.id)) {
      throw new V1Error({
        status: 403,
        code: "forbidden",
        reason: "permission",
        needs: SPEC_SECURITY_PERMISSION,
        message: "A pin that changes a protected criterion needs the owner.",
        details: { changes: saidEach(ctx, dir, planned.moves) },
      });
    }
    if (ctx.body["confirmName"] !== planned.specName) {
      throw new V1Error({
        status: 409,
        code: "conflict",
        reason: "needs_owner",
        needs: SPEC_SECURITY_PERMISSION,
        message: said(
          ctx,
          dir,
          `This pin changes a protected criterion (${planned.moves.join("; ")}). Type the spec's name to confirm.`,
        ),
        details: {
          confirmName: planned.specName,
          changes: saidEach(ctx, dir, planned.moves),
        },
      });
    }
  }
  let outcome: ReturnType<typeof pinBaseline> | undefined;
  const submitted = await submitCommand<ReturnType<typeof pinBaseline>>(ctx, {
    target: `home/harness/${entry.id}`,
    ledger: { harness: dir },
    effect: async () => {
      // The pin decides again as it writes; only a change since the checks above refuses here.
      outcome = pinBaseline({
        harnessDir: dir,
        runId,
        nowIso: new Date(ctx.deps.now()).toISOString(),
        ...(typeof ctx.body["confirmName"] === "string"
          ? { confirmName: ctx.body["confirmName"] }
          : {}),
        person,
        authorize: () =>
          mayMoveBars(ctx.access, entry.id)
            ? { allow: true, principal: ctx.access.caller.principal }
            : { allow: false },
      });
      return outcome.outcome === "ok"
        ? { settle: { state: "succeeded" }, value: outcome }
        : { settle: { state: "rejected", outcome: outcomeOf("conflict") }, value: outcome };
    },
  });
  const value = submitted.value ?? outcome;
  if (value !== undefined && value.outcome === "forbidden") {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "permission",
      needs: SPEC_SECURITY_PERMISSION,
      message: "A pin that changes a protected criterion needs the owner.",
    });
  }
  if (value !== undefined && value.outcome === "needs_owner") {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "needs_owner",
      needs: SPEC_SECURITY_PERMISSION,
      message: said(ctx, dir, value.reason),
      details: { confirmName: value.confirmName },
    });
  }
  if (value !== undefined && value.outcome === "rejected") {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "pin_refused",
      message: said(ctx, dir, value.reason),
    });
  }
  return acceptedAnswer(submitted, {}, dir);
};

/** The states a person may decline or withdraw a change from (quality-service's own). */
const ENDABLE: Readonly<Record<"decline" | "withdraw", ReadonlyArray<ChangeRow["state"]>>> = {
  decline: DECLINE_FROM,
  withdraw: WITHDRAW_FROM,
};

async function endOf(ctx: V1Context, to: "decline" | "withdraw") {
  const { entry, dir } = harnessDir(ctx);
  const chg = String(ctx.params["chg"]);
  await writerPass(ctx, entry, dir);
  const row = readChange(dir, chg);
  if (row === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "change_unknown",
      message: `No change ${chg} in this harness.`,
    });
  }
  // A change that cannot be ended from where it is is refused before anything is recorded.
  if (!ENDABLE[to].includes(row.state)) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "stale",
      message: `${chg} is ${row.state}; it cannot be ${to === "decline" ? "declined" : "withdrawn"} now.`,
    });
  }
  const reason = (ctx.body["reason"] as ChangeRow["reason"] | undefined) ?? "other";
  const submitted = await submitCommand<{ ok: boolean; reason?: string }>(ctx, {
    target: `${entry.id}/change/${chg}`,
    ledger: { harness: dir },
    effect: async (receipt) => {
      const options = {
        harnessDir: dir,
        chg,
        reason: reason as never,
        actor: receipt.actor,
        cmd: receipt.id,
        via: "home",
        now: ctx.deps.now,
      };
      const answer =
        to === "decline" ? await declineChange(options) : await withdrawChange(options);
      return answer.ok
        ? { settle: { state: "succeeded" }, value: { ok: true } }
        : {
            settle: { state: "rejected", outcome: outcomeOf("conflict") },
            value: { ok: false, reason: answer.reason },
          };
    },
  });
  if (submitted.value !== undefined && !submitted.value.ok) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "stale",
      message: said(ctx, dir, submitted.value.reason ?? ""),
    });
  }
  return acceptedAnswer(submitted, {}, dir);
}

const decline: V1Handler = (ctx) => endOf(ctx, "decline");
const withdraw: V1Handler = (ctx) => endOf(ctx, "withdraw");

/** The files a spec or graders proposal reads, inside the harness. */
const OPTIMIZE_RUN_RE = /^opt_/;

/** Whether a confirmation a change asks for is the security edit permission. */
const securityOnly = (e: { readonly needs: string }): boolean =>
  e.needs === SPEC_SECURITY_PERMISSION;

/**
 * A proposal's text, whole, or `undefined` when it is missing, empty, too large, not a
 * regular file, a file with another name too, or reached through a link at any part of its
 * path: the folders on the way are the same real folders after the read as before it.
 */
function readProposal(dir: string, from: string): string | undefined {
  try {
    const root = realpathSync(dir);
    const named = join(root, from);
    const folders = recordChain(root, dirname(named));
    if (folders === undefined) return undefined;
    const read = openForReadSync(dir, from, {
      maxBytes: MAX_TEXT_BYTES,
      followLeafSymlink: false,
      hardLinks: "refuse",
    });
    if (!read.ok || read.truncated || read.text === "") return undefined;
    return read.real === named && chainUnchanged(folders) ? read.text : undefined;
  } catch {
    return undefined;
  }
}

const create: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  const from = String(ctx.body["from"]);
  const source = ctx.body["source"] as ChangeSource;
  // Before anything is read: what a proposal may be named, and no other file of the harness.
  if (!QUALITY_PROPOSAL_RE.test(from)) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "from",
      message: "Name a .yaml or .yml proposal file inside the harness.",
    });
  }
  if (OPTIMIZE_RUN_RE.test(from)) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "cli_only",
      message: "An optimizer run's proposal is filed from the command line.",
      verb: `crewhaus changes propose --from ${from}`,
    });
  }
  const kind = from.endsWith("graders.yaml") ? "graders" : "spec";
  const basePath = resolveInside(dir, kind === "spec" ? ["crewhaus.yaml"] : [...GRADERS]);
  const candidate = readProposal(dir, from);
  const base = basePath === undefined ? undefined : readSpecFile(basePath, MAX_TEXT_BYTES);
  if (candidate === undefined || base === undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "unreadable",
      message: said(
        ctx,
        dir,
        `Couldn't read ${candidate === undefined ? from : kind === "spec" ? "crewhaus.yaml" : "eval/graders.yaml"} whole as a regular file inside the harness.`,
      ),
      verb:
        kind === "graders"
          ? `crewhaus changes propose --from ${from} --kind graders`
          : `crewhaus changes propose --from ${from}`,
    });
  }
  if (candidate === base) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "unchanged",
      message: "The proposed file is the same as the current one.",
    });
  }
  if (kind === "spec") {
    // Asked as the spec editor asks it, so a file nobody can read is never "nothing changes".
    const need = securityNeedOf(base, candidate);
    if (need.state === "unreadable" && need.which === "after") {
      throw new V1Error({
        status: 400,
        code: "invalid",
        reason: "unreadable",
        message: UNREADABLE_TEXT_REFUSAL,
      });
    }
    // Proposing changes nothing yet, and adopting asks for the class the change needs; what
    // raises spending or loosens a protected bar, or cannot be told, is not proposed either.
    const raises = need.state === "unreadable" ? [] : need.escalations.filter(securityOnly);
    if (
      (need.state === "unreadable" || raises.length > 0) &&
      !ctx.access.authorize(SPEC_SECURITY_PERMISSION, { harness: entry.id }).allow
    ) {
      throw new V1Error({
        status: 403,
        code: "forbidden",
        reason: "permission",
        needs: SPEC_SECURITY_PERMISSION,
        message:
          need.state === "unreadable"
            ? UNREADABLE_SPEC_REFUSAL
            : "Only someone with the security edit permission can propose this change.",
        details: {
          paths: saidEach(ctx, dir, [...new Set(raises.flatMap((e) => e.paths))]),
        },
      });
    }
  }
  await writerPass(ctx, entry, dir);
  const submitted = await submitCommand<{ chg?: string; reason?: string }>(ctx, {
    target: `home/harness/${entry.id}`,
    ledger: { harness: dir },
    effect: async (receipt) => {
      const created = await createChange({
        harnessDir: dir,
        kind,
        source,
        spec: "crewhaus.yaml",
        graders: join("eval", "graders.yaml"),
        dataset: join("eval", "dataset.jsonl"),
        baseText: base,
        candidateText: candidate,
        actor: receipt.actor,
        cmd: receipt.id,
        via: "home",
        now: ctx.deps.now,
      });
      return created.ok
        ? { settle: { state: "succeeded" }, value: { chg: created.row.id } }
        : {
            settle: { state: "rejected", outcome: outcomeOf("conflict") },
            value: { reason: created.reason },
          };
    },
  });
  if (submitted.value?.reason !== undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "refused",
      message: said(ctx, dir, submitted.value.reason),
    });
  }
  return acceptedAnswer(submitted, { chg: submitted.value?.chg ?? null }, dir);
};

const holdoutCreate: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  // A held-out split is a new dataset version the dataset registry writes; Home queues
  // the CLI's own verb for it, so the split is chosen exactly as the CLI chooses it.
  const dataset = String(ctx.body["dataset"]);
  const fraction = Number(ctx.body["fraction"]);
  const seed = ctx.body["seed"];
  const argv = [
    "datasets",
    "holdout",
    dataset,
    "--fraction",
    String(fraction),
    ...(typeof seed === "number" ? ["--seed", String(seed)] : []),
  ];
  return queueJob(ctx, entry, dir, { kind: "quality-holdout", argv });
};

// ---------------------------------------------------------------------------
// Writes that run as a job
// ---------------------------------------------------------------------------

/**
 * Queue a quality job. `needs` are permissions the job is checked against again before
 * it starts; a job that carries the security edit permission is one whose handler decided
 * the owner's part, and only such a job's command may make an owner-only move (Home tells
 * the command so through its environment; every other Home job's command refuses one).
 * `decider` is the class `requireDecider` required of the caller: Home decides it again
 * for the receipt's actor before the job starts, and tells the command that class only
 * when it still holds.
 */
async function queueJob(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  job: {
    readonly kind: string;
    readonly argv: readonly string[];
    readonly needs?: readonly string[];
    readonly decider?: QualityDecideClass;
  },
) {
  const submit = ctx.deps.submitItemJob;
  const command = ["crewhaus", ...job.argv].join(" ");
  if (submit === undefined) {
    throw new V1Error({
      status: 501,
      code: "not_served",
      reason: "no_jobs",
      message: "This Home starts no jobs, so it cannot run this. Run it from the harness folder.",
      verb: command,
    });
  }
  await writerPass(ctx, entry, dir);
  const submitted = await submitCommand<{
    job?: { jobId: string; state: string };
    refused?: string;
  }>(ctx, {
    target: `home/harness/${entry.id}`,
    ledger: { harness: dir },
    effect: async (receipt) => {
      try {
        const record = submit(
          entry,
          {
            kind: job.kind,
            argv: job.argv,
            needs: [...(job.needs ?? [])],
            ...(job.decider !== undefined ? { decider: job.decider } : {}),
          },
          {
            commandId: receipt.id,
            by: receipt.actor,
          },
        );
        // No settlement here: the job moves the receipt when it ends.
        return { value: { job: { jobId: record.jobId, state: record.state } } };
      } catch (err) {
        return {
          settle: { state: "rejected", outcome: outcomeOf("conflict") },
          value: { refused: reasonOf(err) },
        };
      }
    },
  });
  if (submitted.value?.refused !== undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "job_refused",
      message: said(ctx, dir, `The job could not be queued: ${submitted.value.refused}`),
      details: { receipt: submitted.receipt },
    });
  }
  return acceptedAnswer(submitted, { command, job: submitted.value?.job ?? null }, dir);
}

function changeOr404(dir: string, chg: string): ChangeRow {
  const row = readChange(dir, chg);
  if (row === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "change_unknown",
      message: `No change ${chg} in this harness.`,
    });
  }
  return row;
}

function argvOr400(ctx: V1Context, dir: string, job: QualityChangeJob): string[] {
  try {
    return qualityChangeArgv(job);
  } catch (err) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "argument",
      message: said(ctx, dir, reasonOf(err)),
    });
  }
}

const check: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  const chg = String(ctx.params["chg"]);
  changeOr404(dir, chg);
  const live = ctx.body["live"] === true;
  // A live check reaches the world through the harness's tools: a maintainer confirms it.
  if (live) requireDecider(ctx, entry, dir, "maintainer");
  return queueJob(ctx, entry, dir, {
    kind: QUALITY_CHANGE_JOB_KIND,
    argv: argvOr400(ctx, dir, { verb: "check", chg, live }),
    ...(live ? { decider: "maintainer" as const } : {}),
  });
};

const adopt: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  const chg = String(ctx.params["chg"]);
  const row = changeOr404(dir, chg);
  const decider = requiredClassFor(row.touches);
  requireDecider(ctx, entry, dir, decider);
  return queueJob(ctx, entry, dir, {
    kind: QUALITY_CHANGE_JOB_KIND,
    argv: argvOr400(ctx, dir, {
      verb: "adopt",
      chg,
      expect: String(ctx.body["expect"]),
      withoutHoldout: ctx.body["withoutHoldout"] === true,
    }),
    decider,
  });
};

const rollback: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  const chg = String(ctx.params["chg"]);
  // The class of what undoing the change writes, which the job decides again at its start.
  const decider = await rollbackClassOf(dir, changeOr404(dir, chg));
  requireDecider(ctx, entry, dir, decider);
  return queueJob(ctx, entry, dir, {
    kind: QUALITY_CHANGE_JOB_KIND,
    argv: argvOr400(ctx, dir, { verb: "rollback", chg, expect: String(ctx.body["expect"]) }),
    decider,
  });
};

function evalPlan(
  ctx: V1Context,
  dir: string,
  entry: HangarHarnessEntry,
  body: Readonly<Record<string, unknown>>,
) {
  try {
    return evalArgv(body as never, launchOffers(dir, entry.target)).argv;
  } catch (err) {
    httpToV1(ctx, dir, err);
  }
}

const evalsRun: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  const plan = evalPlan(ctx, dir, entry, ctx.body);
  // A run under a rule for the assistant moves no bar, whoever confirmed it: it neither sets
  // the baseline nor replaces it, and is handed no standing to.
  const confirmed = ctx.authority !== undefined;
  // A run's own promotion over a protected criterion is the owner's: only a caller who
  // may make it hands the job that standing.
  const moves = !confirmed && mayMoveBars(ctx.access, entry.id);
  return queueJob(ctx, entry, dir, {
    kind: "quality-eval",
    argv: confirmed ? [...plan, "--no-promote"] : plan,
    ...(moves ? { needs: [SPEC_SECURITY_PERMISSION] } : {}),
  });
};

const rebaseline: V1Handler = async (ctx) => {
  const { entry, dir } = harnessDir(ctx);
  // A re-anchor moves the bar every later run is held to: the owner's, decided here,
  // before anything is recorded or queued.
  if (!mayMoveBars(ctx.access, entry.id)) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "permission",
      needs: SPEC_SECURITY_PERMISSION,
      message: "Only someone with the security edit permission can re-anchor a baseline.",
    });
  }
  const { reason, regrade, ...inputs } = ctx.body as Record<string, unknown>;
  const argv = [
    ...evalPlan(ctx, dir, entry, inputs),
    ...(regrade === true ? ["--regrade-baseline"] : ["--rebaseline", "--reason", String(reason)]),
  ];
  return queueJob(ctx, entry, dir, {
    kind: "quality-rebaseline",
    argv,
    needs: [SPEC_SECURITY_PERMISSION],
  });
};

export const QUALITY_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "quality.overview.get": overview,
  "quality.criteria.list": criteriaList,
  "quality.criteria.get": criteriaGet,
  "quality.criteria.save": criteriaSave,
  "quality.criteria.preview": preview,
  "quality.evalruns.list": evalRunsList,
  "quality.evalruns.get": evalRunGet,
  "quality.trends.get": trends,
  "quality.evals.run": evalsRun,
  "quality.baselines.pin": pin,
  "quality.baselines.rebaseline": rebaseline,
  "quality.cases.list": casesList,
  "quality.holdouts.create": holdoutCreate,
  "quality.holdouts.uses": holdoutUses,
  "quality.changes.list": changesList,
  "quality.changes.get": changesGet,
  "quality.changes.create": create,
  "quality.changes.check": check,
  "quality.changes.adopt": adopt,
  "quality.changes.decline": decline,
  "quality.changes.withdraw": withdraw,
  "quality.changes.rollback": rollback,
  "quality.agreement.get": agreementGet,
  "quality.proof.get": proofGet,
};

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

/** Whether a harness has anything the quality sweep would write: a change, or a move. */
function hasQualityRecords(dir: string): boolean {
  if (readChanges(dir).state !== "absent") return true;
  const evals = resolveInside(dir, [...EVALS]);
  return (
    evals !== undefined && readBaselineMoves(evals).moves.length > 0 && hasUnreceiptedMoves(dir)
  );
}

/**
 * `quality-changes`: every live harness's change records brought up to date about once a
 * minute, with no writer call (a watch that ended is recorded kept, one a later run found
 * worse than its base is recorded regressed), and an agent's recorded baseline moves
 * receipted. A harness with neither is skipped without a lease. A `checking` change is
 * recorded interrupted only while Home itself holds the harness's mutating lease.
 */
export const QUALITY_CHANGES_SWEEP: Sweep<HomePorts> = {
  name: "quality-changes",
  everyMs: 60_000,
  run: async ({ home, warn, now }) => {
    const clock = () => now;
    for (const harness of home.liveHarnesses()) {
      await step(`quality-changes ${harness.id}`, warn, async () => {
        if (!hasQualityRecords(harness.dir)) return;
        const submit: Parameters<typeof reconcileBaselineMoves>[1] = (request, effect) =>
          home.control.submit(request, effect) as ReturnType<
            Parameters<typeof reconcileBaselineMoves>[1]
          >;
        const target = `home/harness/${harness.id}`;
        const held = await withMutatingLease(
          harness.dir,
          { head: "server", kind: "quality.changes.observe" },
          () => qualityWriterPass(harness.dir, target, clock, submit, () => true),
          { waitMs: 0 },
        );
        // Held elsewhere: the watch still moves on, and a `checking` row is left alone.
        if (!held.ok) await qualityWriterPass(harness.dir, target, clock, submit);
      });
    }
  },
};

// ---------------------------------------------------------------------------
// The fleet card's projection
// ---------------------------------------------------------------------------

type QualityModel = {
  /** What the summary was built from: this release, and the sizes and times of its files. */
  stamp: string;
  /** The spec's shape when it was built, which names the build's entry file. */
  shape: string | null;
  summary: FleetQualitySummary | null;
};

/** The shape a harness's spec declares; `cli` when it can't be read or names none. */
function specShapeOf(dir: string): string {
  const target = specDocOf(dir)?.["target"];
  return typeof target === "string" ? target : "cli";
}

/**
 * What a fleet summary is built from, by size and time alone: no file is opened, and one a
 * link leads out of the harness to counts as none. It covers every place a build can be,
 * since a compile changes what is known about proof checks, and starts with this release,
 * which decides what a build made by another one says.
 */
function stampOf(dir: string, shape: string): string {
  const entry = entryFileFor(shape);
  const parts = [
    resolveInside(dir, [...EVALS, "index.jsonl"]),
    resolveInside(dir, [".crewhaus", "run", "control", "changes.jsonl"]),
    resolveInside(dir, [...GRADERS]),
    resolveContained(dir, "crewhaus.yaml"),
    ...BUNDLE_DIR_CANDIDATES.flatMap((at) => [
      resolveContained(dir, join(at, "package.json")),
      resolveContained(dir, join(at, entry)),
    ]),
  ].map((path) => {
    if (path === undefined) return "-";
    try {
      const s = statSync(path);
      return `${s.size}:${s.mtimeMs}`;
    } catch {
      return "-";
    }
  });
  return [SUPPORT_MANIFEST.generatedBy, ...parts].join("|");
}

/** The fleet card's line for a harness, from the same folds the overview reads. */
export function fleetSummaryOf(dir: string, now: number): FleetQualitySummary {
  const index = readIndexTail(dir);
  const changedAt = changedAtOf(dir);
  const latest =
    index.state === "present"
      ? latestRunIndexEntries(index.value.filter((e) => e.purpose === undefined)).map((e) =>
          runLineOf(e, changedAt),
        )
      : [];
  const newest = [...latest].sort((a, b) => (a.ts < b.ts ? 1 : -1))[0];
  const read = readChanges(dir);
  const rows = read.state === "present" ? read.rows : [];
  const regressed = rows.some((r) => r.state === "regressed");
  const openDecisions = rows.filter(
    (r) => r.state === "awaiting-decision" || r.state === "regressed",
  ).length;
  const shape = specShapeOf(dir);
  void now;
  return {
    health: healthOf(newest, regressed),
    ...(newest?.passed !== undefined ? { passed: newest.passed } : {}),
    ...(newest?.failed !== undefined ? { failed: newest.failed } : {}),
    ...(newest?.notMeasured !== undefined ? { notMeasured: newest.notMeasured } : {}),
    openDecisions,
    proof: proofSummaryOf(dir, shape, bundleCompiledWith(dir, shape)).state,
  };
}

/**
 * `quality`: the fleet card's line for each harness. It follows no cursor source (no
 * eval or change event is on the stream); it re-reads the index tail, the change records
 * and the build only when one of their files moved, so a card with nothing new opens nothing.
 */
export const QUALITY_PROJECTION: Projection<QualityModel> = {
  name: "quality",
  overview: true,
  empty: () => ({ stamp: "", shape: null, summary: null }),
  sources: () => ({}),
  fold: (state) => state,
  refresh(state, dir, now) {
    if (
      typeof state.shape === "string" &&
      state.summary !== null &&
      stampOf(dir, state.shape) === state.stamp
    ) {
      return state;
    }
    const shape = specShapeOf(dir);
    // Before the reads, so a file saved during them counts as moved the next time.
    const stamp = stampOf(dir, shape);
    return { stamp, shape, summary: fleetSummaryOf(dir, now) };
  },
  served: (state) => state.summary,
};

export const HOME_QUALITY: HomeAreaRuntime = {
  area: "quality",
  handlers: QUALITY_HANDLERS,
  sweeps: [QUALITY_CHANGES_SWEEP],
  projections: [QUALITY_PROJECTION as Projection<unknown>],
};
