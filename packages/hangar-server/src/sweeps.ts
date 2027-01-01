import type { AccessHarness } from "@crewhaus/access-control";
import { refreshApproverProjections } from "@crewhaus/access-control";
import type { NotificationPorts, TickState } from "@crewhaus/attention/notifications";
import {
  CORE_PROJECTIONS,
  type ControlService,
  type HomeProjection,
  type Projection,
  type RuledOutReason,
  type RunCreator,
  commandsLedgerOf,
  endExpiredRules,
  expireIdempotencyClaims,
  projectOnce,
  workspaceCommandsLedger,
} from "@crewhaus/control-service";
import type { AdvisorItem } from "@crewhaus/harness-advice/advisor";
/**
 * The core's sweeps: what Home's tick keeps true while Home runs, in a window or as the
 * installed service. Each runs under its own system principal (`scheduler-host.ts`), and
 * none of them submits a job.
 *
 * | Sweep | Every | What it keeps true |
 * |---|---|---|
 * | `reconcile` | 10 s | a daemon started from a terminal is attached (a stale runfile is cleared); commands whose process died are recovered; `unknown` receipts settle by what their reconciler observes; approver lists follow group moves and grant ends; access taken away elsewhere (the CLI with Home stopped among them) settles what it left |
 * | `standing-rules` | 10 s | a standing rule past its end is ended |
 * | `claims` | 1 h | an idempotency key older than seven days can be used again |
 * | `inbound` | 1 h | a delivery's raw body is kept only while its receipt is open |
 * | `projector` | 2 s | every harness's read models under `cache/index/` follow its records, nudged harnesses first; each change they show is one line of the fleet's change log, which keeps its newest segments |
 *
 * Each step of `reconcile` is isolated: one that throws is warned about and the next runs.
 * The `notifications` sweep (every 10 s: each person is told what they asked to be told,
 * on the sinks they chose) is the attention area's (`v1/attention.ts`).
 */
import type { HostFacts } from "@crewhaus/harness-supervisor";
import type { ThredzSource } from "@crewhaus/knowledge-index";
import { sweepInboundRecords } from "./ingress";
import type { Sweep } from "./scheduler-host";

/**
 * The harnesses whose knowledge Home keeps up with: registered, not retired, and their folder
 * is there. Every harness that is there, where Home does not say which are registered.
 */
export function knownHarnesses(
  home: Pick<HomePorts, "liveHarnesses" | "registeredHarnesses">,
): ReturnType<HomePorts["liveHarnesses"]> {
  const registered = home.registeredHarnesses?.();
  if (registered === undefined) return home.liveHarnesses();
  const kept = new Set(registered);
  return home.liveHarnesses().filter(({ id }) => kept.has(id));
}

/** What Home lends its sweeps. */
export type HomePorts = {
  readonly hangarRoot: string;
  /** Every registered harness whose directory is there, as the sweeps visit them. */
  liveHarnesses(): ReadonlyArray<{ readonly id: string; readonly dir: string }>;
  /**
   * Every registered harness that is not retired, by id, its directory there or not: the
   * ones that keep a search index. Absent: no index is removed for a harness that left.
   */
  registeredHarnesses?(): readonly string[];
  /**
   * What Home last read of a harness's Thredz names, for its search index. Asks nothing of
   * the network. Absent, or `undefined`: no Thredz name is indexed.
   */
  knowledgeThredz?(harness: { readonly id: string; readonly dir: string }):
    | ThredzSource
    | undefined;
  /**
   * Ask the Thredz workspaces of these harnesses for the names that are due. Absent: none is
   * asked.
   */
  refreshThredzNames?(
    harnesses: ReadonlyArray<{ readonly id: string; readonly dir: string }>,
  ): Promise<void>;
  /** Every registered harness with the groups it is in now, for the approver lists. */
  accessHarnesses(): readonly AccessHarness[];
  /** Attach a daemon this Home does not hold (a no-op without a runfile, or with a pid held). */
  adoptIfRunfile(harnessDir: string): Promise<void>;
  /** `submit` takes a system actor: the quality sweep receipts an agent's baseline moves. */
  readonly control: Pick<ControlService["commands"], "recover" | "reconcile" | "submit">;
  /**
   * Hand a person's granted merge to its executor, once: Home's own command submit. Absent,
   * a granted merge waits for `crewhaus work merge`.
   */
  readonly submitMerge?: ControlService["commands"]["submit"];
  /**
   * Revoking access settles what it left: whenever the access revision is past the last
   * sweep, the work and approvals of whoever lost access are settled. Absent: nothing is.
   */
  readonly revocations?: Pick<ControlService["revocations"], "catchUp">;
  /** One pass of a harness's delegation rules, as the scheduler. Never from a read. */
  readonly delegations: Pick<ControlService["delegations"], "apply">;
  /**
   * Pause a harness's intake because the agreement's `pause-lane` fallback asked for it: a
   * `controls.pause` command under the scheduler, with the reason `decision-deadline`.
   * Answers whether the harness's operator record now says paused. The fallback's pause is
   * recorded as done only after that; a `false` or a throw leaves it owed for the next pass.
   * Absent: a due pause-lane fallback is not applied, and waits for a head that can pause.
   */
  pauseForDeadline?(harness: { readonly id: string; readonly dir: string }): Promise<boolean>;
  /**
   * What Home's notifications tick runs on, and what it keeps between ticks. Absent: the
   * notifications sweep tells no one.
   */
  readonly notifications?: { readonly ports: NotificationPorts; readonly state: TickState };
  /** The projections the projector keeps; the core's when absent. */
  readonly projections?: readonly Projection<unknown>[];
  /** Home's own projections the projector keeps (its plugin events); none when absent. */
  readonly homeProjections?: readonly HomeProjection<unknown>[];
  /**
   * One harness's open Advisor findings, gathered as its Advisor feed gathers them (a
   * preflight among them). Only the attention sweep calls it; no read does. Absent: no
   * findings are gathered.
   */
  advisorItems?(harness: { readonly id: string; readonly dir: string }): Promise<
    readonly AdvisorItem[]
  >;
  /**
   * Retry an interrupted run once, as the one who queued it, through the credential and the
   * sign-in session they queued it through: a member who still holds `h.run.submit` there, or
   * this computer's own user while no member is linked to them. `started` when a run started;
   * `refused` for a member who holds it no longer and for anyone else (the run's one retry is
   * then claimed as skipped, `permission` or `actor`); `skipped` otherwise, also while it can't
   * be told who queued it or whether a member is linked to them: a later pass asks again.
   * Absent: no run is retried on its own.
   */
  retryOnce?(
    harness: { readonly id: string; readonly dir: string },
    run: {
      readonly runId: string;
      readonly by: string;
      readonly credential?: string;
      readonly session?: string;
    },
  ): Promise<"started" | "refused" | "skipped">;
  /**
   * Whether whoever asked for a queued run may still start it on this harness, through what
   * they came through; `undefined` when that cannot be decided. Absent: nobody waiting is
   * asked about.
   */
  mayStart?(
    harness: { readonly id: string; readonly dir: string },
    asker: RunCreator,
  ): boolean | undefined;
  /**
   * Which of these commands, each of which queued a run that waits on this harness, the owner's
   * rule for the assistant they are under no longer lets start it, and why. Absent: no rule is
   * asked about.
   */
  ruledOut?(
    harness: { readonly id: string; readonly dir: string },
    cmds: readonly string[],
  ): ReadonlyMap<string, RuledOutReason>;
  /** This computer's facts, probed now (`readHostFacts`). Absent: Home does not probe. */
  hostFacts?(): HostFacts;
  /** Give up the place a start holds for a queued run (its pending job). */
  stopRunJob?(
    harness: { readonly id: string; readonly dir: string },
    runId: string,
  ): Promise<boolean>;
};

/** Run one step, warning on a throw so the next step still runs. */
export async function step(
  name: string,
  warn: (message: string) => void,
  run: () => Promise<unknown> | unknown,
): Promise<void> {
  try {
    await run();
  } catch (err) {
    warn(`${name} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const reconcile: Sweep<HomePorts> = {
  name: "reconcile",
  everyMs: 10_000,
  run: async ({ home, now, warn }) => {
    await step("adoption", warn, async () => {
      for (const harness of home.liveHarnesses()) {
        await step(`adoption of ${harness.id}`, warn, () => home.adoptIfRunfile(harness.dir));
      }
    });
    await step("command recovery", warn, () => home.control.recover("all"));
    await step("reconciliation", warn, () => home.control.reconcile("all"));
    await step("approver lists", warn, async () => {
      const answer = await refreshApproverProjections(home.hangarRoot, {
        harnesses: home.accessHarnesses(),
        now,
      });
      for (const failure of answer.projections.failed) {
        warn(`the approver list of ${failure.harness} was not updated: ${failure.reason}`);
      }
    });
    const revocations = home.revocations;
    if (revocations !== undefined) {
      await step("revocations", warn, () => revocations.catchUp());
    }
  },
};

const standingRules: Sweep<HomePorts> = {
  name: "standing-rules",
  everyMs: 10_000,
  run: async ({ home, now, warn }) => {
    for (const harness of home.liveHarnesses()) {
      await step(`the rules of ${harness.id}`, warn, () => endExpiredRules(harness.dir, now));
    }
  },
};

const claims: Sweep<HomePorts> = {
  name: "claims",
  everyMs: 3_600_000,
  run: async ({ home, now, warn }) => {
    const ledgers = [
      ...home.liveHarnesses().map((harness) => ({
        name: harness.id,
        ledger: commandsLedgerOf(harness.dir),
      })),
      { name: "Home", ledger: workspaceCommandsLedger(home.hangarRoot) },
    ];
    for (const { name, ledger } of ledgers) {
      await step(`the claims of ${name}`, warn, async () => {
        const swept = await expireIdempotencyClaims(ledger, now);
        if (swept.truncated) warn(`the claims of ${name} are more than one sweep lists`);
      });
    }
  },
};

const inbound: Sweep<HomePorts> = {
  name: "inbound",
  everyMs: 3_600_000,
  run: async ({ home, now, warn }) => {
    const swept = await sweepInboundRecords(home.hangarRoot, now, warn);
    if (swept.truncated) warn("the inbound records are more than one sweep looks at");
  },
};

const projector: Sweep<HomePorts> = {
  name: "projector",
  everyMs: 2_000,
  run: async ({ home, now, warn }) => {
    const report = await projectOnce({
      hangarRoot: home.hangarRoot,
      harnesses: home.liveHarnesses(),
      projections: home.projections ?? CORE_PROJECTIONS,
      ...(home.homeProjections !== undefined ? { homeProjections: home.homeProjections } : {}),
      now,
    });
    for (const failure of report.failed) {
      warn(`the read model ${failure.at} was not updated: ${failure.reason}`);
    }
  },
};

/** The core's sweeps, in the order they run on a tick. */
export const CORE_SWEEPS: readonly Sweep<HomePorts>[] = [
  reconcile,
  standingRules,
  claims,
  inbound,
  projector,
];
