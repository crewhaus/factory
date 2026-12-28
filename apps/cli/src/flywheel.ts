/**
 * Item 45 — `crewhaus flywheel init|run`: the nightly self-improvement loop
 * as a product one-liner. Productizes the live-verified EP01 demo script
 * (compile gate → baseline eval → optimize → post-patch compile → after
 * eval → diff → acceptance gate → write-back) and its GitHub Actions
 * schedule, keeping the demo's invariants:
 *
 *   - a PR opened by the scaffolded workflow is NEVER auto-merged — a
 *     human is always the last gate;
 *   - the optimizer only ever touches `agent.instructions` from this command
 *     (spec-patch's OPTIMIZABLE_PATHS enforces the boundary — `permissions:`
 *     stays exactly as a human last reviewed it). D43's numeric-dial search
 *     exists in the optimizer library and is reachable programmatically
 *     (`optimizeSpec({ knobs })`), but no CLI surface builds the dial set
 *     yet, so a flywheel run proposes no knob changes;
 *   - the flywheel refuses to run over uncommitted spec changes
 *     (`--allow-dirty` opts out);
 *   - ACCEPT-THEN-WRITE: `optimize` runs WITHOUT write-back and the patch
 *     is applied to the source spec only after the acceptance gate passes
 *     (pass_rate strictly up AND zero per-sample regressions, via the same
 *     `gateRuns` the eval run-history uses). A rejected patch never
 *     touches disk, so there is no write→reject→revert window at all.
 *
 * Kept in a side-effect-free module (the CLI entry file runs an argv
 * switch on import) mirroring `eval-history.ts` / `datasets.ts`: the loop
 * itself takes injected step hooks so accept/reject/dry-run logic is
 * unit-testable with synthetic fitness — no credentials needed.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type FlywheelVerdict,
  evaluateFlywheelAcceptance,
  formatPassRate,
} from "@crewhaus/eval-ops/flywheel-acceptance";
import type { EvalRunSummary } from "@crewhaus/eval-runner";
import {
  SCAFFOLDED_WORKFLOWS,
  WORKFLOWS_DIR_SEGMENTS,
} from "@crewhaus/hangar-server/scaffolded-workflows";
import {
  type RunToEndOptions,
  type RunToEndResult,
  runToEnd,
} from "@crewhaus/tool-safety/run-to-end";

/** Thrown on invalid knobs/defaults and scaffold refusals. The CLI entry
 *  file catches it and routes the message through `die()`; tests assert on
 *  `.message` without the process exiting (mirrors DatasetRefError). */
export class FlywheelConfigError extends Error {
  override readonly name = "FlywheelConfigError";
}

// -------- knobs (flag > FLYWHEEL_* env > default) --------

/**
 * The demo's env knob names, kept verbatim for continuity — a repo that ran
 * the EP01 `nightly-flywheel.sh` can point its existing workflow env at
 * `crewhaus flywheel run` without renaming a secret or a variable.
 */
export const FLYWHEEL_ENV_KNOBS = {
  budgetUsd: "FLYWHEEL_BUDGET_USD",
  iterations: "FLYWHEEL_ITERATIONS",
  seed: "FLYWHEEL_SEED",
  concurrency: "FLYWHEEL_CONCURRENCY",
} as const;

export type FlywheelKnobs = {
  /** Hard USD ceiling for the optimizer's model-driven mutation calls. */
  readonly budgetUsd: number;
  readonly iterations: number;
  readonly seed: number;
  /** Eval fan-out. Default 1 keeps the loop under a low provider TPM tier
   *  (the 30k-TPM default tier) — unattended jobs favour reliability. */
  readonly concurrency: number;
};

/** Demo defaults: $2 cap, 3 iterations, seed 1 (reproducible PRs),
 *  concurrency 1 (rate-limit-tier safe). */
export const FLYWHEEL_DEFAULT_KNOBS: FlywheelKnobs = {
  budgetUsd: 2,
  iterations: 3,
  seed: 1,
  concurrency: 1,
};

type KnobSpec = {
  readonly key: keyof FlywheelKnobs;
  readonly flag: string;
  readonly env: string;
  readonly parse: (raw: string, source: string) => number;
};

function parsePositiveFloat(raw: string, source: string): number {
  // Number() instead of parseFloat() so trailing garbage ("2abc") is
  // rejected instead of silently truncated, plus an explicit finite check
  // so "Infinity" (a valid Number) can never become a budget.
  const n = Number(raw.trim());
  if (raw.trim() === "" || !Number.isFinite(n) || n <= 0) {
    throw new FlywheelConfigError(`invalid ${source} "${raw}" — must be a positive finite number`);
  }
  return n;
}

function parsePositiveInt(raw: string, source: string): number {
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1 || String(n) !== raw.trim()) {
    throw new FlywheelConfigError(`invalid ${source} "${raw}" — must be a positive integer`);
  }
  return n;
}

function parseInteger(raw: string, source: string): number {
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) {
    throw new FlywheelConfigError(`invalid ${source} "${raw}" — must be an integer`);
  }
  return n;
}

const KNOB_SPECS: ReadonlyArray<KnobSpec> = [
  {
    key: "budgetUsd",
    flag: "budget-usd",
    env: FLYWHEEL_ENV_KNOBS.budgetUsd,
    parse: parsePositiveFloat,
  },
  {
    key: "iterations",
    flag: "iterations",
    env: FLYWHEEL_ENV_KNOBS.iterations,
    parse: parsePositiveInt,
  },
  { key: "seed", flag: "seed", env: FLYWHEEL_ENV_KNOBS.seed, parse: parseInteger },
  {
    key: "concurrency",
    flag: "concurrency",
    env: FLYWHEEL_ENV_KNOBS.concurrency,
    parse: parsePositiveInt,
  },
];

/**
 * Resolve the run knobs with flag > FLYWHEEL_* env > default precedence.
 * The env layer exists so the scaffolded workflow (and the EP01 demo's)
 * can steer a run purely through repository variables/dispatch inputs.
 */
export function resolveFlywheelKnobs(opts: {
  readonly flags: Readonly<Record<string, string | boolean>>;
  readonly env: Readonly<Record<string, string | undefined>>;
}): FlywheelKnobs {
  const knobs = { ...FLYWHEEL_DEFAULT_KNOBS };
  for (const spec of KNOB_SPECS) {
    const flagValue = opts.flags[spec.flag];
    if (typeof flagValue === "string") {
      knobs[spec.key] = spec.parse(flagValue, `--${spec.flag}`);
      continue;
    }
    const envValue = opts.env[spec.env];
    if (envValue !== undefined && envValue !== "") {
      knobs[spec.key] = spec.parse(envValue, spec.env);
    }
  }
  return knobs;
}

// -------- dataset/graders defaults --------

export type FlywheelDataResolution = {
  /** `--dataset` value to use (file path or `registry:` ref). */
  readonly dataset: string;
  /** `--graders` file path to use. */
  readonly graders: string;
  readonly datasetSource: "flag" | "convention" | "ratings-registry";
  readonly gradersSource: "flag" | "convention";
};

/** The standalone-harness convention paths the flywheel defaults to. */
export const CONVENTIONAL_DATASET = join("eval", "dataset.jsonl");
export const CONVENTIONAL_GRADERS = join("eval", "graders.yaml");

/**
 * Resolve where the flywheel's dataset + graders come from when the flags
 * are omitted: the standalone-harness convention (`eval/dataset.jsonl` /
 * `eval/graders.yaml` beside the SPEC — resolved from the spec's directory,
 * matching the dirty-check's spec-dir behavior, so `flywheel run
 * path/to/crewhaus.yaml` from a sibling dir still finds the harness's own
 * files; flag paths stay cwd-relative), and — when the spec declares a
 * `feedback:` block and ratings have been distilled into the registry —
 * the `registry:<spec>-ratings` dataset the autoDistill flywheel feeds.
 */
export function resolveFlywheelData(opts: {
  readonly datasetFlag?: string;
  readonly gradersFlag?: string;
  readonly specName: string;
  /** Directory the spec lives in — the base for the conventional paths. */
  readonly specDir: string;
  readonly hasConventionalDataset: boolean;
  readonly hasConventionalGraders: boolean;
  /** `registry:<specName>-ratings` has at least one version. */
  readonly ratingsRegistered: boolean;
}): FlywheelDataResolution {
  let dataset: string;
  let datasetSource: FlywheelDataResolution["datasetSource"];
  if (opts.datasetFlag !== undefined) {
    dataset = opts.datasetFlag;
    datasetSource = "flag";
  } else if (opts.hasConventionalDataset) {
    dataset = join(opts.specDir, CONVENTIONAL_DATASET);
    datasetSource = "convention";
  } else if (opts.ratingsRegistered) {
    dataset = `registry:${opts.specName}-ratings`;
    datasetSource = "ratings-registry";
  } else {
    throw new FlywheelConfigError(
      `no dataset — pass --dataset <file|registry:name>, create ${CONVENTIONAL_DATASET}, ` +
        `or distill user ratings first (\`crewhaus distill --all-sessions --register ${opts.specName}-ratings\`)`,
    );
  }

  let graders: string;
  let gradersSource: FlywheelDataResolution["gradersSource"];
  if (opts.gradersFlag !== undefined) {
    graders = opts.gradersFlag;
    gradersSource = "flag";
  } else if (opts.hasConventionalGraders) {
    graders = join(opts.specDir, CONVENTIONAL_GRADERS);
    gradersSource = "convention";
  } else {
    throw new FlywheelConfigError(
      `no graders — pass --graders <graders.yaml>, create ${CONVENTIONAL_GRADERS}, or synthesize one from ratings (\`crewhaus distill --all-sessions --graders-out eval/graders.yaml\`)`,
    );
  }

  return { dataset, graders, datasetSource, gradersSource };
}

// -------- D42: per-split acceptance gating --------

/** The splits `--gate-split` accepts. `test` is deliberately absent: B16
 *  locks the held-out split out of every optimizing command (a nightly loop
 *  that gates on the holdout adaptively overfits it), so naming it here is a
 *  refusal, not an escape hatch. */
export const FLYWHEEL_GATE_SPLITS = ["train", "dev"] as const;

export type FlywheelGateSplit = (typeof FLYWHEEL_GATE_SPLITS)[number];

/**
 * D42 — parse `--gate-split`. Undefined (the default) keeps the pre-D42
 * behavior byte-identical: the before/after acceptance evals run over every
 * split the ref resolved (train+dev for a bare registry ref). Naming a split
 * narrows ONLY the acceptance evals — the optimizer's own train/dev sets are
 * untouched, so the search still reads what it always read.
 */
export function parseGateSplit(value: string | undefined): FlywheelGateSplit | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "test") {
    throw new FlywheelConfigError(
      'invalid --gate-split "test" — the flywheel never touches the held-out split (B16: it gates releases, not nightly loops); use dev or train',
    );
  }
  if (!(FLYWHEEL_GATE_SPLITS as ReadonlyArray<string>).includes(v)) {
    throw new FlywheelConfigError(
      `invalid --gate-split "${value}" — expected one of: ${FLYWHEEL_GATE_SPLITS.join(", ")}`,
    );
  }
  return v as FlywheelGateSplit;
}

/**
 * D42 — the refusal for a flat-file dataset. Per-split gating is a REGISTRY
 * concept: a bare `.jsonl` carries no split boundaries, so "gate on dev"
 * would silently mean "gate on everything" — the exact shadowing the flag
 * exists to prevent. Returns the message to `die()` with, or undefined when
 * the request is coherent.
 */
export function gateSplitRefusal(opts: {
  readonly gateSplit: FlywheelGateSplit | undefined;
  readonly isRegistryRef: boolean;
  readonly dataset: string;
}): string | undefined {
  if (opts.gateSplit === undefined) return undefined;
  if (opts.isRegistryRef) return undefined;
  const how = "Register it first (`crewhaus datasets put --name <n> --from <file>`)";
  return `--gate-split ${opts.gateSplit} needs a registry dataset with splits — "${opts.dataset}" is a flat file. ${how} and pass --dataset registry:<n>.`;
}

/** D42 — the one-line disclosure printed when acceptance gating is narrowed
 *  to a split (so a PR body never has to guess what the verdict was measured
 *  on). */
export function formatGateSplitLine(opts: {
  readonly gateSplit: FlywheelGateSplit;
  readonly datasetName: string;
  readonly sampleCount: number;
}): string {
  return (
    `[flywheel] acceptance gate: ${opts.datasetName} (${opts.sampleCount} sample(s)) — ` +
    `the before/after evals score the ${opts.gateSplit} split ONLY (--gate-split)`
  );
}

/**
 * NEW-flywheel-shadow — the always-printed dataset-provenance line. The run
 * header shows the resolved dataset's IDENTITY (`dataset=<name>`), but not
 * which precedence rung chose it (flag > convention > ratings-registry);
 * this one-liner discloses the choice on every run so a stale scaffolded
 * `eval/dataset.jsonl` can't silently masquerade as real-user ratings.
 */
export function formatDatasetSourceLine(data: FlywheelDataResolution): string {
  return `[flywheel] dataset: ${data.dataset} (source: ${data.datasetSource})`;
}

/**
 * NEW-flywheel-shadow — the shadow warning. Every `init --with-evals` +
 * `feedback.autoDistill` harness eventually lands in the state where BOTH
 * the day-one conventional `eval/dataset.jsonl` and a distilled
 * `<spec>-ratings` registry dataset exist — and the convention file wins the
 * precedence, leaving the nightly loop optimizing against the scaffold while
 * real-user ratings pile up unused. Returns the warning line (naming the
 * exact `--dataset` flag to pass) when that shadowing is in effect, else
 * undefined.
 */
export function formatRatingsShadowWarning(opts: {
  readonly data: FlywheelDataResolution;
  readonly specName: string;
  /** `registry:<specName>-ratings` has at least one version. */
  readonly ratingsRegistered: boolean;
  /** Its latest version, when known (for the `@vN` in the warning). */
  readonly ratingsVersion?: string;
}): string | undefined {
  if (opts.data.datasetSource !== "convention" || !opts.ratingsRegistered) return undefined;
  const ref = `registry:${opts.specName}-ratings`;
  const at = opts.ratingsVersion !== undefined ? `@${opts.ratingsVersion}` : "";
  return (
    `[flywheel] warning: ${opts.data.dataset} shadows the distilled ratings dataset ` +
    `${ref}${at} — pass --dataset ${ref} to optimize against real user ratings`
  );
}

// -------- git cleanliness (invariant: never run over uncommitted spec edits) --------

/** True when `git status --porcelain -- <spec>` reported any change. */
export function specIsDirty(porcelain: string): boolean {
  return porcelain.trim() !== "";
}

export type GitSpecStatus = {
  readonly inRepo: boolean;
  readonly dirty: boolean;
  /** Why git could not say whether the spec has changes. `dirty` is then true: nobody knows. */
  readonly unread?: string;
};

/** What went wrong with a git that gave no answer. */
function whyUnread(ran: RunToEndResult): string {
  if (ran.spawnError !== undefined) return ran.spawnError;
  if (ran.truncated) return "git's answer was too long";
  const how = ran.signal !== null ? `git ended by ${ran.signal}` : `git exit ${ran.exitCode}`;
  const said = ran.stderr.trim().split("\n")[0] ?? "";
  return said === "" ? how : `${how}: ${said}`;
}

/** The exit code git refuses with itself: no repository there, or one it does not take. */
const GIT_REFUSED = 128;

/** How git is asked. Tests give their own. */
export type GitAccess = {
  readonly run: (options: RunToEndOptions) => RunToEndResult;
  /** Whether a git is on the PATH, also one that can't be started. */
  readonly installed: () => boolean;
};

const systemGit: GitAccess = {
  run: runToEnd,
  installed: () => Bun.which("git", { PATH: process.env["PATH"] ?? "" }) !== null,
};

/**
 * What came of one `git rev-parse` question about a repository.
 * - `said`: git's answer.
 * - `refused`: git does not take the folder for a repository or a work tree, whatever its reason.
 * - `missing`: there is no git.
 * - `unread`: git is there and did not answer.
 */
export type GitAnswer =
  | { readonly kind: "said"; readonly text: string }
  | { readonly kind: "refused" }
  | { readonly kind: "missing" | "unread"; readonly why: string };

/**
 * Reads it. Only 0 and 128 are exit codes of git's own here. A git that can't run ends
 * with another: 1 for Apple's `git` without usable developer tools, 126 or 127 for a
 * version manager's shim. And ENOENT is also what a script gives whose interpreter is
 * gone, so it means "not installed" only when no git is on the PATH.
 */
export function gitAnswer(ran: RunToEndResult, installed = systemGit.installed): GitAnswer {
  if (ran.spawnErrorCode === "ENOENT" && !installed()) {
    return { kind: "missing", why: whyUnread(ran) };
  }
  if (!ran.truncated) {
    if (ran.exitCode === 0) return { kind: "said", text: ran.stdout.trim() };
    if (ran.exitCode === GIT_REFUSED) return { kind: "refused" };
  }
  return { kind: "unread", why: whyUnread(ran) };
}

/** The same for `git rev-parse --is-inside-work-tree`, where only "true" and "false" are answers. */
export function gitWorkTreeAnswer(
  ran: RunToEndResult,
  installed = systemGit.installed,
): Exclude<GitAnswer, { kind: "said" }> | { readonly kind: "inside" } {
  const answer = gitAnswer(ran, installed);
  if (answer.kind !== "said") return answer;
  if (answer.text === "true") return { kind: "inside" };
  // A bare repository, or the inside of a `.git` folder.
  if (answer.text === "false") return { kind: "refused" };
  return { kind: "unread", why: "git answered neither true nor false" };
}

/**
 * Invariant guard: the flywheel must never run over uncommitted spec
 * changes — after an accepted write-back, `git diff` on the spec must mean
 * "the flywheel improved this", not "the flywheel's change is tangled with
 * the user's half-finished edit". Without git, or where git does not take the
 * folder for a work tree, whatever its reason, the check is moot and the run
 * proceeds. Where git is installed but can't be run, or `git status` fails, the
 * spec is not taken for clean: `unread` says why.
 */
export function gitSpecStatus(absSpec: string, access: GitAccess = systemGit): GitSpecStatus {
  const git = (...args: string[]): RunToEndResult =>
    access.run({
      cmd: ["git", "-C", dirname(absSpec), ...args],
      timeoutMs: Number.POSITIVE_INFINITY,
      maxOutputBytes: 1024 * 1024,
    });
  const tree = gitWorkTreeAnswer(git("rev-parse", "--is-inside-work-tree"), access.installed);
  if (tree.kind === "unread") return { inRepo: true, dirty: true, unread: tree.why };
  if (tree.kind !== "inside") return { inRepo: false, dirty: false };
  const status = git("status", "--porcelain", "--", absSpec);
  if (status.exitCode !== 0 || status.truncated) {
    return { inRepo: true, dirty: true, unread: whyUnread(status) };
  }
  return { inRepo: true, dirty: specIsDirty(status.stdout) };
}

/**
 * The top folder of the work tree that holds `dir`, where a scaffolded workflow
 * has to land. Undefined without git, or where git does not take `dir` for a work
 * tree, whatever its reason. A git that is installed but can't be run has not said
 * so: that throws `refuse`'s error, since GitHub never reads a workflow written
 * anywhere else.
 */
export function gitToplevel(
  dir: string,
  refuse: (message: string) => Error,
  access: GitAccess = systemGit,
): string | undefined {
  const top = gitAnswer(
    access.run({
      cmd: ["git", "-C", dir, "rev-parse", "--show-toplevel"],
      timeoutMs: Number.POSITIVE_INFINITY,
      maxOutputBytes: 1024 * 1024,
    }),
    access.installed,
  );
  if (top.kind === "unread") {
    throw refuse(
      `git could not say where the repository starts (${top.why}); no workflow was written`,
    );
  }
  // An older git prints nothing where there is no work tree.
  return top.kind === "said" && top.text !== "" ? top.text : undefined;
}

// -------- acceptance gate --------

/**
 * The flywheel's acceptance bar lives in eval-ops, so a package that adopts
 * a change can use the same bar; re-exported here under its historical names.
 */
export {
  type FlywheelVerdict,
  evaluateFlywheelAcceptance,
  formatPassRate,
} from "@crewhaus/eval-ops/flywheel-acceptance";

// -------- the loop (injected steps → unit-testable accept/reject/dry-run) --------

/** What the optimize step reports back (the orchestrator's result, narrowed
 *  to what the flywheel needs). `applied` mirrors OptimizeSpecResult.applied:
 *  improvement ≥ threshold — NOT the flywheel acceptance verdict. */
export type FlywheelOptimizeOutcome = {
  readonly applied: boolean;
  /** The patched YAML, NOT yet written anywhere (accept-then-write). */
  readonly patchedYaml: string;
  readonly runId: string;
  /** The optimize artifacts dir (patch.json / report.json / evals/). */
  readonly outDir: string;
  readonly scoreBefore: number;
  readonly scoreAfter: number;
  readonly mutatorName: string;
  readonly iterations: number;
  /** Formatted `$0.0000` spend total from the budget meter. */
  readonly spendUsd: string;
};

export type FlywheelHooks = {
  /** Offline parse→lower gate. Throws to fail the phase. */
  readonly compileCheck: (yaml: string, phase: "pre-optimize" | "post-optimize") => void;
  /** One full eval pass of `yaml` over the flywheel's dataset. */
  readonly evalRun: (label: "before" | "after", yaml: string) => Promise<EvalRunSummary>;
  /** The optimize search, run WITHOUT write-back. */
  readonly optimize: () => Promise<FlywheelOptimizeOutcome>;
  /**
   * Apply the accepted patch: write-back + auto-register + regression pin, or file it
   * as a change. `measured` is what the acceptance gate read.
   */
  readonly applyAccepted: (
    outcome: FlywheelOptimizeOutcome,
    measured?: FlywheelAcceptedEvidence,
  ) => Promise<void>;
};

/** What the acceptance gate read: the before and after runs and its verdict. */
export type FlywheelAcceptedEvidence = {
  readonly before: EvalRunSummary;
  readonly after: EvalRunSummary;
  readonly verdict: FlywheelVerdict;
};

export type FlywheelOutcome =
  | "accepted"
  | "accepted-dry-run"
  | "rejected"
  | "no-improvement"
  | "patch-compile-failed";

export type FlywheelRunResult = {
  readonly outcome: FlywheelOutcome;
  readonly reason: string;
  readonly verdict?: FlywheelVerdict;
  readonly before?: EvalRunSummary;
  readonly after?: EvalRunSummary;
  readonly optimize?: FlywheelOptimizeOutcome;
};

/**
 * The complete loop with accept-then-write semantics. The source spec is
 * only ever touched by `hooks.applyAccepted`, which runs exactly when the
 * acceptance gate passed AND `dryRun` is false — every other path leaves
 * the working tree byte-identical, so there is nothing to revert. A
 * pre-optimize compile failure propagates (nothing was spent yet); a
 * post-optimize compile failure maps to `"patch-compile-failed"` (the
 * optimizer produced YAML the compiler rejects — an error, but the source
 * is untouched).
 */
export async function runFlywheelLoop(opts: {
  readonly sourceYaml: string;
  readonly dryRun: boolean;
  readonly hooks: FlywheelHooks;
}): Promise<FlywheelRunResult> {
  const { hooks } = opts;
  // 1. Offline sanity gate — a spec that doesn't compile must never reach
  //    the (paid) eval/optimize stages.
  hooks.compileCheck(opts.sourceYaml, "pre-optimize");

  // 2. Baseline eval.
  const before = await hooks.evalRun("before", opts.sourceYaml);

  // 3. Optimize — no write-back; the patch stays in memory.
  const optimize = await hooks.optimize();
  if (!optimize.applied) {
    return {
      outcome: "no-improvement",
      reason: "optimizer found no improvement above its threshold — spec untouched",
      before,
      optimize,
    };
  }

  // 4. Post-patch compile gate: if the winning candidate somehow produced
  //    YAML the parser rejects, stop here — the source was never written.
  try {
    hooks.compileCheck(optimize.patchedYaml, "post-optimize");
  } catch (err) {
    return {
      outcome: "patch-compile-failed",
      reason: `patched spec no longer compiles: ${err instanceof Error ? err.message : String(err)}`,
      before,
      optimize,
    };
  }

  // 5. After-eval on the patched spec (same dataset/graders/seed).
  const after = await hooks.evalRun("after", optimize.patchedYaml);

  // 6. Acceptance gate.
  const verdict = evaluateFlywheelAcceptance(before, after);
  if (!verdict.accepted) {
    return { outcome: "rejected", reason: verdict.reason, verdict, before, after, optimize };
  }

  // 7. Accepted. --dry-run stops here — everything ran, nothing writes.
  if (opts.dryRun) {
    return {
      outcome: "accepted-dry-run",
      reason: `${verdict.reason} (--dry-run: spec NOT written)`,
      verdict,
      before,
      after,
      optimize,
    };
  }
  await hooks.applyAccepted(optimize, { before, after, verdict });
  return { outcome: "accepted", reason: verdict.reason, verdict, before, after, optimize };
}

// -------- report --------

/** One-screen flywheel report, printed after every run. */
export function formatFlywheelReport(
  result: FlywheelRunResult,
  extras: {
    readonly specPath: string;
    readonly datasetName: string;
    readonly sampleCount: number;
    readonly budgetUsd: number;
    readonly artifactsDir: string;
  },
): string[] {
  const lines: string[] = ["── flywheel report ──────────────────────────────"];
  lines.push(`spec:      ${extras.specPath}`);
  lines.push(`dataset:   ${extras.datasetName} (${extras.sampleCount} samples)`);
  if (result.before !== undefined && result.after !== undefined) {
    const b = result.before.aggregates.passRate;
    const a = result.after.aggregates.passRate;
    const delta = ((a - b) * 100).toFixed(1);
    lines.push(
      `pass_rate: ${formatPassRate(b)} → ${formatPassRate(a)} (Δ ${a >= b ? "+" : ""}${delta} pts)`,
    );
  } else if (result.before !== undefined) {
    lines.push(`pass_rate: ${formatPassRate(result.before.aggregates.passRate)} (baseline only)`);
  }
  if (result.verdict !== undefined) {
    lines.push(
      `samples:   ${result.verdict.recoveries} recovered / ${result.verdict.regressions} regressed`,
    );
  }
  if (result.optimize !== undefined) {
    // "optimizer spend/budget", not just "spend/budget": the budget meters
    // ONLY the optimizer's mutation model calls — eval spend (before/after
    // acceptance evals + per-iteration fitness evals) bills outside it.
    lines.push(
      `optimizer: ${result.optimize.mutatorName} · ${result.optimize.iterations} iteration(s) · ` +
        `optimizer spend ${result.optimize.spendUsd} (optimizer budget $${extras.budgetUsd.toFixed(2)})`,
    );
  }
  const verdictLabel: Record<FlywheelOutcome, string> = {
    accepted: "ACCEPTED — patch written back",
    "accepted-dry-run": "ACCEPTED (dry-run) — spec NOT written",
    rejected: "REJECTED — spec untouched",
    "no-improvement": "NO IMPROVEMENT — spec untouched",
    "patch-compile-failed": "PATCH COMPILE FAILED — spec untouched",
  };
  lines.push(`verdict:   ${verdictLabel[result.outcome]}`);
  lines.push(`           ${result.reason}`);
  lines.push(`artifacts: ${extras.artifactsDir}`);
  lines.push("─────────────────────────────────────────────────");
  return lines;
}

// -------- scaffolding (`flywheel init`) --------

/**
 * Derived from `@crewhaus/hangar-server`'s `SCAFFOLDED_WORKFLOWS`, which is
 * the single source of truth for these filenames: the Hangar flywheel
 * endpoint reports what it finds in `.github/workflows`, and when it kept
 * its own hand-written list of names the two drifted apart silently. The
 * `join` stays here — this is a path on THIS machine's disk, and the server
 * matches on the basename.
 */
export const FLYWHEEL_WORKFLOW_RELPATH = join(
  ...WORKFLOWS_DIR_SEGMENTS,
  SCAFFOLDED_WORKFLOWS.flywheel,
);

export type ScaffoldResult = { readonly path: string; readonly action: "wrote" };

/**
 * Write a workflow scaffold, refusing to overwrite an existing file unless
 * `force` (shared by `flywheel init` and `init --ci`). Throws
 * FlywheelConfigError on refusal so the CLI maps it to a clean `die()`.
 */
export function scaffoldWorkflowFile(opts: {
  readonly rootDir: string;
  readonly relPath: string;
  readonly content: string;
  readonly force: boolean;
}): ScaffoldResult {
  const path = join(opts.rootDir, opts.relPath);
  if (existsSync(path) && !opts.force) {
    throw new FlywheelConfigError(`${path} already exists — pass --force to overwrite`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, opts.content);
  return { path, action: "wrote" };
}

/**
 * Normalize a repo-root-relative harness dir for embedding in a scaffolded
 * workflow: POSIX separators, no leading `./`, no trailing slash; "" means
 * the harness IS the repo root. Shared by both workflow builders.
 */
export function normalizeHarnessDir(dir: string | undefined): string {
  if (dir === undefined) return "";
  const cleaned = dir.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\.\//, "");
  return cleaned === "." ? "" : cleaned;
}

/**
 * The GitHub Actions schedule, adapted from the EP01 demo's
 * `concierge-flywheel.yml`: nightly cron + manual dispatch, budget knobs as
 * FLYWHEEL_* env, PR creation via `gh` for HUMAN review. It never merges on
 * its own, and `crewhaus flywheel run` never writes an unaccepted patch, so
 * every change that reaches the default branch passed both the acceptance
 * gate and a human.
 *
 * `harnessDir` (repo-root-relative, "" = root) points the job's
 * working-directory at a nested harness AND prefixes the artifact upload
 * `path:` — actions paths resolve from the repo root and do NOT honor
 * `defaults.run.working-directory` (finding 7).
 *
 * `suite` (NEW-HUNT-8) appends the nightly TIER step beside the flywheel run,
 * so a team driving its flywheel from CI gets the same `--suite` wiring
 * `init --ci` and `init --sentinel` already emit instead of hand-composing
 * it. Absent it, the document is byte-identical to the pre-suite scaffold.
 */
export function buildFlywheelWorkflowYaml(
  opts: { readonly harnessDir?: string; readonly suite?: string } = {},
): string {
  const sub = normalizeHarnessDir(opts.harnessDir);
  const prefix = sub === "" ? "" : `${sub}/`;
  const workingDirLine = sub === "" ? "" : `\n        working-directory: ${sub}`;
  const subdirNote =
    sub === ""
      ? `# If your harness lives in a subdirectory, re-run \`crewhaus flywheel init\`
# from inside it (the CLI detects the git root and prefixes everything), or
# hand-set jobs.flywheel.defaults.run.working-directory AND prefix the
# artifact upload path: — actions paths resolve from the repo root and do
# NOT honor working-directory. The CLI resolves the spec, dataset, graders,
# and .crewhaus state from the working directory (standalone-harness
# convention).`
      : `# Scaffolded for the harness at ${sub}/ — the job's working-directory and
# the artifact upload path: are already pointed there. The CLI resolves the
# spec, dataset, graders, and .crewhaus state from the working directory
# (standalone-harness convention).`;
  return `# crewhaus-flywheel.yml — scaffolded by \`crewhaus flywheel init\`.
#
# The nightly self-improvement loop, unattended:
#   compile gate -> baseline eval -> optimize (budget-capped) -> post-patch
#   compile -> after eval -> acceptance gate (pass_rate strictly up AND zero
#   per-sample regressions) -> on accept, the spec is written back and this
#   workflow opens a PR for HUMAN review.
#
# Invariants (do not weaken):
#   - it NEVER merges on its own — a human is always the last gate;
#   - the optimizer only rewrites agent.instructions (spec-patch's
#     OPTIMIZABLE_PATHS enforces it) — \`permissions:\` stays human-reviewed;
#   - \`crewhaus flywheel run\` applies the patch only AFTER the acceptance
#     gate passes, so a rejected night leaves the tree byte-identical.
#
# Required repo secrets:
#   ANTHROPIC_API_KEY  — billed by eval + optimize. FLYWHEEL_BUDGET_USD caps
#                        ONLY the optimizer's mutation model calls; eval
#                        spend (before/after acceptance evals + the
#                        per-iteration fitness evals) is NOT metered by it.
#   FLYWHEEL_GH_TOKEN  — a PAT (or GitHub App token) with contents:write +
#                        pull-requests:write on this repo. Passed explicitly
#                        instead of the default GITHUB_TOKEN so the opened PR
#                        can trigger downstream CI (default-token pushes don't).
#
${subdirNote}

name: crewhaus-flywheel

on:
  schedule:
    # Nightly. Odd minute on purpose — avoids the top-of-hour stampede when
    # every cron on GitHub fires at once and gets delayed.
    - cron: "13 7 * * *"
  workflow_dispatch:
    inputs:
      optimizer_budget_usd:
        description: "Hard USD cap for the OPTIMIZER's mutation model calls this run (eval spend is billed separately, not metered by this)"
        required: false
        default: "2.00"
      iterations:
        description: "Optimizer iterations"
        required: false
        default: "3"

# Only one flywheel run at a time; a manual dispatch waits for a mid-flight
# nightly run instead of racing on the same crewhaus.yaml.
concurrency:
  group: crewhaus-flywheel
  cancel-in-progress: false

permissions:
  contents: write # push the accepted patch on a branch
  pull-requests: write # open the PR

jobs:
  flywheel:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    defaults:
      run:
        shell: bash${workingDirLine}
    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
          token: \${{ secrets.FLYWHEEL_GH_TOKEN }}

      - name: Install Bun
        uses: oven-sh/setup-bun@v2

      - name: Install crewhaus CLI
        run: |
          bun add -g crewhaus
          echo "$HOME/.bun/bin" >> "$GITHUB_PATH"

      - name: Run the flywheel
        env:
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          # Knobs (workflow_dispatch overrides the nightly defaults). The env
          # name is kept verbatim from the EP01 demo for continuity — the
          # dispatch input is named for what it actually meters (see
          # \`crewhaus flywheel --help\`).
          FLYWHEEL_BUDGET_USD: \${{ github.event.inputs.optimizer_budget_usd || '2.00' }}
          FLYWHEEL_ITERATIONS: \${{ github.event.inputs.iterations || '3' }}
          FLYWHEEL_SEED: "1" # deterministic mutator => reproducible PRs
          FLYWHEEL_CONCURRENCY: "1" # low-TPM-tier safe; raise if your key allows
        run: crewhaus flywheel run

      - name: Open a PR when the spec improved
        env:
          GH_TOKEN: \${{ secrets.FLYWHEEL_GH_TOKEN }}
        run: |
          if git diff --quiet -- crewhaus.yaml; then
            echo "no accepted improvement tonight — nothing to open (success-by-doing-nothing)"
            exit 0
          fi
          STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
          BRANCH="flywheel/\${STAMP}"
          git config user.name "crewhaus-flywheel[bot]"
          git config user.email "flywheel@crewhaus.ai"
          git checkout -b "\${BRANCH}"
          git add crewhaus.yaml
          git commit -m "flywheel: nightly self-improvement \${STAMP}"
          git push -u origin "\${BRANCH}"
          # A human reviews the rewritten agent.instructions and merges.
          # NEVER add an auto-merge step here — the human gate is the point.
          gh pr create \\
            --title "flywheel: nightly self-improvement (\${STAMP})" \\
            --body "Opened by the crewhaus flywheel. The acceptance gate passed (pass_rate strictly up, zero per-sample regressions). Review the rewritten \\\`agent.instructions\\\` — \\\`permissions:\\\` were not touched. Run artifacts are attached to this workflow run."

      - name: Upload run artifacts
        # Keep before/after results + the optimize trajectory even on nights
        # the flywheel writes nothing — that history proves the system works.
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: flywheel-run-\${{ github.run_id }}
          # Action paths resolve from the repo root — they do NOT honor
          # defaults.run.working-directory, hence the explicit prefix for a
          # nested harness.
          path: ${prefix}.crewhaus/flywheel/
          if-no-files-found: ignore
          retention-days: 30
${suiteFlywheelStep(opts.suite)}`;
}

/**
 * NEW-HUNT-8 — the optional nightly TIER step appended to the flywheel cron
 * (`crewhaus flywheel init --suite <suite.yaml>`). Complementary, not a
 * replacement: the flywheel above answers "can the optimizer improve the
 * spec tonight", the tier answers "does the nightly suite still pass". It
 * runs even when the flywheel step failed (`if: always()`) so one red signal
 * never hides the other, and it runs LAST so a tier failure cannot stop the
 * improvement PR from being opened. Absent `--suite` this contributes
 * nothing — the workflow is byte-identical to the pre-NEW-HUNT-8 scaffold.
 */
function suiteFlywheelStep(suite: string | undefined): string {
  if (suite === undefined) return "";
  return `
      - name: Run the nightly suite tier
        # Runs even if the flywheel failed — an optimizer blow-up must not
        # hide (or be hidden by) a tier regression.
        if: always()
        env:
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
        run: |
          crewhaus eval suite ${suite} --tier nightly --gate
`;
}

/**
 * 0.6.0 §9.1 (loop 7) — where the nightly MODEL-PLAN job is scaffolded. A
 * second workflow beside `crewhaus-flywheel.yml` rather than another step
 * inside it: the flywheel rewrites prompts and the model-plan job rewrites
 * the roster, they have different failure modes and different reviewers, and
 * a red audit must still be able to open the replacement PR.
 */
export const MODEL_PLAN_WORKFLOW_RELPATH = join(
  ...WORKFLOWS_DIR_SEGMENTS,
  SCAFFOLDED_WORKFLOWS.modelPlan,
);

/**
 * 0.6.0 §9.1 (loop 7) — the nightly `models audit --propose` / `route propose`
 * job. It OPENS A PR and never merges: the roster, the rule targets and the
 * floor are human-owned (§9.3), so the last gate is a person every night.
 *
 * Three properties the file is written to guarantee, each asserted by a test
 * in `flywheel.test.ts`:
 *
 *   1. NO `--merge`, no `gh pr merge`, no `auto-merge`, no `--admin`. The
 *      grep test is the enforcement — a future edit that adds one fails CI
 *      rather than shipping a loop that closes itself.
 *   2. `continue-on-error` on the audit step. `models audit` EXITS 1 on a
 *      retired model, and that is exactly the night the replacement PR is
 *      most wanted: a red audit that aborted the job would suppress the fix
 *      it just found.
 *   3. `--today` is left UNSET. The audit reads the wall clock on purpose
 *      here — a sunset that passed today should redden today's run. The flag
 *      exists so TESTS can pin the clock, not so a schedule can freeze it.
 *
 * `harnessDir` (repo-root-relative, "" = the harness IS the root) points the
 * job's working-directory and prefixes the artifact upload path — actions
 * paths resolve from the repo root and do NOT honor
 * `defaults.run.working-directory` (finding 7).
 */
export function buildModelPlanWorkflowYaml(opts: { readonly harnessDir?: string } = {}): string {
  const sub = normalizeHarnessDir(opts.harnessDir);
  const prefix = sub === "" ? "" : `${sub}/`;
  const workingDirLine = sub === "" ? "" : `\n        working-directory: ${sub}`;
  return `# crewhaus-model-plan.yml — scaffolded by \`crewhaus flywheel init --model-plan\`.
#
# The nightly MODEL-PLAN loop (0.6.0 §9.1):
#   models audit --propose   -> a replacement patch for every slot whose model
#                               has retired (the audit itself exits 1 on one,
#                               which is why this step is continue-on-error:
#                               a red audit is the night you most want the PR)
#   route propose            -> whitelisted routing-policy patches mined from
#                               the reward scoreboard, written as the same
#                               suggestions.json \`optimize --from-advice\` eats
#
# Invariants (do not weaken):
#   - it NEVER merges. No \`gh pr merge\`, no auto-merge, no --admin. The
#     roster, the rule targets and the reward floor are human-owned (§9.3);
#     the PR is the gate and a grep test in the CLI asserts this file has no
#     merge verb in it.
#   - nothing is applied here. \`models audit --propose\` writes patch.json and
#     \`route propose\` writes suggestions.json; both are review artifacts.
#     Applying a routing patch means \`crewhaus optimize --from-advice ...
#     --routing as-declared --warm-arms\`, which eval-gates it first.
#   - the audit reads the WALL CLOCK. \`--today\` is deliberately unset: a
#     model that retired today should redden today's run.
#
# Required repo secrets:
#   MODEL_PLAN_GH_TOKEN  — a PAT (or GitHub App token) with contents:write +
#                          pull-requests:write. Passed explicitly instead of
#                          the default GITHUB_TOKEN so the opened PR can
#                          trigger downstream CI.
#
# No model credentials are needed: every verb in this job is OFFLINE (it reads
# the pricing/capability tables, the spec and \`.crewhaus/routing/arms.jsonl\`).

name: crewhaus-model-plan

on:
  schedule:
    # Nightly, offset from the flywheel's 07:13 so the two never contend for
    # the same checkout.
    - cron: "41 5 * * *"
  workflow_dispatch:

concurrency:
  group: crewhaus-model-plan
  cancel-in-progress: false

permissions:
  contents: write # push the proposal branch
  pull-requests: write # open the PR

jobs:
  model-plan:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    defaults:
      run:
        shell: bash${workingDirLine}
    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
          token: \${{ secrets.MODEL_PLAN_GH_TOKEN }}

      - name: Install Bun
        uses: oven-sh/setup-bun@v2

      - name: Install crewhaus CLI
        run: |
          bun add -g crewhaus
          echo "$HOME/.bun/bin" >> "$GITHUB_PATH"

      - name: Audit the model plan and propose replacements
        # continue-on-error ON PURPOSE: \`models audit\` exits 1 when a slot's
        # model is already past its retirement date, and that is precisely the
        # night the replacement PR must still be opened.
        continue-on-error: true
        run: crewhaus models audit --propose -o .crewhaus/model-plan

      - name: Mine the routing scoreboard
        continue-on-error: true
        run: crewhaus route propose -o .crewhaus/model-plan

      - name: Open a PR when anything was proposed
        env:
          GH_TOKEN: \${{ secrets.MODEL_PLAN_GH_TOKEN }}
        run: |
          if [ ! -f .crewhaus/model-plan/patch.json ] && [ ! -f .crewhaus/model-plan/suggestions.json ]; then
            echo "nothing proposed tonight — the roster is current and the scoreboard has no whitelisted change"
            exit 0
          fi
          STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
          BRANCH="model-plan/\${STAMP}"
          git config user.name "crewhaus-model-plan[bot]"
          git config user.email "model-plan@crewhaus.ai"
          git checkout -b "\${BRANCH}"
          git add -f .crewhaus/model-plan
          git commit -m "model-plan: nightly proposal \${STAMP}"
          git push -u origin "\${BRANCH}"
          # A human reads the proposal and decides. NEVER add an auto-merge
          # step here — the roster and the reward floor are human-owned.
          gh pr create \\
            --title "model-plan: nightly proposal (\${STAMP})" \\
            --body "Opened by the crewhaus model-plan job. NOTHING was applied. \\\`patch.json\\\` lists the replacement for every slot whose model has retired; \\\`suggestions.json\\\` lists the whitelisted routing changes mined from the reward scoreboard. Verify a replacement with \\\`crewhaus model right-size\\\`, and eval-gate a routing change with \\\`crewhaus optimize <spec> --from-advice .crewhaus/model-plan/suggestions.json --routing as-declared --warm-arms\\\`."

      - name: Upload the proposal
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: model-plan-\${{ github.run_id }}
          # Action paths resolve from the repo root — they do NOT honor
          # defaults.run.working-directory, hence the explicit prefix.
          path: ${prefix}.crewhaus/model-plan/
          if-no-files-found: ignore
          retention-days: 30
`;
}

/** Printed after `flywheel init` (and folded into `flywheel --help`): the
 *  env knobs the scaffolded workflow steers the run with. */
export function formatFlywheelKnobsGuide(): string[] {
  return [
    "flywheel env knobs (flag > env > default — same names as the EP01 demo):",
    `  ${FLYWHEEL_ENV_KNOBS.budgetUsd}=<usd>     optimizer model-call budget (default ${FLYWHEEL_DEFAULT_KNOBS.budgetUsd.toFixed(2)})`,
    `  ${FLYWHEEL_ENV_KNOBS.iterations}=<n>      optimizer iterations (default ${FLYWHEEL_DEFAULT_KNOBS.iterations})`,
    `  ${FLYWHEEL_ENV_KNOBS.seed}=<n>            deterministic seed (default ${FLYWHEEL_DEFAULT_KNOBS.seed})`,
    `  ${FLYWHEEL_ENV_KNOBS.concurrency}=<n>     eval fan-out (default ${FLYWHEEL_DEFAULT_KNOBS.concurrency}; 30k-TPM-tier safe)`,
    `  note: ${FLYWHEEL_ENV_KNOBS.budgetUsd} caps ONLY the optimizer's mutation model calls —`,
    "  eval spend (the before/after acceptance evals and the per-iteration fitness",
    "  evals) is NOT metered by this budget.",
  ];
}
