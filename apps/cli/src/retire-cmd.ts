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
import { lstatSync, realpathSync } from "node:fs";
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
import { touchedForCopyOf } from "./people-touched";
import {
  COPY_FILTERED_PLACES,
  PEOPLE_ARTIFACT_DIRS,
  REHEARSAL_COPIES_DIR,
  RUN_TOKEN_FILES,
  conversationsLeftOutLines,
  leaveOutOfArchive,
  namesShown,
  peopleArtifactsIn,
  peopleArtifactsOf,
  peopleSourcesOf,
  removeRehearsalCopies,
  removeRunTokens,
  undecidedIn,
  unreadForConversations,
} from "./state-backup";

type RetireSeams = {
  /** After every step before the archive, before what it leaves out is asked for again. */
  readonly beforeMove?: () => void | Promise<void>;
  /** After the retirement moved the state, before what the archive keeps is made ready. */
  readonly afterRetirement?: (archiveDir: string) => void | Promise<void>;
};
let retireSeams: RetireSeams = {};

/** Test seam: run code after `crewhaus retire` moved the state. Pass `undefined` to restore. */
export function _setRetireCommandSeamsForTest(next: RetireSeams | undefined): void {
  retireSeams = next ?? {};
}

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

/** What an archive leaves out of the live state, or why that can't be told. */
type ArchiveAnswer =
  | { readonly ok: true; readonly found: ReturnType<typeof peopleArtifactsIn> | undefined }
  | { readonly ok: false; readonly why: string };

/**
 * What the archive will leave out for conversations that used a person's profile, asked of the
 * live state. The archive is the only copy that is left, so nothing goes from it because it
 * could not be read or placed: then this is not `ok`, and `why` names what that was.
 */
async function askForArchive(
  harnessDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<ArchiveAnswer> {
  const state = join(harnessDir, ".crewhaus");
  let linked: boolean;
  try {
    linked = lstatSync(state).isSymbolicLink();
  } catch {
    // No state to archive.
    return { ok: true, found: undefined };
  }
  const touched = touchedForCopyOf(harnessDir, env);
  if (touched.undetermined) {
    return {
      ok: false,
      why: `which conversations used a person's profile could not be read whole (.crewhaus/${peopleSourcesOf(touched)})`,
    };
  }
  if (linked) {
    if (touched.sessions.size === 0) return { ok: true, found: undefined };
    return {
      ok: false,
      why: "conversations here used a person's profile, and .crewhaus is a link, so an archive of it would keep what they left where it leads",
    };
  }
  const live = realpathSync(state);
  const names = [
    ...new Set([...undecidedIn(live, touched), ...(await unreadForConversations(live, touched))]),
  ].sort();
  if (names.length > 0) {
    return {
      ok: false,
      why: `conversations here used a person's profile, and what they left in ${names.length} place(s) of .crewhaus can't be told apart: ${namesShown(names)}`,
    };
  }
  return { ok: true, found: peopleArtifactsIn(live, touched) };
}

/** The two ways on from an answer that is not `ok`. */
const WAYS_ON = [
  "  Make that readable, or look there and move what you want to keep out of .crewhaus, then retire again.",
  "  Or pass --include-people: the archive then keeps all of it, and erasing that person names it.",
];

/**
 * The archived state keeps no people record, and nothing that a conversation that used a
 * person's profile left, by the answer the live state gave (`found`), unless
 * `--include-people` keeps them (`undefined`): then a warning names them. A linked directory is
 * never followed. Throws when a part could not be taken out.
 */
async function peopleLines(
  stateDir: string,
  found: ReturnType<typeof peopleArtifactsIn> | undefined,
): Promise<string[]> {
  if (found !== undefined) {
    const { left, removed } = await leaveOutOfArchive(stateDir, found);
    return [
      ...(removed.length > 0
        ? [
            `  left ${removed.length} people file(s) out of the archived state: profile records and conversations that used a profile (--include-people keeps them)`,
          ]
        : []),
      ...conversationsLeftOutLines(left).map((line) => `  ${line}`),
    ];
  }
  const kept = peopleArtifactsOf(stateDir);
  if (kept.length === 0) return [];
  return [
    `  warning: kept ${kept.length} people file(s) in the archived state (--include-people): ${namesShown(kept)}. Erasing that person names this archive; keep it private.`,
  ];
}

/**
 * What to do by hand when the archived state could not be made ready: it moved already, so
 * nothing is undone.
 */
function byHandLines(stateDir: string, cause: unknown, include: boolean | undefined): string[] {
  const names = [
    ...RUN_TOKEN_FILES,
    REHEARSAL_COPIES_DIR,
    ...(include === true ? [] : [...PEOPLE_ARTIFACT_DIRS, ...COPY_FILTERED_PLACES]),
  ];
  return [
    `  It is archived, but what an archive leaves out may still be in ${stateDir}: ${cause instanceof Error ? cause.message : String(cause)}`,
    `  Look there, or wherever that state is now, and delete by hand what you don't want kept: ${names.join(", ")}`,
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
  // An archive is the only copy left: it is made only where what it leaves out can be told.
  if (o.includePeople !== true) {
    const asked = await askForArchive(o.harnessDir, env);
    if (!asked.ok) {
      return { lines: [`${o.specName}: not retired: ${asked.why}`, ...WAYS_ON], exitCode: 1 };
    }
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
      let leftOut: ReturnType<typeof peopleArtifactsIn> | undefined;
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
        // Asked again now that nothing of the harness runs: a conversation may have used its
        // first note since.
        beforeMove: async () => {
          await retireSeams.beforeMove?.();
          if (o.includePeople === true) return { step: "beforeMove", ok: true, detail: "" };
          const asked = await askForArchive(o.harnessDir, env);
          if (!asked.ok) return { step: "beforeMove", ok: false, detail: asked.why };
          leftOut = asked.found;
          return { step: "beforeMove", ok: true, detail: "" };
        },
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
        let madeReady = true;
        if (result.removedState) {
          const archived = join(plan.archiveDir, "crewhaus-state");
          await retireSeams.afterRetirement?.(plan.archiveDir);
          try {
            const removed = removeRunTokens(archived);
            if (removed.length > 0) {
              lines.push(
                `  left ${removed.length} run token file(s) out of the archived state (a daemon makes each again at start)`,
              );
            }
            const copies = removeRehearsalCopies(archived);
            if (copies.length > 0) {
              lines.push(
                `  left ${copies.length} ${copies.length === 1 ? "rehearsal's copy" : "rehearsals' copies"} out of the archived state`,
              );
            }
            lines.push(...(await peopleLines(archived, leftOut)));
          } catch (err) {
            madeReady = false;
            lines.push(...byHandLines(archived, err, o.includePeople));
          }
        }
        // Retire is done only when the archive holds what it may, and every step after it did
        // its part.
        if (!madeReady || result.postArchiveFailures.length > 0) {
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
