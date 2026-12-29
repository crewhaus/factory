/**
 * `wireControl(deps, {mode, areas})`: the control plane's composition root. One call
 * builds what a head needs: the commands, the job adapter and recovery. A mode changes
 * where calls land and what runs in the background, never what a call does, so a CLI verb
 * and the matching Home control write the same receipt to the same ledger.
 *
 * | Mode | Head | What it adds |
 * |---|---|---|
 * | `server` | Home in a window | recovery over every registered harness and Home's own ledger, at boot |
 * | `resident` | Home as the installed service | the same, and a daemon start asked for before the machine booted runs |
 * | `direct` | the CLI | recovery of the one harness a verb acts on, before its first change |
 *
 * Home's reconcile sweep calls `commands.reconcile` on its tick, in either Home mode.
 *
 * Both modes get the same decision service (`decisions`, `rules`): a decision from Home
 * and one from the CLI are made by the same code against the same records.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { join } from "node:path";
import {
  type DomainChecker,
  type LocalIdentity,
  loadAccessSnapshot,
} from "@crewhaus/access-control";
import { openAuditLog } from "@crewhaus/audit-log";
import {
  type CommandReceipt,
  type CursorPosition,
  MACHINES,
  parseActor,
} from "@crewhaus/control-contract";
import {
  type ApproverRead,
  type LeaseProbe,
  createApproverReader,
  readApproverProjection,
  withControlLock,
} from "@crewhaus/control-records";
import type { HarnessSupervisor } from "@crewhaus/harness-supervisor";
import { type AgreementApprovalPort, finishAgreementApprovals } from "./agreement-approvals";
import { AREA_RUNTIMES, compositionProblems, delegatedActions } from "./areas";
import { type AssistantRules, createAssistantRules } from "./assistant-rules";
import {
  type Commands,
  type SettleAnswer,
  createCommands,
  receiptOf,
  settledRow,
} from "./commands";
import type { ControlCore, ControlMode } from "./context";
import { type Decisions, createDecisions } from "./decisions";
import { type Delegations, createDelegations } from "./delegations";
import {
  type AreaRuntime,
  type AuditSinkFor,
  type Executor,
  type ExecutorStamp,
  type Reconciler,
  type Reconciliation,
  type Settlement,
  executorDead,
  sameExecutor,
} from "./executor";
import { type JobAdapter, createJobAdapter } from "./jobs";
import { type LedgerChoice, commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { type ObjectPage, pageObjects } from "./pages";
import { nudgeFromReceipt } from "./projector";
import { type ReconcileCounts, createReconcile } from "./reconcile";
import { type RecoverCounts, type RecoverScope, createRecover } from "./recover";
import { type RevocationHarness, type Revocations, createRevocations } from "./revocation";
import { type Rules, createRules } from "./rules";
import {
  type ActorVerdict,
  type VerdictDeps,
  isCredentialed,
  receiptVerdict,
  verdictEnds,
} from "./verdict";

export { type ActorVerdict, type VerdictDeps, isCredentialed, receiptVerdict } from "./verdict";

/** How an `authorizeActor` question is meant, when it is not simply "may they now". */
export type AuthorizeHow = {
  /** As the records would answer at this time (epoch milliseconds) instead of now. */
  readonly at?: number;
  /**
   * What answers someone whose yes would rest on a group, while nothing can tell which groups
   * the harness is in: `"none"`, the default, counts it in none, so whatever starts something
   * is refused; `"undecided"` answers `undefined`, for a reader that starts nothing and can
   * leave what it asks about for later (the pass over waiting runs, a sweep, its preview).
   */
  readonly unknownGroups?: "none" | "undecided";
};

export type ControlDeps = {
  /** Home's root: its own command ledger and the access records. */
  readonly hangarRoot: string;
  /**
   * Home's own address, as its owner configured it: the only one that what Home posts to a code
   * host links to. Never one a request or a harness's folder names.
   */
  readonly homeUrl?: string;
  /** The live directory of a registered harness. */
  readonly harnessDirOf?: (hrn: string) => string | undefined;
  /** Every registered harness's live directory, for Home's recovery. The CLI has none. */
  readonly harnessDirs?: () => readonly string[];
  /** The supervisor an executor acts through. Home lends its own; the CLI builds one. */
  readonly supervisorFor: (harnessDir: string) => HarnessSupervisor | undefined;
  /** Called after an executor is done with a supervisor (the CLI closes the one it built). */
  readonly releaseSupervisor?: (harnessDir: string, supervisor: HarnessSupervisor) => void;
  /** The control.v1 drain call a drain executor hands `supervisor.drain`. */
  readonly drainRequest: (harnessDir: string) => () => Promise<void>;
  /** The local OS user this head acts as. */
  readonly identity: LocalIdentity;
  readonly now?: () => number;
  /** Judges executors and daemons: the head's own `ProcessOps`. */
  readonly probe: LeaseProbe;
  /** When the machine last booted, epoch ms. */
  readonly hostBootedAt?: () => number;
  readonly pid?: number;
  readonly host?: string;
  readonly head?: "server" | "resident" | "cli";
  readonly onWarn?: (message: string) => void;
  /**
   * Whether `actor` (a `prn_…`) still holds `permission` on what `target` (a ref) names,
   * through exactly `credentialRef` (a `crd_…`) when the receipt names one, and only while
   * the sign-in session `sessionRef` was not ended with its device or its member: `true`,
   * `false`, or `undefined` when it could not be determined. Home passes one over a fresh
   * access snapshot. A receipt that names a credential or a session runs only on a `true`:
   * without this function, or on an answer that could not be determined, it does not run,
   * and recovery leaves it for a head that can decide. `how` says when the question is
   * another one ({@link AuthorizeHow}); left out, it is the one a start asks.
   */
  readonly authorizeActor?: (
    actor: string,
    permission: string,
    target: string,
    credentialRef?: string,
    sessionRef?: string,
    how?: AuthorizeHow,
  ) => boolean | undefined;
  /**
   * Every registered harness with its groups and shape, for the revocation sweep
   * (`harnessesToSweep`). It throws while the list of harnesses cannot be read: an empty
   * answer says that nothing is registered. Without it, a sweep reads Home's own ledger only.
   */
  readonly registeredHarnesses?: () => readonly RevocationHarness[];
  /** The checkers of the permission domains this head registers, for the revocation preview. */
  readonly domains?: ReadonlyMap<string, DomainChecker>;
  /** The permission a receipt kind outside the composed command kinds needs (a legacy route's). */
  readonly permissionOf?: (kind: string) => string | undefined;
  /**
   * Who may decide on a harness, for every decision this service makes: Home passes one that
   * answers from its own access records on every harness they govern. Without one, the
   * harness's approver projection is read.
   */
  readonly approvers?: (harnessDir: string) => ApproverRead;
  /**
   * Where a harness's delegation audit records go. By default its audit log at
   * `.crewhaus/audit`, only when that directory already exists: nothing is made.
   */
  readonly audit?: AuditSinkFor;
  /**
   * Writes the settings an owner approves for a harness someone else created. A head without
   * one decides no such request.
   */
  readonly agreements?: AgreementApprovalPort;
  /**
   * What only this head can see of a command's effect: whether a change reached a service
   * Home holds the key to, or Home's own search index. The CLI has none, and leaves such a
   * command `unknown` for Home.
   */
  readonly observeExternal?: (receipt: CommandReceipt) => Promise<Reconciliation>;
  /** What else a finished job's receipt says was done, beside the job itself. */
  readonly jobEffects?: ControlCore["jobEffects"];
  /**
   * Whether Home's assistant may carry anything out now: this release lets it, and it is on.
   * Asked before a command a member confirmed for it starts, beside the owner's rule. Without
   * it, the rule alone is asked.
   */
  readonly assistantMayAct?: () => boolean;
};

export type ControlService = {
  readonly mode: ControlMode;
  /** One way a decision is made, from every surface. */
  readonly decisions: Decisions;
  /** The standing rules a head lists and ends. */
  readonly rules: Rules;
  /** An owner's delegation rules: turned on, applied, and ended. */
  readonly delegations: Delegations;
  /** An owner's rules for what Home's assistant may carry out: Home's own, on no harness. */
  readonly assistantRules: AssistantRules;
  /** The reader this service decides who may decide with, for every head surface that asks too. */
  readonly approvers: (harnessDir: string) => ApproverRead;
  readonly commands: Commands & {
    recover(scope: RecoverScope): Promise<RecoverCounts>;
    /** Settle what recovery left `unknown` by what its reconciler observes. Never on a read. */
    reconcile(scope: RecoverScope): Promise<ReconcileCounts>;
    /**
     * Move an `accepted` receipt to its final state, for a head that wrote it with no
     * effect and carried the work out itself (a receiver's delivery, a scheduled delegation
     * pass). Settled only when the receipt's actor is a system actor and its executor stamp
     * is this head's own: a receipt this head did not write is left for recovery. The
     * answer names the receipt as settled, or why it was not.
     */
    settle(ledger: LedgerChoice, id: string, settlement: Settlement): Promise<SettleAnswer>;
    /** One page of a ledger's receipts, newest first, each at its current state. A read. */
    list(
      choice: LedgerChoice,
      options: { readonly limit: number; readonly before?: CursorPosition },
    ): ObjectPage<CommandReceipt>;
  };
  readonly jobs: JobAdapter;
  /** Revoking access settles what it left: the sweep, its preview, and the catch-up. */
  readonly revocations: Revocations;
  readonly ledgers: {
    harness(harnessDir: string): ReturnType<typeof commandsLedgerOf>;
    workspace(): ReturnType<typeof workspaceCommandsLedger>;
    of(choice: LedgerChoice): ReturnType<typeof commandsLedgerOf>;
  };
};

export type WireOptions = {
  readonly mode: ControlMode;
  readonly areas?: readonly AreaRuntime[];
};

export function wireControl(deps: ControlDeps, options: WireOptions): ControlService {
  if (options.mode === "client") {
    throw new Error(
      "control-service: a client head acts through a remote Home; build it with wireClientControl",
    );
  }
  const areas = options.areas ?? AREA_RUNTIMES;
  const problems = compositionProblems(areas);
  if (problems.length > 0) {
    throw new Error(
      `control-service: the area composition is refused:\n  ${problems.join("\n  ")}`,
    );
  }
  const executors = new Map<string, Executor>();
  const reconcilers = new Map<string, Reconciler>();
  const unsupervised = new Set<string>();
  const workspaceKinds = new Set<string>();
  for (const area of areas) {
    for (const [kind, run] of Object.entries(area.executors ?? {})) executors.set(kind, run);
    for (const [kind, check] of Object.entries(area.reconcilers ?? {}))
      reconcilers.set(kind, check);
    for (const kind of area.unsupervised ?? []) unsupervised.add(kind);
    for (const kind of area.workspace ?? []) workspaceKinds.add(kind);
  }

  const now = deps.now ?? (() => Date.now());
  const warn = deps.onWarn ?? ((message: string) => console.warn(message));
  let warnedUndetermined = false;
  /**
   * Whether a command dispatched from its receipt may still run: see {@link receiptVerdict}.
   * An answer that could not be determined for a receipt that names no credential and no
   * session runs the command, with one warning.
   */
  const verdictDeps: VerdictDeps = {
    ...(deps.authorizeActor !== undefined ? { authorizeActor: deps.authorizeActor } : {}),
    ...(deps.permissionOf !== undefined ? { permissionOf: deps.permissionOf } : {}),
    ownerOf: () => {
      const read = loadAccessSnapshot(deps.hangarRoot);
      return read.state === "present" ? read.snapshot.owner : undefined;
    },
  };
  const audit = deps.audit ?? harnessAuditLog;
  const harnessDirOf = deps.harnessDirOf ?? (() => undefined);
  const assistantRules = createAssistantRules({
    hangarRoot: deps.hangarRoot,
    identity: deps.identity,
    now,
    ...(deps.authorizeActor !== undefined ? { authorizeActor: deps.authorizeActor } : {}),
    ...(deps.assistantMayAct !== undefined ? { mayAct: deps.assistantMayAct } : {}),
    harnessDirOf,
    audit,
  });
  const actorVerdict = (receipt: CommandReceipt, needed?: string): ActorVerdict => {
    if (!assistantRules.allows(receipt)) return "refused";
    const verdict = receiptVerdict(receipt, needed, verdictDeps);
    if (verdict === "undecided" && !isCredentialed(receipt) && !warnedUndetermined) {
      warnedUndetermined = true;
      warn(
        "control-service: whether a queued command's actor may still run it could not be determined; it runs as accepted",
      );
    }
    return verdict;
  };
  const actorUntil = (receipt: CommandReceipt, needed?: string): number | undefined => {
    const read = loadAccessSnapshot(deps.hangarRoot);
    const ends = [
      assistantRules.endOf(receipt),
      read.state === "present"
        ? verdictEnds(receipt, needed, read.snapshot, now(), verdictDeps)
        : undefined,
    ].filter((at) => at !== undefined);
    return ends.length > 0 ? Math.min(...ends) : undefined;
  };
  const pid = deps.pid ?? process.pid;
  const host = deps.host ?? hostname();
  const head =
    deps.head ??
    (options.mode === "server" ? "server" : options.mode === "resident" ? "resident" : "cli");
  let self: ExecutorStamp | undefined;
  // Who may decide: Home's own records under Home, the harness's projection otherwise.
  const approvers = deps.approvers ?? readApproverProjection;
  // What an executor reads at its effect: the same source, never through a cache.
  const effectApprovers = deps.approvers ?? ((dir: string) => createApproverReader()(dir));

  const core: ControlCore = {
    mode: options.mode,
    hangarRoot: deps.hangarRoot,
    ...(deps.homeUrl !== undefined ? { homeUrl: deps.homeUrl } : {}),
    identity: deps.identity,
    now,
    probe: deps.probe,
    host,
    hostBootedAt: deps.hostBootedAt ?? (() => Date.now() - uptime() * 1000),
    executors,
    reconcilers,
    unsupervised,
    workspaceKinds,
    harnessDirOf,
    harnessDirs: deps.harnessDirs ?? (() => []),
    supervisorFor: deps.supervisorFor,
    releaseSupervisor: deps.releaseSupervisor ?? (() => undefined),
    drainRequest: deps.drainRequest,
    warn,
    checksActors: deps.authorizeActor !== undefined,
    actorVerdict,
    ruleAllows: assistantRules.allows,
    actorUntil,
    approvers: effectApprovers,
    audit,
    ...(deps.observeExternal !== undefined ? { observeExternal: deps.observeExternal } : {}),
    ...(deps.jobEffects !== undefined ? { jobEffects: deps.jobEffects } : {}),
    selfExecutor: () => {
      if (self !== undefined) return self;
      // Asked once: a start time does not change, and on some systems the probe is slow.
      const started = deps.probe.startTimeMs(pid);
      self =
        started !== undefined
          ? { pid, startedAt: new Date(started).toISOString(), host, head }
          : {
              pid,
              startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
              host,
              head,
              probed: false,
            };
      return self;
    },
  };

  const commands = createCommands(core);
  const jobs = createJobAdapter(core, commands);
  const { agreements } = deps;
  const recover = createRecover(core, commands, jobs, [
    ...areas.flatMap((area) => area.runSweeps ?? []),
    // An approval granted by a process that died before it wrote the settings is finished.
    // It closes no run, so it adds nothing to the count.
    ...(agreements !== undefined
      ? [
          async (harnessDir: string) => {
            await finishAgreementApprovals(harnessDir, agreements, now);
            return 0;
          },
        ]
      : []),
  ]);
  const reconcile = createReconcile(core, commands);
  const settle = async (
    choice: LedgerChoice,
    id: string,
    settlement: Settlement,
  ): Promise<SettleAnswer> => {
    const ledger = commands.ledgerOf(choice);
    const current = commands.get(ledger, id);
    if (current === undefined) return { ok: false, reason: "not-found" };
    if (current.state !== "accepted") return { ok: false, reason: "not-accepted" };
    if (parseActor(current.actor)?.form !== "system") {
      return { ok: false, reason: "not-a-system-actor" };
    }
    if (!sameExecutor(current.executor, core.selfExecutor())) {
      return { ok: false, reason: "another-head" };
    }
    // From `accepted`, every final state is a move the machine allows.
    const next = settledRow(
      { ...current, startedAt: new Date(now()).toISOString() },
      settlement,
      new Date(now()).toISOString(),
    );
    const moved = await commands.move(ledger, "accepted", next);
    if (moved === next) return { ok: true, receipt: next };
    return { ok: false, reason: moved === undefined ? "not-written" : "not-accepted" };
  };
  const decisions = createDecisions({
    hangarRoot: deps.hangarRoot,
    identity: deps.identity,
    now,
    approvers,
    ...(agreements !== undefined ? { agreements } : {}),
  });
  const delegations = createDelegations({
    hangarRoot: deps.hangarRoot,
    identity: deps.identity,
    now,
    decisions,
    ...(deps.approvers !== undefined ? { approvers: deps.approvers } : {}),
    audit,
    commands: { submit: commands.submit, settle },
    actions: delegatedActions(areas),
  });
  // The CLI writes receipts outside Home: once one is written to a harness's ledger, it
  // tells Home's projector, which projects that harness first on its next pass.
  const submit: Commands["submit"] =
    options.mode === "direct"
      ? async (request, effect) => {
          const answer = await commands.submit(request, effect);
          if (answer.ok && request.ledger !== "workspace") {
            nudgeFromReceipt(deps.hangarRoot, answer.receipt.target, warn);
          }
          return answer;
        }
      : commands.submit;
  const rules = createRules(decisions, now);
  const revocations = createRevocations({
    hangarRoot: deps.hangarRoot,
    now,
    warn,
    harnesses: deps.registeredHarnesses ?? (() => []),
    ...(deps.authorizeActor !== undefined ? { authorizeActor: deps.authorizeActor } : {}),
    ...(deps.permissionOf !== undefined ? { permissionOf: deps.permissionOf } : {}),
    approvers: effectApprovers,
    commands,
    executorLive: (executor) => !executorDead(executor, core.probe, core.host, core.hostBootedAt()),
    rules,
    ...(deps.domains !== undefined ? { domains: deps.domains } : {}),
  });
  return {
    mode: options.mode,
    decisions,
    rules,
    delegations,
    assistantRules,
    approvers,
    commands: {
      submit,
      get: commands.get,
      replayOf: commands.replayOf,
      recover,
      reconcile,
      settle,
      list: (choice, page) =>
        pageObjects(commands.ledgerOf(choice), {
          limit: page.limit,
          ...(page.before !== undefined ? { before: page.before } : {}),
          entry: MACHINES.command.entry,
          view: receiptOf,
        }),
    },
    jobs,
    revocations,
    ledgers: {
      harness: commandsLedgerOf,
      workspace: () => workspaceCommandsLedger(deps.hangarRoot),
      of: (choice) => commands.ledgerOf(choice),
    },
  };
}

/** The directory, inside a harness's audit directory, that holds delegation records' chain. */
export const DELEGATION_AUDIT_DIR = "delegation";

/**
 * A harness's audit log as a delegation audit sink: only where the harness already has one
 * (`.crewhaus/audit` is a directory), and nothing at all otherwise. The harness's own daemon
 * keeps its chain in that directory; delegation records keep a chain of their own beside
 * it, in `delegation/`, so no two processes ever extend one chain, and the processes that
 * write delegation records (Home, the command line) take turns under one lock. A record
 * that cannot be written never stops the write it sits beside.
 */
export const harnessAuditLog: AuditSinkFor = (harnessDir) => {
  const parent = join(harnessDir, ".crewhaus", "audit");
  try {
    if (!lstatSync(parent).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const rootDir = join(parent, DELEGATION_AUDIT_DIR);
  return {
    async append(record) {
      try {
        mkdirSync(rootDir, { recursive: true, mode: 0o700 });
        await withControlLock(join(rootDir, ".lock"), async () => {
          const log = await openAuditLog({ rootDir });
          await log.append({ kind: "delegation_action", payload: record });
        });
      } catch {
        // The audit chain is the log's own; a failure here leaves the rule's write as it is.
      }
    },
  };
};
