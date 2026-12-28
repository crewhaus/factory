/**
 * Eval run-history index + per-(spec, dataset) baseline pins.
 *
 * Two small on-disk artifacts under `.crewhaus/evals/` (or an explicit
 * `evalsDir` for tenant-scoped / test callers):
 *
 * - `index.jsonl` — append-only log, one JSON line per completed eval run.
 *   Readers tolerate torn/corrupt lines (skip, never throw) so a crashed
 *   append can't take down every future `history` listing.
 * - `baselines.json` — map of `<specName>::<datasetName>` → the pinned
 *   baseline run for that key. Written atomically as a whole (small file), by
 *   {@link changeBaselines} alone.
 *
 * Both are WRITTEN only as regular files at their own names, inside the
 * workspace (see {@link historyRoot}). A symbolic link, FIFO or device where
 * `baselines.json` or `index.jsonl` belongs is refused with a
 * {@link HistoryWriteError}, never written through, and so is a `.crewhaus`
 * or `.crewhaus/evals` directory that is a link leading out of the
 * workspace: a cloned repository can carry a committed link, and following
 * it turned a routine re-pin into a write anywhere the user can write
 * (0.7.1). The readers are unchanged; the
 * text-level parsers ({@link parseRunIndex}, {@link parseBaselines},
 * {@link lookupBaseline}) exist so a caller that contains the leaf itself —
 * the agent-facing `tool-evalops` — can parse the bytes it read instead of
 * handing this module a path to open a second time.
 *
 * These helpers deliberately stay clear of the renderer, so other features —
 * auto-baseline diff in the CLI, the future dataset drift sentinel — can reuse
 * them without pulling it in.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  type EvalRoutingMode,
  type EvalRunSummary,
  type SampleResult,
  canonicalJson,
  sampleIsCanary,
  sampleNotMeasured,
  sampleSkipped,
} from "@crewhaus/eval-runner";
import {
  SafeFsError,
  type SafeFsFailure,
  appendContained,
  beginAtomicWrite,
  joinRel,
  openForReadSync,
  probeKind,
} from "@crewhaus/tool-safety/fs";
import { ReportError } from "./errors";
import { jsonSyntaxProblem } from "./json-problem";
import { type ProtectedCriterionDigest, protectedCriteriaOf } from "./protected-criteria";
import { sampleMeasured } from "./run-state";

/** Default location of the run index + baselines, relative to the cwd. */
export const DEFAULT_EVALS_DIR = join(".crewhaus", "evals");
export const INDEX_FILENAME = "index.jsonl";
export const BASELINES_FILENAME = "baselines.json";

/** One line of `index.jsonl` — the durable summary of a completed eval run. */
export type RunIndexEntry = {
  readonly runId: string;
  readonly specName: string;
  readonly specHash: string;
  /**
   * Stable spec *identity* — the resolved source path of the spec this run
   * evaluated. Unlike {@link specHash} (which changes on every instruction
   * edit), the source survives edits, so it distinguishes "the same spec,
   * edited" (baseline lineage should continue — that IS the regression gate)
   * from "a different spec that merely shares a `name:`" (a collision worth
   * warning about). Additive — absent on entries written before the field
   * existed, and on runs whose caller didn't supply a source.
   */
  readonly specSource?: string;
  readonly datasetName: string;
  /** sha256 hex of the dataset file bytes (see {@link hashDatasetFile}). */
  readonly datasetHash: string;
  /**
   * sha256 hex of the parsed graders config the run graded with — the same
   * digest the runner records into `run.json`/`results.json` for the drift
   * sentinel. Together with {@link judgeModel} it identifies the *measurement
   * instrument*: a changed rubric or threshold produces a new hash, and
   * scores from different instruments are not comparable. Additive — absent
   * on entries written before the field existed.
   */
  readonly gradersHash?: string;
  /**
   * Judge model the run's `llm_judge` graders were bound to, when the run
   * pinned one explicitly (`--judge-model`). The other half of the
   * measurement-instrument identity (see {@link gradersHash}). Additive —
   * absent on entries written before the field existed, and on runs that
   * used the default judge binding.
   */
  readonly judgeModel?: string;
  readonly passRate: number;
  readonly meanScore: number;
  readonly sampleCount: number;
  /**
   * C30 — the run's p95 per-sample latency in ms
   * (`aggregates.p95LatencyMs`), recorded so ops metrics are readable from
   * the index without loading every run dir. Additive — absent on entries
   * written before the field existed.
   */
  readonly p95LatencyMs?: number;
  /**
   * C30 × C35 — the run's TOTAL estimated cost in USD: agent-model spend
   * plus judge/grader spend, priced through the same seam as the `--models`
   * matrix `est_$` column. This is the number the run printed as
   * `[eval] cost: … total=$X` and the number `--max-cost-usd` gates on —
   * they are computed once, together (`evalRunCost`), because a gate that
   * saw only the agent half let a judge-heavy run print $4.10 and still pass
   * a $2.00 ceiling. The halves ride along in {@link agentCostUsd} /
   * {@link judgeCostUsd} so trends can still separate them. Additive —
   * absent on entries written before the field existed and on runs where
   * ANY model (agent or judge) has no pricing row, since a partial sum would
   * be an undercount.
   */
  readonly costUsd?: number;
  /**
   * C35 — the agent-model half of {@link costUsd}. Present even when the
   * total is not (an unpriced JUDGE model does not erase the known agent
   * figure). Additive — absent on entries written before the field existed.
   */
  readonly agentCostUsd?: number;
  /**
   * C35 — the judge/grader half of {@link costUsd}, summed over
   * `aggregates.judgeUsage.byModel`. Additive — absent on runs that made no
   * judge calls, on runs whose judge models are all unpriced, and on entries
   * written before the field existed.
   */
  readonly judgeCostUsd?: number;
  /**
   * Samples whose recorded outcome replaced an errored first attempt via
   * the runner's noise auto-retry (`SampleResult.retried`). Additive —
   * absent on entries written before the field existed (read as 0).
   */
  readonly retriedCount?: number;
  /**
   * C34 — samples whose repeat trials DISAGREED in this run
   * (`aggregates.flaky`): the run contains measured instability, so a
   * strict any-flip gate against it will keep firing for reasons the agent
   * did not cause. Recorded on the index so `eval-report history` can mark
   * flake-containing runs without opening every run dir. Additive — absent
   * on single-trial runs, on stable repeat runs, and on entries written
   * before the field existed (read as 0).
   */
  readonly flakyCount?: number;
  /**
   * Samples whose invoker or grader threw (`error` or `graderError`). An
   * errored sample carries a placeholder verdict, so `passRate` cannot say
   * how much of the run was really graded; this column can. Additive — present
   * only when above 0, so a run with no errors writes the row it always did,
   * and absent on entries written before the field existed.
   */
  readonly errorCount?: number;
  /**
   * Samples that produced a verdict about the spec: neither errored, nor
   * abstained, nor a contamination canary. Additive — present only when below
   * {@link sampleCount}, so a fully measured run writes the row it always did,
   * and absent on entries written before the field existed (such a row cannot
   * be told from a fully measured one).
   */
  readonly measuredCount?: number;
  /**
   * Samples whose overall grade was not measured (`aggregates.notMeasured`).
   * Present only when above 0, so a run with none writes the row it always
   * did.
   */
  readonly notMeasuredCount?: number;
  /** Samples every enforced grader skipped. Present only when above 0. */
  readonly skippedCount?: number;
  /** Samples with at least one observing grade. Present only when above 0. */
  readonly observingCount?: number;
  /**
   * sha256 of the judge calibration the run applied
   * ({@link calibrationDigestOf}). Part of the measuring instrument. Present
   * only when the run applied one; a row written before the field existed
   * has none either way, so its absence on a row is not evidence.
   */
  readonly calibrationDigest?: string;
  /**
   * The digest of the `.crewhaus/graders` plugins the run's graders resolved
   * (`config.pluginsDigest`). Part of the measuring instrument. Present only
   * when a grader resolved a plugin.
   */
  readonly pluginsDigest?: string;
  /**
   * NEW-HUNT-3 — true when the run was cut short by its run-level budget
   * cap (`EvalRunSummary.partial`): samples still queued at abort were
   * recorded as synthetic errors, so this entry's passRate/meanScore read
   * LOWER than a full run's would. Partial runs are never pinned or
   * promoted as baselines. Additive — absent on full runs and on entries
   * written before the field existed.
   */
  readonly partial?: boolean;
  /**
   * NEW-HUNT-4 — true when every tool call in this run was served from a
   * RECORDED CASSETTE (`--replay-tools`, `config.toolRecording.mode ===
   * "replay"`) rather than from the world. A replayed run is a legitimate
   * measurement of the agent's reasoning, but it is not a measurement of the
   * live system: pinning one as the baseline gates every future LIVE run
   * against frozen tool results. Recorded here so `eval-report history` and
   * the promotion path can SAY so — the run directory's `run.json` used to be
   * the only place that knew. Additive — absent on live runs and on entries
   * written before the field existed.
   */
  readonly replayed?: boolean;
  // ---- 0.6.0 §6.1 — per-arm eval lineage. All additive: absent on entries
  // written before the fields existed and on every `routing: "static"` run,
  // so an unrouted history reads exactly as it did.
  /**
   * The ARM this run measured — a `models:` profile name, else the spec model
   * string (the router's `poolCandidateArmId`). Present only under
   * `routing: "candidate:<…>"`; an `as-declared` run measures the whole
   * roster and keys under the `routed` lineage instead.
   */
  readonly armId?: string;
  /** How the run was routed (`RunEvalOptions.routing`). Absent ⇒ `"static"`. */
  readonly routing?: EvalRoutingMode;
  /**
   * The pool fingerprint (`model_route.policyVersion`) the run's decisions
   * carried, when they agreed on one. Part of the INSTRUMENT guard, not the
   * key: a policy flip must re-baseline the lineage, never orphan it.
   */
  readonly policyVersion?: string;
  /**
   * Digest of the FROZEN arm snapshot the run routed off. The other half of
   * the routed instrument guard — two different arm snapshots are two
   * different instruments and are never gated against each other.
   */
  readonly armsDigest?: string;
  /**
   * Why the run graded a recorded run's answers instead of running the agent
   * (`config.purpose`): a regrade or a preview. Such a run is never a
   * baseline. Absent on a live run.
   */
  readonly purpose?: "regrade" | "preview";
  /** The run whose answers it graded (`config.regradeOf`). Present only with {@link purpose}. */
  readonly regradeOf?: string;
  /**
   * The run's protected criteria, each with the digest of what decides its
   * verdict ({@link protectedCriteriaOf}). Present only when it had one; a pin
   * carries it on, so a later pin is checked against it.
   */
  readonly protectedCriteria?: ReadonlyArray<ProtectedCriterionDigest>;
  /** ISO-8601 completion timestamp. */
  readonly ts: string;
  /** Absolute path to the run's output directory. */
  readonly outDir: string;
};

/** One pinned baseline in `baselines.json`, keyed by (specName, datasetName). */
export type BaselineEntry = {
  readonly specName: string;
  readonly datasetName: string;
  readonly runId: string;
  /**
   * Resolved source path of the spec that pinned this baseline (see
   * {@link RunIndexEntry.specSource}). Lets a later run detect that it is a
   * *different* spec sharing the same `name:` — a lineage collision — and
   * warn. Additive; absent on baselines pinned before the field existed.
   */
  readonly specSource?: string;
  /** Absolute path to the baseline run's output directory. */
  readonly outDir: string;
  /** Dataset content hash at the time the baseline was pinned. */
  readonly datasetHash: string;
  /**
   * Graders-config hash of the pinned run (see
   * {@link RunIndexEntry.gradersHash}). Lets a later run detect that it
   * graded with a *different* measurement instrument and start a new
   * baseline lineage instead of gating scores from one rubric against
   * another's. Additive; absent on baselines pinned before the field existed.
   */
  readonly gradersHash?: string;
  /**
   * Judge model of the pinned run (see {@link RunIndexEntry.judgeModel}).
   * Additive; absent on baselines pinned before the field existed.
   */
  readonly judgeModel?: string;
  /**
   * C30 — p95 per-sample latency of the pinned run (see
   * {@link RunIndexEntry.p95LatencyMs}). Additive; absent on baselines
   * pinned before the field existed.
   */
  readonly p95LatencyMs?: number;
  /**
   * C30 — estimated cost of the pinned run (see
   * {@link RunIndexEntry.costUsd}). Additive; absent on baselines pinned
   * before the field existed and when the model had no pricing row.
   */
  readonly costUsd?: number;
  // ---- 0.6.0 §6.1 — the per-arm lineage this pin belongs to. `armId` and
  // `routing` are part of the KEY (see {@link baselineKeyV2}); `policyVersion`
  // and `armsDigest` are the routed INSTRUMENT guard.
  readonly armId?: string;
  readonly routing?: EvalRoutingMode;
  readonly policyVersion?: string;
  readonly armsDigest?: string;
  /** The pinned run's judge calibration digest (see {@link RunIndexEntry.calibrationDigest}). */
  readonly calibrationDigest?: string;
  /** The pinned run's plugin digest (see {@link RunIndexEntry.pluginsDigest}). */
  readonly pluginsDigest?: string;
  /** The pinned run's protected criteria (see {@link RunIndexEntry.protectedCriteria}). */
  readonly protectedCriteria?: ReadonlyArray<ProtectedCriterionDigest>;
  /**
   * Set when this pin re-anchored the lineage on a run measured differently
   * from the pin it replaced: `crewhaus eval --rebaseline --reason <code>`, or
   * a manual pin over a different instrument (`reason: "manual"`). `from` is
   * the run the replaced pin named; `cmd` is what pinned it. Absent on a pin
   * that followed the gate.
   */
  readonly rebaselined?: {
    readonly from?: string;
    readonly reason: RebaselineReason;
    readonly cmd: string;
    /**
     * The re-anchor changed a protected criterion (its digest moved, it is
     * gone, or cases inside its scope are) and the harness's owner allowed it.
     */
    readonly protectedChange?: true;
    /** The principal that allowed a `protectedChange` re-anchor. */
    readonly by?: string;
    /** The command receipt (`cmd_…`) the re-anchor was made under. */
    readonly receipt?: string;
  };
  /** ISO-8601 timestamp of when the pin was written. */
  readonly ts: string;
};

/**
 * Why a pin re-anchored its lineage. `crewhaus eval --rebaseline --reason`
 * takes the first four; `manual` marks a pin made by hand over a different
 * instrument.
 */
export type RebaselineReason =
  | "instrument-changed"
  | "cases-changed"
  | "baseline-unreadable"
  | "reset"
  | "manual";

/**
 * sha256 hex of the judge calibration a run applied
 * (`config.judgeCalibration.applied`, canonical JSON), or `undefined` when it
 * applied none. Read from the summary, so a run recorded by any version that
 * applied a calibration has one.
 */
export function calibrationDigestOf(summary: EvalRunSummary): string | undefined {
  const applied = summary.config?.judgeCalibration?.applied;
  if (applied === undefined || applied.length === 0) return undefined;
  return createHash("sha256").update(canonicalJson(applied)).digest("hex");
}

/** Shape of `baselines.json`: `<specName>::<datasetName>` → pinned run. */
export type BaselinesFile = Record<string, BaselineEntry>;

/** Composite key for the baselines map (the legacy two-segment lineage). */
export function baselineKey(specName: string, datasetName: string): string {
  return `${specName}::${datasetName}`;
}

/**
 * 0.6.0 §6.1 — the RESERVED prefix of a per-arm (V2) baseline key.
 *
 * Dataset names are not sanitised anywhere (registry refs carry `@`, `#` and
 * arbitrary text), so a dataset literally named `a::b` would make the legacy
 * key `spec::a::b` collide with an UNPREFIXED V2 key. `|` is excluded from
 * the spec's `safeName`, so a spec name can never begin with `arm|` and the
 * two namespaces provably cannot alias onto each other.
 */
export const BASELINE_KEY_V2_PREFIX = "arm|";

/** The lineage segment an `as-declared` (whole-roster) run keys under. */
export const ROUTED_LINEAGE_SEGMENT = "routed";

/**
 * 0.6.0 §6.1 — `baselineKeyV2 = spec::dataset::<armId | routed>`, under the
 * reserved prefix. Per-arm and routed lineages key SEPARATELY from the legacy
 * `spec::dataset` key, so a cheap candidate can never pin over the primary's
 * baseline.
 */
export function baselineKeyV2(specName: string, datasetName: string, armId?: string): string {
  return `${BASELINE_KEY_V2_PREFIX}${specName}::${datasetName}::${armId ?? ROUTED_LINEAGE_SEGMENT}`;
}

/**
 * The (spec, dataset, arm) lineage one run belongs to. `routing` absent or
 * `"static"` is the LEGACY lineage — the two-segment key every baselines.json
 * on disk already uses — so nothing about an unrouted harness changes.
 */
export type BaselineLineage = {
  readonly specName: string;
  readonly datasetName: string;
  readonly armId?: string;
  readonly routing?: EvalRoutingMode;
};

/** True when the lineage keys on the legacy two-segment key. */
export function isLegacyLineage(lineage: BaselineLineage): boolean {
  return lineage.routing === undefined || lineage.routing === "static";
}

/** The baselines-map key a lineage pins under: legacy for `static`, V2 otherwise. */
export function baselineKeyFor(lineage: BaselineLineage): string {
  return isLegacyLineage(lineage)
    ? baselineKey(lineage.specName, lineage.datasetName)
    : baselineKeyV2(lineage.specName, lineage.datasetName, lineage.armId);
}

/** What {@link resolveBaseline} found for a lineage. */
export type BaselineLookup = {
  /** The key the lineage pins under. */
  readonly key: string;
  /** The pinned baseline, when one exists under that key. */
  readonly entry?: BaselineEntry;
  /**
   * 0.6.0 §6.1 — a V2 lineage whose OWN key is absent while the legacy
   * `spec::dataset` key IS pinned. Such a run is neither gated nor promotable:
   * auto-pinning it as a "first run" would let the very run that CREATES a
   * lineage satisfy `route promote --gate`, and gating it against the
   * unrouted baseline would compare two different instruments.
   */
  readonly legacyPresent: boolean;
};

/**
 * Resolve the pinned baseline for a lineage. The ONE reader every consumer
 * shares (the CLI gate, Hangar's eval health, the fleet matcher), so a routed
 * harness is never told "no baseline pinned" because its arm's key was looked
 * up with the legacy spelling.
 */
export function resolveBaseline(
  lineage: BaselineLineage,
  evalsDir: string = DEFAULT_EVALS_DIR,
): BaselineLookup {
  return lookupBaseline(readBaselines(evalsDir), lineage);
}

/**
 * {@link resolveBaseline} over a baselines map the caller already holds — for
 * a caller that read and contained `baselines.json` itself, so the file is not
 * opened a second time by a path this module joins.
 */
export function lookupBaseline(baselines: BaselinesFile, lineage: BaselineLineage): BaselineLookup {
  const key = baselineKeyFor(lineage);
  const entry = baselines[key];
  if (entry !== undefined) return { key, entry, legacyPresent: false };
  const legacyPresent =
    !isLegacyLineage(lineage) &&
    baselines[baselineKey(lineage.specName, lineage.datasetName)] !== undefined;
  return { key, legacyPresent };
}

/** The lineage a recorded run (index entry or baseline pin) belongs to. */
export function lineageOfEntry(entry: {
  readonly specName: string;
  readonly datasetName: string;
  readonly armId?: string;
  readonly routing?: EvalRoutingMode;
}): BaselineLineage {
  return {
    specName: entry.specName,
    datasetName: entry.datasetName,
    ...(entry.armId !== undefined ? { armId: entry.armId } : {}),
    ...(entry.routing !== undefined ? { routing: entry.routing } : {}),
  };
}

/** sha256 hex digest of the dataset file bytes (content identity, not path). */
export function hashDatasetFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * A history file this module refused to write: something other than a
 * regular file sits at its name (a symbolic link, dangling or not, a FIFO, a
 * device, a directory), or the write itself failed. Nothing was written.
 *
 * `file` is the bare file name and `reason` names only that name, never the
 * directory it was joined onto or where a link leads: the message reaches
 * terminals, Hangar and agent transcripts.
 */
export class HistoryWriteError extends ReportError {
  readonly file: string;
  /** Why, as `@crewhaus/tool-safety/fs` classifies it (`is-symlink`, …). */
  readonly refusal: SafeFsFailure["code"];
  readonly reason: string;
  constructor(file: string, failure: Pick<SafeFsFailure, "code" | "reason">) {
    super(`refusing to write ${file}: ${failure.reason}`);
    this.file = file;
    this.refusal = failure.code;
    this.reason = failure.reason;
  }
}

/**
 * Where a history write is contained, and the path of the evals directory
 * under that root.
 *
 * An `evalsDir` that ends in `.crewhaus/evals` — the default (relative to the
 * cwd), and the layout `crewhaus eval`, Hangar and a compiled eval bundle
 * use — belongs to the WORKSPACE above `.crewhaus`, and that workspace is the
 * root: a `.crewhaus` or `.crewhaus/evals` that is a link is followed only
 * while it stays inside it, and a missing directory is created one component
 * at a time, never through a link. Any other `evalsDir` is a location the
 * caller named explicitly (a tenant directory, a test) and is its own root.
 * The root itself is created when missing, as 0.7.0 created `evalsDir`.
 */
function historyRoot(evalsDir: string): { readonly root: string; readonly rel: string } {
  const abs = resolve(evalsDir);
  const inWorkspace = basename(abs) === "evals" && basename(dirname(abs)) === ".crewhaus";
  const root = inWorkspace ? dirname(dirname(abs)) : abs;
  mkdirSync(root, { recursive: true });
  return { root, rel: inWorkspace ? ".crewhaus/evals" : "" };
}

/**
 * Refuse anything at `name` in `evalsDir` that is not a regular file, before
 * it is read for a read-modify-write. The write below refuses the same things
 * again, atomically; this check exists so a link's TARGET is never read
 * (and quoted in a parse error) on the way to a refusal.
 */
function requireRegularOrAbsent(evalsDir: string, name: string): void {
  const probe = probeKind(join(evalsDir, name), { given: name });
  if (!probe.ok) {
    if (probe.code === "not-found") return;
    throw new HistoryWriteError(name, probe);
  }
  if (probe.kind === "file") return;
  throw new HistoryWriteError(name, {
    code: probe.kind === "symlink" ? "is-symlink" : "not-regular-file",
    reason:
      probe.kind === "symlink"
        ? `"${name}" is a symbolic link; history files are written only as regular files, never through a link`
        : `"${name}" is a ${probe.kind}, not a regular file`,
  });
}

/**
 * Append one run to `index.jsonl`, creating the directory/file on first use.
 *
 * The line is appended in place with `O_NOFOLLOW`; a link or special file at
 * `index.jsonl` is refused with a {@link HistoryWriteError}.
 */
export function appendRunIndex(entry: RunIndexEntry, evalsDir: string = DEFAULT_EVALS_DIR): void {
  const { root, rel } = historyRoot(evalsDir);
  const appended = appendContained(
    root,
    joinRel(rel, INDEX_FILENAME),
    `${JSON.stringify(entry)}\n`,
    {
      createParents: true,
    },
  );
  if (!appended.ok) throw new HistoryWriteError(INDEX_FILENAME, appended);
}

/** Identity a run summary cannot supply on its own — see {@link recordEvalRun}. */
export type RecordEvalRunOptions = {
  /** The evaluated spec's `name:` (the baseline lineage key). */
  readonly specName: string;
  /** Resolved spec source path — see {@link RunIndexEntry.specSource}. */
  readonly specSource?: string;
  /** sha256 hex of the dataset content the run scored. */
  readonly datasetHash: string;
  /** ABSOLUTE path to the run's output directory. */
  readonly outDir: string;
  /**
   * C30 — the run's estimated cost in USD, when the caller could price it.
   * Caller-supplied because pricing needs the model catalogue, which the
   * summary does not carry; every other ops column is derived here.
   */
  readonly costUsd?: number;
  /** C35 — the agent half of {@link costUsd} (see the RunIndexEntry field). */
  readonly agentCostUsd?: number;
  /** C35 — the judge/grader half of {@link costUsd}. */
  readonly judgeCostUsd?: number;
  /** Override `.crewhaus/evals` (tenant scopes, tests, standalone bundles
   *  whose run dir was rebased). */
  readonly evalsDir?: string;
  /**
   * 0.6.0 §6.1 — the per-arm lineage this run belongs to, when the CALLER
   * knows it and the run's own manifest does not. A `--models` matrix cell is
   * exactly that case: the cell pins a model by patching `agent.model`
   * in-memory, so the runner routes `static` and records no routing block,
   * yet the cell must still key its own `spec::dataset::<armId>` lineage or N
   * cells would fight over one baseline. Supplied fields WIN over the ones
   * derived from `summary.config.routing`.
   */
  readonly armId?: string;
  readonly routing?: EvalRoutingMode;
};

/**
 * 0.6.0 §6.1 — the routing columns of an index entry, derived from the run's
 * OWN manifest (`summary.config.routing`) so every launcher records the same
 * lineage without re-deriving it. Absent block ⇒ `{}` — an unrouted run's
 * index line stays byte-identical.
 */
export function routingColumnsFromSummary(summary: EvalRunSummary): {
  readonly armId?: string;
  readonly routing?: EvalRoutingMode;
  readonly policyVersion?: string;
  readonly armsDigest?: string;
} {
  const routing = summary.config.routing;
  if (routing === undefined || routing.mode === "static") return {};
  return {
    ...(routing.armId !== undefined ? { armId: routing.armId } : {}),
    routing: routing.mode,
    ...(routing.policyVersion !== undefined ? { policyVersion: routing.policyVersion } : {}),
    ...(routing.armsDigest !== undefined ? { armsDigest: routing.armsDigest } : {}),
  };
}

/**
 * Project a completed run onto its index entry. The ONE place the summary →
 * `index.jsonl` wire format is derived, so every launcher records the same
 * shape: `crewhaus eval` (via `finishEvalRun`) and the standalone
 * `target: eval` bundle, which used to write its run directory and nothing
 * else — leaving `eval-report history`, `baseline set` and the gate machinery
 * blind to any run that wasn't launched through the CLI.
 *
 * Refuses a 0-sample run: it carries no signal, and a passRate-0 "clean"
 * entry would poison the index and could pin an empty baseline.
 */
export function runIndexEntryFromSummary(
  summary: EvalRunSummary,
  opts: RecordEvalRunOptions,
): RunIndexEntry {
  const datasetName = summary.config.datasetName;
  if (summary.samples.length === 0) {
    throw new ReportError(
      `refusing to record 0-sample eval run ${summary.runId} — dataset "${datasetName}" produced no samples`,
    );
  }
  const gradersHash = summary.config.gradersHash;
  const judgeModel = summary.config.judgeModel;
  const errored = (s: SampleResult): boolean =>
    s.error !== undefined || s.graderError !== undefined;
  const errorCount = summary.samples.filter(errored).length;
  const measuredCount = summary.samples.filter(sampleMeasured).length;
  // Result states, counted off the samples (canaries excluded, as the
  // aggregates do) so every launcher's row says the same.
  const counted = summary.samples.filter((s) => !sampleIsCanary(s));
  const notMeasuredCount = counted.filter(sampleNotMeasured).length;
  const skippedCount = counted.filter(sampleSkipped).length;
  const observingCount = counted.filter((s) =>
    s.grades.perGrader.some((g) => g.status === "observing"),
  ).length;
  const calibrationDigest = calibrationDigestOf(summary);
  const pluginsDigest = summary.config.pluginsDigest;
  const protectedCriteria = protectedCriteriaOf(summary);
  return {
    runId: summary.runId,
    specName: opts.specName,
    specHash: summary.config.specHash,
    ...(opts.specSource !== undefined ? { specSource: opts.specSource } : {}),
    datasetName,
    datasetHash: opts.datasetHash,
    ...(gradersHash !== undefined ? { gradersHash } : {}),
    ...(judgeModel !== undefined ? { judgeModel } : {}),
    passRate: summary.aggregates.passRate,
    meanScore: summary.aggregates.meanScore,
    sampleCount: summary.samples.length,
    // C30 — additive ops columns: p95 latency straight off the aggregates,
    // estimated cost when the caller could price the run.
    p95LatencyMs: summary.aggregates.p95LatencyMs,
    ...(opts.costUsd !== undefined ? { costUsd: opts.costUsd } : {}),
    // C35 — the halves behind the total, so `eval-report trends` can tell
    // agent spend from grading spend without re-pricing every run.
    ...(opts.agentCostUsd !== undefined ? { agentCostUsd: opts.agentCostUsd } : {}),
    ...(opts.judgeCostUsd !== undefined ? { judgeCostUsd: opts.judgeCostUsd } : {}),
    retriedCount: summary.samples.filter((s) => s.retried === true).length,
    // C34 — flake count straight off the aggregates (absent = no flakes, so
    // the field only appears on runs that actually measured instability).
    ...(summary.aggregates.flaky !== undefined ? { flakyCount: summary.aggregates.flaky } : {}),
    // What the run really measured. Both columns appear only when they say
    // something, so a clean run's row does not move by a byte.
    ...(errorCount > 0 ? { errorCount } : {}),
    ...(measuredCount < summary.samples.length ? { measuredCount } : {}),
    // NEW-HUNT-3 — mark budget-aborted runs so history readers can tell this
    // entry's deflated passRate (aborted samples count as errors) from a
    // genuinely measured one.
    ...(summary.partial !== undefined ? { partial: true } : {}),
    // NEW-HUNT-4 — mark cassette-replayed runs: every tool result came from
    // a recording, so this row is not a measurement of the live system.
    // (`mode: "record"` still hit the world — only replay is marked.)
    ...(summary.config.toolRecording?.mode === "replay" ? { replayed: true } : {}),
    // 0.6.0 §6.1 — the per-arm lineage columns, straight off the run's own
    // routing manifest. Absent on `routing: "static"` runs.
    ...routingColumnsFromSummary(summary),
    ...(opts.armId !== undefined ? { armId: opts.armId } : {}),
    ...(opts.routing !== undefined ? { routing: opts.routing } : {}),
    // Result states and the rest of the measuring instrument, each only when
    // it says something, so a clean run's row does not move by a byte.
    ...(notMeasuredCount > 0 ? { notMeasuredCount } : {}),
    ...(skippedCount > 0 ? { skippedCount } : {}),
    ...(observingCount > 0 ? { observingCount } : {}),
    ...(calibrationDigest !== undefined ? { calibrationDigest } : {}),
    ...(pluginsDigest !== undefined ? { pluginsDigest } : {}),
    // A regrade or a preview says so, and which run it graded again.
    ...(summary.config.purpose !== undefined ? { purpose: summary.config.purpose } : {}),
    ...(summary.config.regradeOf !== undefined ? { regradeOf: summary.config.regradeOf } : {}),
    ...(protectedCriteria.length > 0 ? { protectedCriteria } : {}),
    ts: summary.endedAt,
    outDir: opts.outDir,
  };
}

/**
 * Record a completed run in the history index and return the entry that was
 * appended. Build + append in one call so no caller can write a half-shaped
 * line (see {@link runIndexEntryFromSummary}).
 */
export function recordEvalRun(summary: EvalRunSummary, opts: RecordEvalRunOptions): RunIndexEntry {
  const entry = runIndexEntryFromSummary(summary, opts);
  appendRunIndex(entry, opts.evalsDir);
  return entry;
}

/**
 * Read the run index, oldest first — EVERY line, superseding entries
 * included. Missing file → empty list. Corrupt or torn lines are skipped
 * rather than thrown — the index is an append-only log and one bad line must
 * not hide every other run. A line that PARSES but is not a JSON object
 * (`null`, `42`, `[]`) is skipped on the same grounds: it cannot be a run,
 * and passing it through would hand every consumer a non-entry typed as an
 * entry — {@link readRunIndexLatest} throws a TypeError the moment it reads
 * `.runId` off `null`, which is the whole-file crash this skipping exists to
 * prevent. Field-level validation is NOT done here: an object-shaped row
 * with a nonsense `passRate` still comes back, for consumers that report on
 * such rows rather than dropping them silently.
 *
 * NOTE: `runId` is NOT unique across the returned entries. `eval --resume`
 * keeps the interrupted run's original id and APPENDS a superseding entry
 * rather than rewriting history in place, so an N-times-resumed run occupies
 * N+1 lines. A reader that tallies runs, sums cost or averages pass rates
 * wants {@link readRunIndexLatest}, which keeps only the newest entry per id;
 * use this raw reader only when the full append log is the point (auditing
 * how a run's figures evolved across attempts).
 */
export function readRunIndex(evalsDir: string = DEFAULT_EVALS_DIR): RunIndexEntry[] {
  const path = join(evalsDir, INDEX_FILENAME);
  if (!existsSync(path)) return [];
  return parseRunIndex(readFileSync(path, "utf-8"));
}

/**
 * The rows of an `index.jsonl` TEXT, with {@link readRunIndex}'s rules: torn
 * lines and lines that parse as something other than a JSON object are
 * skipped. For a caller that read the file itself.
 */
export function parseRunIndex(text: string): RunIndexEntry[] {
  const entries: RunIndexEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // skip corrupt line — see docstring
      continue;
    }
    // The cast below is a claim about the file, not a check of it, so guard
    // the one shape that makes a reader crash rather than misreport.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    entries.push(parsed as RunIndexEntry);
  }
  return entries;
}

/**
 * NEW-HUNT-6 — the run index with SUPERSEDED entries collapsed: one entry per
 * `runId`, the newest by `ts`, in the underlying log's order.
 *
 * `eval --resume` keeps the interrupted run's original runId, so recording
 * the completed run APPENDS a second line for that id rather than mutating
 * the first (the index is an append-only log — rewriting history in place is
 * exactly what it exists not to do). Every reader that treats the index as
 * "one row per run" — history listings, trend series, cost-over-time sums,
 * run tallies — must therefore collapse first, or an N-times-resumed run is
 * counted N+1 times with its truncated early pass rates dragging the average
 * down. This lives here, in the shared reader, rather than in one consumer,
 * so non-CLI consumers of `@crewhaus/eval-report` are not silently wrong.
 *
 * Absent a resume the operation is the identity (run ids are 8 random bytes —
 * duplicates only ever come from a deliberate supersede), so existing
 * histories read exactly as before.
 */
export function readRunIndexLatest(evalsDir: string = DEFAULT_EVALS_DIR): RunIndexEntry[] {
  return latestRunIndexEntries(readRunIndex(evalsDir));
}

/**
 * {@link readRunIndexLatest}'s supersede collapse over rows the caller already
 * holds (from {@link parseRunIndex}): one entry per `runId`, the newest by
 * `ts`, later appends winning ties, in the log's order.
 */
export function latestRunIndexEntries(entries: RunIndexEntry[]): RunIndexEntry[] {
  const tsOf = (e: RunIndexEntry): number => {
    const t = Date.parse(e.ts);
    return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
  };
  const winner = new Map<string, number>();
  entries.forEach((e, i) => {
    const at = winner.get(e.runId);
    // `>=` so a later append wins ties — a resume's superseding entry can
    // share the same-second timestamp as the run it supersedes.
    if (at === undefined || tsOf(e) >= tsOf(entries[at] as RunIndexEntry)) winner.set(e.runId, i);
  });
  if (winner.size === entries.length) return entries;
  const keep = new Set(winner.values());
  return entries.filter((_e, i) => keep.has(i));
}

/** Read `baselines.json`. Missing file → `{}`; malformed JSON → ReportError. */
export function readBaselines(evalsDir: string = DEFAULT_EVALS_DIR): BaselinesFile {
  const path = join(evalsDir, BASELINES_FILENAME);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as BaselinesFile;
  } catch (err) {
    throw new ReportError(`failed to parse ${path}: ${(err as Error).message}`);
  }
}

/**
 * The baselines map in a `baselines.json` TEXT, or `undefined` when the text
 * is not a JSON object. Nothing about the text is quoted back: a caller that
 * wants to say why can say "not valid JSON" without echoing the file.
 */
export function parseBaselines(text: string): BaselinesFile | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as BaselinesFile)
    : undefined;
}

/** Most bytes a read-modify-write of `baselines.json` loads. */
const BASELINES_MAX_BYTES = 64 * 1024 * 1024;

/** How often a change of `baselines.json` starts over when the file changed under it. */
const BASELINES_CHANGE_TRIES = 5;

/**
 * The current map, for a read-modify-write, and the text it was read from: `{}`
 * and no text when there is no file, a {@link HistoryWriteError} for a link or
 * special file at the name, a ReportError for a file that is not a JSON object
 * (writing over it would destroy pins this call never named).
 */
function baselinesForUpdate(evalsDir: string): {
  readonly pins: BaselinesFile;
  readonly text: string | undefined;
} {
  requireRegularOrAbsent(evalsDir, BASELINES_FILENAME);
  const { root, rel } = historyRoot(evalsDir);
  const read = openForReadSync(root, joinRel(rel, BASELINES_FILENAME), {
    maxBytes: BASELINES_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) {
    if (read.code === "not-found") return { pins: {}, text: undefined };
    throw new HistoryWriteError(BASELINES_FILENAME, read);
  }
  if (read.truncated) {
    throw new HistoryWriteError(BASELINES_FILENAME, {
      code: "too-large",
      reason: `"${BASELINES_FILENAME}" is over ${BASELINES_MAX_BYTES} bytes`,
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(read.text);
  } catch (err) {
    // The leaf is contained, so this is workspace text; the parser's words
    // are kept and the token it quotes is not (see jsonSyntaxProblem).
    throw new ReportError(
      `${BASELINES_FILENAME} is not valid JSON (${jsonSyntaxProblem(err)}) — refusing to write over it`,
    );
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new ReportError(
      `${BASELINES_FILENAME} is not a JSON object map of pins — refusing to write over it`,
    );
  }
  return { pins: json as BaselinesFile, text: read.text };
}

/**
 * The pin stored under `key`, read the way a pin write reads the file: a link
 * or special file at `baselines.json` is refused, never followed (a
 * {@link HistoryWriteError}), and a file that is not a map of pins is a
 * ReportError. `undefined` when nothing is pinned there.
 */
export function pinnedUnder(
  key: string,
  evalsDir: string = DEFAULT_EVALS_DIR,
): BaselineEntry | undefined {
  return ownPin(baselinesForUpdate(evalsDir).pins, key);
}

function ownPin(pins: BaselinesFile, key: string): BaselineEntry | undefined {
  return Object.hasOwn(pins, key) ? pins[key] : undefined;
}

/** The pin a change means: the run and the time of the one that was seen, `null` for none. */
export type PinSeen = Pick<BaselineEntry, "runId" | "ts"> | null;

/** Whether `live` is the pin that was seen. */
export function isPinSeen(live: BaselineEntry | undefined, seen: PinSeen): boolean {
  return live?.runId === seen?.runId && live?.ts === seen?.ts;
}

/**
 * The one way `baselines.json` changes. The map is read, `change` edits it in
 * place (or answers false: nothing is written, and this answers false), and it
 * is written only while the file is still what was read. When it is not, the
 * new file is read and `change` is applied to that, a few times at most; then a
 * {@link HistoryWriteError} (`changed`), with nothing written.
 *
 * There is no lock: another writer's change that lands between the last look
 * and the rename is lost. A lineage an agent's tool moved or cleared is then
 * still held to a run (`clearedPinOf` in `./pin`).
 *
 * The format is every writer's (two-space JSON, trailing newline), through an
 * exclusively created temp in the same directory renamed into place. A link or
 * special file at the name is refused, and the replaced file keeps its
 * permission bits.
 */
export function changeBaselines(
  evalsDir: string,
  change: (pins: BaselinesFile) => boolean,
): boolean {
  for (let tries = 0; tries < BASELINES_CHANGE_TRIES; tries += 1) {
    const { pins, text } = baselinesForUpdate(evalsDir);
    if (!change(pins)) return false;
    const { root, rel } = historyRoot(evalsDir);
    const begun = beginAtomicWrite(root, joinRel(rel, BASELINES_FILENAME), {
      overwrite: true,
      createParents: true,
    });
    if (!begun.ok) throw new HistoryWriteError(BASELINES_FILENAME, begun);
    try {
      begun.writer.write(`${JSON.stringify(pins, null, 2)}\n`);
      if (baselinesForUpdate(evalsDir).text !== text) continue;
      const written = begun.writer.commit();
      if (!written.ok) throw new HistoryWriteError(BASELINES_FILENAME, written);
      return true;
    } catch (err) {
      if (!(err instanceof SafeFsError)) throw err;
      throw new HistoryWriteError(BASELINES_FILENAME, { code: err.code, reason: err.message });
    } finally {
      // Removes the temp unless it was put in place.
      begun.writer.abort();
    }
  }
  throw new HistoryWriteError(BASELINES_FILENAME, {
    code: "changed",
    reason: `"${BASELINES_FILENAME}" kept changing while it was being written; nothing was written`,
  });
}

/** The pinned baseline for a (spec, dataset) key, or undefined if none.
 *  The LEGACY lineage only — routed runs resolve through {@link resolveBaseline}. */
export function getBaseline(
  specName: string,
  datasetName: string,
  evalsDir: string = DEFAULT_EVALS_DIR,
): BaselineEntry | undefined {
  return readBaselines(evalsDir)[baselineKey(specName, datasetName)];
}

/**
 * Pin (or re-pin) the baseline for the entry's lineage: the legacy
 * `spec::dataset` key when the entry carries no routing (every pre-0.6.0 pin,
 * byte-identical), the V2 per-arm key otherwise.
 *
 * `over` names the pin this one replaces: with another there now, or none,
 * nothing is written and the answer is false.
 */
export function setBaseline(
  entry: BaselineEntry,
  evalsDir: string = DEFAULT_EVALS_DIR,
  over?: PinSeen,
): boolean {
  const key = baselineKeyFor(lineageOfEntry(entry));
  return changeBaselines(evalsDir, (pins) => {
    if (over !== undefined && !isPinSeen(ownPin(pins, key), over)) return false;
    pins[key] = entry;
    return true;
  });
}

/**
 * Remove the pin stored under `key`. Returns false, writing nothing, when no
 * pin is stored there or, with `over`, when it is another than the one named.
 * The same refusals as {@link setBaseline}.
 */
export function clearBaseline(
  key: string,
  evalsDir: string = DEFAULT_EVALS_DIR,
  over?: PinSeen,
): boolean {
  if (!existsSync(evalsDir)) return false;
  return changeBaselines(evalsDir, (pins) => {
    if (!Object.hasOwn(pins, key)) return false;
    if (over !== undefined && !isPinSeen(ownPin(pins, key), over)) return false;
    delete pins[key];
    return true;
  });
}
