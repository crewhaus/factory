/**
 * `crewhaus retire` as a command: the liveness check, the receipt, and the steps that end
 * what the harness could still do. `index.ts`'s `runRetire` reads the spec registry and
 * wires the heavy steps (backup, evidence, audit, knowledge, tombstone); this module runs
 * the rest around them (#507, #513):
 *
 *   - a harness whose daemon runs is refused before anything happens, dry run included,
 *     unless `--stop`, which stops it (adopting it first) and records it stopped;
 *   - the harness is disabled, its queued runs cancelled, its open approvals expired, its
 *     standing rules revoked and every area's revoker run, before the backup;
 *   - after the archive, `harness.retired` is appended to Home's lifecycle record and the
 *     registry row is marked archived.
 *
 * The receipt is a `controls.retire` in Home's own ledger: the harness's ledger moves into
 * the archive with its state. A dry run writes no receipt, runs no recovery and changes
 * nothing.
 */
import { hostname } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, type ReceiptEffect } from "@crewhaus/control-contract";
import {
  AREA_RUNTIMES,
  type GithubAccessPorts,
  type RetireItem,
  outcomeOf,
  retireItems,
  retireRefusal,
  retireRevokers,
  retireSteps,
} from "@crewhaus/control-service";
import {
  RetireError,
  type RetirementSteps,
  type StepOutcome,
  buildRetirementPlan,
  formatPlan,
  formatRetirementResult,
  runRetirement,
} from "@crewhaus/harness-lifecycle/retire";
import { openHangarRegistry, resolveHangarRoot } from "@crewhaus/harness-registry";
import {
  createProcessOps,
  loadEnvChain,
  readRunfile,
  systemClock,
  verifyRunfile,
} from "@crewhaus/harness-supervisor";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { containedSessionRoot } from "@crewhaus/session-store";
import {
  type DaemonCommandOptions,
  type DaemonCommandResult,
  directControl,
  harnessIdOf,
  resolveHarness,
  supervisorFor,
} from "./daemon-cmd";
import { githubAccess, homeRefusal } from "./github-access";
import { recordRetainedCopy } from "./people-retained";
import {
  peopleArtifactsIn,
  peopleArtifactsOf,
  removePeopleArtifacts,
  removeRehearsalCopies,
  removeRunTokens,
} from "./state-backup";

/** The steps `runRetire` wires itself, from the spec registry and the harness's files. */
export type HeavyRetireSteps = Pick<
  RetirementSteps,
  "backupState" | "complianceEvidence" | "auditVerify" | "pushKnowledge" | "tombstoneRegistry"
>;

export type RetireCommandOptions = {
  readonly harnessDir: string;
  /** The spec's registry name. */
  readonly specName: string;
  readonly archiveDir: string;
  readonly pins: Readonly<Record<string, string>>;
  readonly force: boolean;
  readonly pushKnowledge: boolean;
  readonly stop: boolean;
  readonly dryRun: boolean;
  readonly forceUnverified: boolean;
  /**
   * Keep the people records in the archived state (`--include-people`): recorded in the
   * people vault before the move, so erasing that person names the archive.
   */
  readonly includePeople?: boolean;
  readonly heavy: HeavyRetireSteps;
  /** The seams the daemon verbs take: env, process ops, clock, fetch, identity. */
  readonly opts?: DaemonCommandOptions;
  /** This computer's keychain, where Home keeps the tokens it issued; absent, its files. */
  readonly keychain?: KeychainPort;
  /** How GitHub is reached; injected in tests, which point it at a fake. */
  readonly github?: GithubAccessPorts["ports"];
};

/**
 * The archived state keeps no people record unless `--include-people` keeps them: then a
 * warning names them. A linked directory is never followed.
 */
function peopleLines(stateDir: string, include: boolean | undefined): string[] {
  if (include !== true) {
    const { undetermined } = peopleArtifactsIn(stateDir);
    const removed = removePeopleArtifacts(stateDir);
    return [
      ...(removed.length > 0
        ? [
            `  left ${removed.length} people file(s) out of the archived state: profile records and conversations that used a profile (--include-people keeps them)`,
          ]
        : []),
      ...(undetermined
        ? [
            "  warning: the people records could not be read whole, so every conversation's files were left out of the archived state",
          ]
        : []),
    ];
  }
  const kept = peopleArtifactsOf(stateDir);
  if (kept.length === 0) return [];
  const named = kept.slice(0, 10).join(", ");
  return [
    `  warning: kept ${kept.length} people file(s) in the archived state (--include-people): ${named}${kept.length > 10 ? `, and ${kept.length - 10} more` : ""}. Erasing that person names this archive; keep it private.`,
  ];
}

/** Whether the harness's daemon is running now, by its runfile. Only reads. */
export function daemonIsLive(harnessDir: string, opts: DaemonCommandOptions = {}): boolean {
  const runfile = readRunfile(harnessDir);
  if (runfile === undefined) return false;
  return verifyRunfile(runfile, opts.ops ?? createProcessOps()).live;
}

/** The core steps, as they ran, folded into the receipt's effects in run order. */
function effectRecorder() {
  const ordered: ReceiptEffect[] = [];
  return {
    ordered,
    push: (...effects: readonly ReceiptEffect[]) => {
      ordered.push(...effects);
    },
  };
}

/**
 * Run `crewhaus retire` once the spec and its registry pins are read: refuse a live
 * daemon without `--stop`, print the plan on a dry run, otherwise write the receipt and
 * run every step. Returns lines and an exit code; nothing here exits the process.
 *
 * First consumer: `runRetire` in `index.ts`.
 */
export async function retireCommand(o: RetireCommandOptions): Promise<DaemonCommandResult> {
  const opts = o.opts ?? {};
  const env = opts.env ?? process.env;
  // Whose access ends is said by the Home the shell names, never by one the folder's file does.
  const retiring = { command: "retire", cwd: opts.cwd };
  const elsewhere = homeRefusal(retiring);
  if (elsewhere !== undefined) {
    return { lines: [elsewhere], exitCode: EXIT_FOR_ERROR.invalid };
  }
  const hangarRoot = resolveHangarRoot(env);
  const registry = (() => {
    try {
      return openHangarRegistry({ env });
    } catch {
      return undefined;
    }
  })();
  const now = (opts.clock ?? systemClock).now;
  // Before anything is written, a dry run's plan included: in a folder Home does not list,
  // nothing says that the GitHub access Home has on record is not this harness's.
  const refusal = retireRefusal(
    {
      hangarRoot,
      registeredDirs: () => registry?.list() ?? [],
      homes: () => registry?.homes() ?? [],
      listUnreadable: () => registry?.unreadable(),
      // Whoever runs this is at Home's own computer.
      paths: true,
      now,
    },
    o.harnessDir,
  );
  if (refusal !== undefined) {
    return {
      lines: [
        `${o.specName}: not retired: ${refusal.message}`,
        ...(typeof refusal.verb === "string" ? [`  try: ${refusal.verb}`] : []),
      ],
      exitCode: EXIT_FOR_ERROR[refusal.code],
    };
  }
  const harnessId = harnessIdOf(o.harnessDir, opts);
  const revokers = retireRevokers(AREA_RUNTIMES);
  // The run and its plan ask the same list, so a dry run says what the retire says. With no
  // list to read, Home lists nothing here.
  const asked = {
    harnessDir: o.harnessDir,
    ...(harnessId !== undefined ? { harnessId } : {}),
    hangarRoot,
    registry: registry ?? { list: () => [], archive: () => undefined },
    paths: true,
    now,
    revokers,
  };
  const planned = await retireItems(asked);
  const items: RetireItem[] = [...planned.items];
  // What a revoker ends is listed; channel and service credentials none of them ends are
  // still the person's to revoke where they were issued.
  if (items.length > 0 && !planned.connections) {
    items.push({
      kind: "channel and service credentials",
      status: "manual",
      note: "none are registered here; revoke them where they were issued",
    });
  }
  let plan: ReturnType<typeof buildRetirementPlan>;
  try {
    plan = buildRetirementPlan({
      specName: o.specName,
      harnessDir: o.harnessDir,
      archiveDir: o.archiveDir,
      pins: o.pins,
      force: o.force,
      pushKnowledge: o.pushKnowledge,
      control: { daemonLive: daemonIsLive(o.harnessDir, opts), stop: o.stop, revokerItems: items },
    });
  } catch (err) {
    if (err instanceof RetireError) return { lines: [err.message], exitCode: 1 };
    throw err;
  }
  if (o.dryRun) return { lines: [...formatPlan(plan)], exitCode: 0 };

  const control = directControl(opts);
  try {
    await control.commands.recover({ harness: o.harnessDir });
  } catch {
    // Recovery is the writer's courtesy to the last crash, never a gate on this verb.
  }
  const ops = opts.ops ?? createProcessOps();
  const answer = await control.commands.submit(
    {
      kind: "controls.retire",
      ...(harnessId !== undefined ? { target: `home/harness/${harnessId}` } : {}),
      ledger: "workspace",
      onHarness: o.harnessDir,
      via: "cli",
      body: { stop: o.stop, force: o.force, forceUnverified: o.forceUnverified },
    },
    async (receipt) => {
      const effects = effectRecorder();
      const core = retireSteps({
        ...asked,
        receipt,
        stop: o.stop,
        stopDaemon: async () => {
          const supervisor = supervisorFor(resolveHarness(o.harnessDir, opts), opts, {
            enabled: false,
          });
          try {
            // Adopt before acting: a daemon this process did not start has no pid here.
            await supervisor.adopt();
            const stopped = await supervisor.stop();
            return stopped.stopped
              ? { ok: true, detail: `stopped${stopped.forced ? " (forced)" : ""}` }
              : {
                  ok: false,
                  detail:
                    "a live daemon holds the runfile but was not adopted; nothing was signalled",
                };
          } finally {
            supervisor.close();
          }
        },
        probe: ops,
        // Whoever runs this is at Home's own computer: a failure is said in full.
        raw: true,
        github: githubAccess(hangarRoot, retiring, o.keychain, o.github),
        sessionRoot: containedSessionRoot(o.harnessDir, loadEnvChain(o.harnessDir).vars) ?? null,
        holder: { pid: process.pid, host: hostname() },
      });
      let seen = 0;
      const coreStep = (run: () => Promise<StepOutcome>) => async () => {
        const outcome = await run();
        const all = core.effects();
        effects.push(...all.slice(seen));
        seen = all.length;
        return outcome;
      };
      const heavyStep =
        <A extends unknown[]>(
          run: (...args: A) => Promise<{ step: string; ok: boolean; detail: string }>,
        ) =>
        async (...args: A) => {
          const outcome = await run(...args);
          effects.push({ kind: `retire.${outcome.step}`, status: outcome.ok ? "done" : "failed" });
          return outcome;
        };
      // An archive kept with its people records is recorded before the state moves.
      if (o.includePeople === true) await recordRetainedCopy(env, o.harnessDir, "archive", now);
      const steps: RetirementSteps = {
        stopAndDisable: coreStep(core.stopAndDisable),
        cancelQueuedRuns: coreStep(core.cancelQueuedRuns),
        expireDecisions: coreStep(core.expireDecisions),
        revokeStandingRules: coreStep(core.revokeStandingRules),
        revokeConnections: coreStep(core.revokeConnections),
        backupState: heavyStep(o.heavy.backupState),
        complianceEvidence: heavyStep(o.heavy.complianceEvidence),
        auditVerify: heavyStep(o.heavy.auditVerify),
        pushKnowledge: heavyStep(o.heavy.pushKnowledge),
        tombstoneRegistry: heavyStep(o.heavy.tombstoneRegistry),
        keepDisabled: async () => {
          // The post-archive steps run only once the state is archived.
          effects.push({ kind: "retire.archive", status: "done" });
          return coreStep(core.keepDisabled)();
        },
        recordLifecycle: coreStep(core.recordLifecycle),
        archiveRegistryRow: coreStep(core.archiveRegistryRow),
      };
      try {
        const result = await runRetirement({
          plan,
          steps,
          dryRun: false,
          forceUnverified: o.forceUnverified,
        });
        const lines = [...formatRetirementResult(result)];
        // The state kept in the archive holds no run token: a daemon makes each
        // again at start, so nothing is lost.
        if (result.removedState) {
          const removed = removeRunTokens(join(plan.archiveDir, "crewhaus-state"));
          if (removed.length > 0) {
            lines.push(
              `  left ${removed.length} run token file(s) out of the archived state (a daemon makes each again at start)`,
            );
          }
          const copies = removeRehearsalCopies(join(plan.archiveDir, "crewhaus-state"));
          if (copies.length > 0) {
            lines.push(
              `  left ${copies.length} ${copies.length === 1 ? "rehearsal's copy" : "rehearsals' copies"} out of the archived state`,
            );
          }
          lines.push(...peopleLines(join(plan.archiveDir, "crewhaus-state"), o.includePeople));
        }
        // Retire is done only when every step after the archive did its part.
        if (result.postArchiveFailures.length > 0) {
          if (result.postArchiveFailures.some((f) => f.step === "keepDisabled")) {
            lines.push(
              `  It is archived, but not disabled where it lives: run \`crewhaus daemon disable\` in ${o.harnessDir}.`,
            );
          }
          return {
            settle: { state: "failed", effects: effects.ordered, outcome: outcomeOf("internal") },
            value: { lines, exitCode: 1 },
          };
        }
        return {
          settle: { state: "succeeded", effects: effects.ordered },
          value: { lines, exitCode: 0 },
        };
      } catch (err) {
        if (!(err instanceof RetireError)) throw err;
        return {
          settle: { state: "failed", effects: effects.ordered, outcome: outcomeOf("internal") },
          value: { lines: [err.message], exitCode: 1 },
        };
      }
    },
  );
  if (!answer.ok) {
    return {
      lines: [`${o.specName}: not retired — ${answer.refusal.message}`],
      exitCode: 1,
    };
  }
  const result = answer.replayed ? undefined : answer.value;
  const lines = result?.lines ?? [];
  const { id, state } = answer.receipt;
  return state === "succeeded"
    ? { lines: [...lines, `Done (${id})`], exitCode: 0 }
    : { lines: [...lines, `Not done (${id})`], exitCode: result?.exitCode || 1 };
}
