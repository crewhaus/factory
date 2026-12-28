/**
 * Retry a run that ended without finishing its work: the one re-run primitive with
 * `runs.create`'s `from` ({@link planRerun}), plus the run's one retry claim.
 *
 * A retry needs the run to have ended `interrupted` or `failed`, and its request kept. Its
 * effect claims `retry/<run>` on the run ledger before it starts anything: the first
 * claim starts the new run (its `queued` row carries `attemptOf`), and any later one
 * starts nothing and answers `conflict` naming the attempt already started. When Home
 * skipped its automatic retry, someone who asks for the retry still gets one. A retry
 * queues (`admission: queue`), so a managed daemon that is not running picks it up when
 * it starts. Whether whoever asked may start it is asked before the claim is taken, so a
 * retry refused there leaves the run's one retry to someone who may. The new run carries
 * the marks the plan answers, whichever head asked.
 */
import type { ModelRead, RunsState } from "./projector";
import { outcomeOf } from "./refusal";
import { claimRetry, newestRunState, planRerun } from "./rerun";
import {
  API_RUN_NOT_ALLOWED_MESSAGE,
  type RunCreateValue,
  type RunHome,
  type RunPlan,
  type RunRefusal,
  START_PERMISSION,
  runAdapterFor,
} from "./runs";

export type RetryRequest = {
  readonly harnessDir: string;
  /** The harness id (`hrn_…`). */
  readonly harness: string;
  readonly target: string;
  /** The run to retry. */
  readonly runId: string;
  /** The new run's id; minted by the head. */
  readonly newRunId: string;
  readonly envVars: Readonly<Record<string, string | undefined>>;
  readonly now: number;
  readonly home: RunHome;
  /** The run's newest state as the caller saw it: another answers `precondition_failed`. */
  readonly expect?: string;
  /** A retry Home started on its own (`retry-once`): the new run's trigger kind is `retry`. */
  readonly automatic?: boolean;
  /** The read of the runs model the head already has; without one the ledger is folded. */
  readonly runs?: ModelRead<RunsState>;
};

/** What a retry's effect answers: the new run, or the attempt a first retry already started. */
export type RetryValue = RunCreateValue & { readonly attempt?: string };

/** Plan a retry of `runId`, refusing before anything is written when it cannot be one. */
export async function planRetry(req: RetryRequest): Promise<RunPlan<RetryValue>> {
  const planned = planRerun(req.harnessDir, req.runId, {
    mode: "retry",
    harness: req.harness,
    envVars: req.envVars,
    now: req.now,
    ...(req.runs !== undefined ? { runs: req.runs } : {}),
  });
  if (!planned.ok) return planned;
  const state = newestRunState(planned.rows);
  if (req.expect !== undefined && req.expect !== state) {
    const refusal: RunRefusal = {
      code: "precondition_failed",
      reason: "state_changed",
      message: `The run is ${state} now, not ${req.expect}. Look again before retrying it.`,
      current: state,
    };
    return { ok: false, refusal };
  }
  const create = await runAdapterFor(req.target).createRun({
    harnessDir: req.harnessDir,
    harness: req.harness,
    target: req.target,
    runId: req.newRunId,
    input: planned.input,
    admission: "queue",
    attemptOf: req.runId,
    ...(req.automatic === true ? { triggerKind: "retry" as const } : {}),
    ...(planned.marks !== undefined ? { marks: planned.marks } : {}),
    home: req.home,
  });
  if (!create.ok) return create;
  return {
    ok: true,
    async effect(receipt, check) {
      if (!check(START_PERMISSION)) {
        return {
          settle: { state: "rejected", outcome: outcomeOf("forbidden") },
          value: { problem: API_RUN_NOT_ALLOWED_MESSAGE, warnings: [] },
        };
      }
      const claimed = claimRetry(
        req.harnessDir,
        req.runId,
        { cmd: receipt.id, by: receipt.actor },
        { asked: req.automatic !== true },
      );
      if (!claimed.ok) {
        return {
          settle: { state: "rejected", outcome: outcomeOf("conflict") },
          value: {
            problem:
              claimed.code === "exists"
                ? "this run was already retried"
                : `the retry could not be claimed (${claimed.code})`,
            warnings: [],
            ...(claimed.ok === false && claimed.attempt !== undefined
              ? { attempt: claimed.attempt }
              : {}),
          },
        };
      }
      return create.effect(receipt, check);
    },
  };
}
