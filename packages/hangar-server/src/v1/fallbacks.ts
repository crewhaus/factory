/**
 * Home's minute sweep for the agreement's fallbacks (#517): one pass, as the scheduler,
 * over every live harness with a decision past its deadline and a fallback to apply, each
 * under the harness's mutating lease. The applier reads only the harness's own records
 * (`applyDueFallbacks` in `@crewhaus/control-service`); a `pause-lane` fallback pauses
 * the harness inside the same lease, through a `controls.pause` command under the
 * scheduler with the closed reason `decision-deadline`, and is recorded as done only once
 * the operator record says paused, so a pause that fails is tried again on the next pass.
 * A harness with nothing due is left as it is: no lease is taken and nothing is written. A
 * read never applies a fallback: it shows the decision as overdue.
 */
import { withMutatingLease } from "@crewhaus/control-records";
import { applyDueFallbacks, hasDueFallback } from "@crewhaus/control-service";
import { readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import { closedSessionRoot, containedSessionRoot } from "@crewhaus/session-store";
import type { Sweep } from "../scheduler-host";
import type { HomePorts } from "../sweeps";

/**
 * Where a pass looks: the harness's session root, as its environment files name it, when it lies
 * inside, and why it can't be opened when it can't.
 */
function whereOf(dir: string): { readonly rootDir?: string; readonly closed?: string } {
  try {
    const { vars } = readHarnessEnvFiles(dir);
    const [rootDir, closed] = [containedSessionRoot(dir, vars), closedSessionRoot(dir, vars)];
    return {
      ...(rootDir !== undefined ? { rootDir } : {}),
      ...(closed !== undefined ? { closed } : {}),
    };
  } catch {
    return {};
  }
}

export const DECISION_FALLBACKS_SWEEP: Sweep<HomePorts> = {
  name: "decision-fallbacks",
  everyMs: 60_000,
  run: async ({ home, now, warn }) => {
    for (const harness of home.liveHarnesses()) {
      const at = now;
      const where = whereOf(harness.dir);
      // The same lock-free read a pass starts with: nothing due, no pass.
      if (!hasDueFallback(harness.dir, { now: at, ...where })) continue;
      try {
        const held = await withMutatingLease(
          harness.dir,
          { head: "server", kind: "decisions.fallbacks" },
          () =>
            applyDueFallbacks(harness.dir, {
              now: at,
              appliedBy: "sys:scheduler",
              ...where,
              ...(home.pauseForDeadline !== undefined
                ? { pause: () => home.pauseForDeadline?.(harness) ?? Promise.resolve(false) }
                : {}),
            }),
          { waitMs: 0 },
        );
        if (!held.ok) {
          if (!("holder" in held)) {
            warn(
              `the decision fallbacks of ${harness.id} were not applied: its lease could not be taken (${held.code})`,
            );
          }
          continue;
        }
        for (const problem of held.value.problems) {
          warn(`the decision fallbacks of ${harness.id}: ${problem}`);
        }
      } catch (err) {
        warn(
          `the decision fallbacks of ${harness.id} were not applied: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  },
};
