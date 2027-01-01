/**
 * The runtime area's recovery half in Home: retrying a run (`runs.retry`), retrying an
 * interrupted run once on its own when it asked to be (`onInterrupt: "retry-once"`), and
 * cancelling queued runs that waited past their queue limit, whose asker may no longer start
 * them, or that wait under an owner's rule for the assistant that no longer lets them start.
 * That is asked again on every pass, whatever changed since the last: a daemon starts what
 * Home admitted and cannot ask, a role can end without an access change (a harness leaves a
 * group), and a harness that was not there comes back.
 *
 * Both sweeps run every minute, and once on the first tick after boot recovery. They act
 * only through the run ledger's claims, so two Homes over one harness start one retry and
 * cancel a queued run once; no read (`runs.get`, `runs.list`) ever cancels or retries.
 */
import { expireQueuedRuns, retryOnceCandidates } from "@crewhaus/control-service";
import type { Sweep } from "../scheduler-host";
import type { HomePorts } from "../sweeps";
import type { HomeAreaRuntime } from "./areas";
import { retryHandler } from "./runs";

/**
 * Retry each interrupted run that asked for one automatic retry, as the one who queued it: a
 * member who may still start runs there, or this computer's own user. Anyone else's one
 * retry is claimed as skipped, and nothing starts; a person may still ask for it.
 */
export const RETRY_ONCE_SWEEP: Sweep<HomePorts> = {
  name: "runs-retry-once",
  everyMs: 60_000,
  run: async ({ home, warn }) => {
    const retryOnce = home.retryOnce;
    if (retryOnce === undefined) return;
    for (const harness of home.liveHarnesses()) {
      let candidates: ReturnType<typeof retryOnceCandidates>;
      try {
        candidates = retryOnceCandidates(harness.dir);
      } catch (err) {
        warn(`the interrupted runs of ${harness.id}: ${(err as Error).message}`);
        continue;
      }
      for (const run of candidates) {
        try {
          await retryOnce(harness, run);
        } catch (err) {
          warn(`retrying ${run.runId}: ${(err as Error).message}`);
        }
      }
    }
  },
};

/**
 * Cancel each queued run whose queue limit has passed, whose asker may no longer start it, or
 * that the rule for the assistant it waits under no longer lets start.
 */
export const QUEUE_EXPIRY_SWEEP: Sweep<HomePorts> = {
  name: "runs-queue-expiry",
  everyMs: 60_000,
  run: async ({ home, now, warn }) => {
    for (const harness of home.liveHarnesses()) {
      try {
        const { stopRunJob: stop, mayStart, ruledOut } = home;
        await expireQueuedRuns(harness.dir, now, {
          ...(stop !== undefined
            ? { stopRunJob: (_dir: string, runId: string) => stop(harness, runId) }
            : {}),
          ...(mayStart !== undefined ? { mayStart: (asker) => mayStart(harness, asker) } : {}),
          ...(ruledOut !== undefined ? { ruledOut: (cmds) => ruledOut(harness, cmds) } : {}),
        });
      } catch (err) {
        warn(`the queued runs of ${harness.id}: ${(err as Error).message}`);
      }
    }
  },
};

/** The recovery half of the runtime area's Home entry; `./work.ts` composes the area's slot. */
export const RECOVERY_HOME = {
  sweeps: [RETRY_ONCE_SWEEP, QUEUE_EXPIRY_SWEEP],
  handlers: { "runs.retry": retryHandler },
} as const satisfies Omit<HomeAreaRuntime, "area">;
