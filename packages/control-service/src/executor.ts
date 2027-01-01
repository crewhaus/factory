/**
 * Executors and reconcilers: the code that performs a command kind's effect, and the code
 * that looks for it afterwards. An executor acts only through the owning library (for a
 * daemon, the supervisor's verbs), and a reconciler answers `unknown` whenever it cannot
 * observe the effect: nothing becomes `succeeded` without an observation.
 */
import type {
  CommandReceipt,
  DelegableDecisionKind,
  DelegationAction,
  DelegationLogLine,
  DelegationScope,
  DelegationSubject,
  DelegationTerms,
  DeployQuorumSubject,
  ReceiptEffect,
  ReceiptExecutor,
} from "@crewhaus/control-contract";
import type {
  ConsequenceLine,
  GateId,
  GateVerdict,
  RollbackPlan,
  ScopeFieldCheck,
  SignalId,
  SignalReading,
  Watch,
} from "@crewhaus/control-contract/delegation";
import { type ApproverRead, type LeaseProbe, holderProvablyDead } from "@crewhaus/control-records";
import type { HarnessSupervisor } from "@crewhaus/harness-supervisor";
import type { AccessRecords } from "./areas/access-on-record";
import type { GithubAccessPorts } from "./areas/lease-effects";
import type { Acknowledgement, GateOutcome } from "./gates";
import type { Outcome } from "./refusal";

/**
 * How a command ended, as its executor or inline effect says. `rejected` and `cancelled`
 * apply only to a command that never ran: from `running` each is recorded `failed`.
 */
export type Settlement = {
  readonly state: "succeeded" | "failed" | "unknown" | "rejected" | "cancelled";
  readonly effects?: readonly ReceiptEffect[];
  readonly outcome?: Outcome;
};

export type ExecutorContext = {
  readonly receipt: CommandReceipt;
  readonly harnessDir: string;
  /** Home's root, where the head keeps its records (the connection log among them). */
  readonly hangarRoot?: string;
  /** Home's own configured address, for the links in what an executor posts. */
  readonly homeUrl?: string;
  /**
   * The supervisor the head lends for this harness. Absent only for a kind its area
   * declares `unsupervised`: those act on records alone.
   */
  readonly supervisor?: HarnessSupervisor;
  /** The control.v1 drain call `supervisor.drain` takes. */
  readonly drainRequest: () => Promise<void>;
  readonly now: () => number;
  /** The head's probe, for an executor that asks whether a recorded daemon is alive. */
  readonly probe?: LeaseProbe;
  /**
   * Who may decide on the harness, as the head reads it: Home's own records under Home.
   * Absent only where no head lends one (a test), and then the harness's own projection.
   */
  readonly approvers?: (harnessDir: string) => ApproverRead;
  /** The harness's audit log, where one is configured. */
  readonly audit?: AuditSinkFor;
};

/** One content-free audit record a delegation write leaves beside itself. */
export type DelegationAuditRecord = {
  readonly event: "enable" | "change" | "resume" | "revoke" | "act" | "rollback";
  readonly rule: string;
  readonly revision: number;
  readonly decision?: string;
  readonly cmd?: string;
  readonly actor: string;
  readonly outcome: string;
};

/** Where a harness's audit records go: its audit log, or nowhere when it has none. */
export type AuditSinkFor = (
  harnessDir: string,
) => { append(record: DelegationAuditRecord): Promise<void> | void } | undefined;

export type Executor = (ctx: ExecutorContext) => Promise<Settlement>;

export type ReconcileContext = {
  /**
   * The harness's live directory, when it has one. A receipt in Home's own ledger whose
   * harness is gone (a retire's, after the harness was archived) has none: a reconciler
   * that reads a directory then answers `unknown`.
   */
  readonly harnessDir: string | undefined;
  readonly probe: LeaseProbe;
  readonly now: () => number;
  /** Home's root, for a kind whose effect is recorded there (retire's lifecycle line). */
  readonly hangarRoot?: string;
  /**
   * What only the head can see of a command's effect: a hosted service Home holds the key
   * to, or Home's own index. Absent: the reconciler that needs it answers `unknown`.
   */
  readonly observeExternal?: (receipt: CommandReceipt) => Promise<Reconciliation>;
};

export type Reconciliation = "done" | "not-done" | "unknown";

export type Reconciler = (
  receipt: CommandReceipt,
  ctx: ReconcileContext,
) => Reconciliation | Promise<Reconciliation>;

/** What an activation gate is shown: the deployment as it would be activated. */
export type ActivationGateContext = {
  readonly harnessDir: string;
  /** The prepared record, with the environment the activation names. */
  readonly deployment: Readonly<Record<string, unknown>>;
  /** The stored actor ref that activates. */
  readonly actor: string;
  readonly now: number;
  /** Whether that is the harness's owner, and what they accept in place of evidence. */
  readonly actorIsOwner?: boolean;
  readonly acknowledge?: readonly Acknowledgement[];
  /** Home's root, whose connections and people the checks read; the environment's by default. */
  readonly hangarRoot?: string;
  /** This CrewHaus's version; the one this package was released with by default. */
  readonly version?: string;
  /**
   * What several gates read, read once per activation: the first gate that names a fact
   * collects it, and every other is given the same one. Absent: a gate collects its own.
   */
  readonly facts?: <T>(name: string, collect: () => Promise<T>) => Promise<T>;
};

/** A check every activation passes, in composition order. */
export type ActivationGate = {
  readonly name: string;
  check(ctx: ActivationGateContext): Promise<
    | {
        readonly ok: true;
        /** The owner accepted what is missing: `code` says what. */
        readonly acknowledged?: true;
        readonly code?: string;
      }
    | {
        readonly ok: false;
        readonly reason: string;
        readonly verb?: string;
        /** The quorum whose answer would lift the refusal, when one would. */
        readonly quorum?: DeployQuorumSubject;
        /** How it stands, when that is not a plain failure, and why as a closed word. */
        readonly result?: Exclude<GateOutcome, "passed" | "acknowledged">;
        readonly code?: string;
        /** What the owner would have to accept. */
        readonly ack?: readonly Acknowledgement[];
        /** Each problem with its own command, when there may be several. */
        readonly findings?: GateLine["findings"];
      }
  >;
};

/** One gate's answer about one activation, as every head lists it. */
export type GateLine = {
  readonly gate: string;
  readonly result: GateOutcome;
  readonly code?: string;
  readonly say?: string;
  readonly verb?: string;
  readonly ack?: readonly Acknowledgement[];
  /** Each problem it found, with what puts that one right. */
  readonly findings?: readonly { readonly say: string; readonly verb?: string }[];
};

/** What a retire shows each revoker: the harness, who retires it, and when. */
export type RetireRevokerContext = {
  readonly harnessDir: string;
  /** The `hrn_` id Home lists this folder under; absent when Home does not list it. */
  readonly harnessId?: string;
  /** Home's root, where Home keeps its own records of the harness's bindings. */
  readonly hangarRoot?: string;
  /** The stored actor ref that retires it. */
  readonly actor: string;
  readonly now: number;
  /** The retire's receipt, which a revoker's own records name. */
  readonly cmd?: string;
  /** GitHub and Home's secret store, for the tokens Home issued to the harness. */
  readonly github?: GithubAccessPorts;
  /** Home's list and every Home root that serves it: what says whose access a record is. */
  readonly list?: Omit<AccessRecords, "hangarRoot">;
  /**
   * The names the harness's own files gave for access through a GitHub App before any
   * revoker ran; `undefined` when they could not be read, so it may be any name.
   */
  readonly folderNames?: readonly string[] | undefined;
  /**
   * Say a line to the person who retires it, and only to them: another harness's id, a
   * folder or a command goes here, and never into an effect, which the receipt keeps for
   * everyone who may read the harness.
   */
  readonly tell?: (line: string) => void;
};

/** One thing a revoker will end, as a retire's plan lists it. */
export type RetireItem = {
  readonly kind: string;
  /**
   * `manual`: a person does this by hand, where it was issued. `skipped`: it stands, and the
   * retire does not end it.
   */
  readonly status: "planned" | "manual" | "skipped";
  readonly note?: string;
};

/**
 * What an area ends when a harness is retired: its grants, leases or connections. `plan`
 * reads and changes nothing; `revoke` ends them and answers one receipt effect each. What
 * `revoke` tells the person, `plan` lists too.
 */
export type RetireRevoker = {
  readonly name: string;
  /**
   * `true` when this revoker ends channel or service credentials. While none that ran
   * does, a retire still tells the person to revoke those where they were issued.
   */
  readonly connections?: boolean;
  plan(ctx: RetireRevokerContext): Promise<readonly RetireItem[]>;
  revoke(ctx: RetireRevokerContext): Promise<readonly ReceiptEffect[]>;
};

/** What a run sweep is given: the head's probe and clock, and when the machine booted. */
export type RunSweepContext = {
  readonly probe: LeaseProbe;
  readonly host: string;
  readonly hostBootedAt: number;
  readonly now: number;
};

/**
 * A recovery step over one harness's run ledger: it closes the runs a process that died
 * left open where nothing else will, and answers how many it closed. It writes; a read
 * never runs one.
 */
export type RunSweep = (harnessDir: string, ctx: RunSweepContext) => Promise<number>;

/** What a delegated action's code is shown: the harness, and the time. */
export type DelegatedActionContext = {
  readonly harnessDir: string;
  readonly now: number;
  /** Home's root, when the head lends it: its connection log decides whose bindings stand. */
  readonly hangarRoot?: string;
};

/** What a gate is asked to check: the exact revision a verdict binds to. */
export type GateContext = DelegatedActionContext & {
  readonly bindTo: string;
  /**
   * The terms of the rule the pass would charge for this decision. A gate that narrows to
   * a rule's own terms checks these, never the other live rules'.
   */
  readonly terms?: DelegationTerms;
};

/**
 * One held-out gate, evaluated by the control plane over evidence the agent cannot write.
 * Fail-closed: only `pass` passes; a gate with no data answers `unknown` or `not-run`.
 */
export type Gate = {
  evaluate(subject: DelegationSubject, ctx: GateContext): Promise<GateVerdict>;
};

/**
 * What one action is narrowed to inside the active ceiling: the scope fields a rule may
 * set, each with its check. Absent (`scopeOf` answers `undefined`): the ceiling does not
 * allow the action at all.
 */
export type DelegatedActionScope = {
  readonly fields: Readonly<Record<string, ScopeFieldCheck>>;
  /** The ceiling's own members for this action, as the action reads them. */
  readonly ceiling: Readonly<Record<string, unknown>>;
};

/**
 * A rollback under way, as the application log holds it: the pull request that undoes the
 * action, the commit it was opened at, and when it is given up on (epoch ms).
 */
export type PendingRollback = {
  readonly pr: number;
  readonly headSha: string;
  readonly until: number;
};

/**
 * What a rollback under way reads as: done, ready for its last step, failed (a person takes it
 * from here), or not settled yet, which is also the answer when it can't be read.
 */
export type RollbackState = "done" | "ready" | "failed" | "wait";

/**
 * An action a delegation rule may cover: the decision kind it resolves, the gates it
 * requires (never droppable, never read from a rule's terms), how it narrows to a scope,
 * how it undoes itself and what it watches afterwards, and the two command kinds that act
 * (`executeKind`) and undo (`rollbackKind`), whose executors the same composition
 * registers. An area registers one; nothing is delegable until one is.
 */
export type DelegatedAction = {
  readonly action: DelegationAction;
  readonly decisionKind: DelegableDecisionKind;
  readonly gates: Partial<Record<GateId, Gate>>;
  readonly requiredGates: readonly GateId[];
  /** The action's scope inside the active ceiling, or `undefined` when it allows none. */
  scopeOf(ceiling: Readonly<Record<string, unknown>>): DelegatedActionScope | undefined;
  /**
   * Whether a rule's own terms, inside the scope, hold this subject. The pass charges the
   * first active rule (by id) that holds it.
   */
  inScope(
    terms: DelegationTerms,
    scope: DelegatedActionScope,
    subject: DelegationSubject,
    ctx?: DelegatedActionContext,
  ): boolean;
  /**
   * The action's one-at-a-time condition, read from the application log. Asked by the
   * pass before a decision is taken, and again at the effect under the application log's
   * lock, over a log in which every claimed use whose outcome is not settled reads as
   * `acted`. At the effect the log holds this decision's own `planned` line but not its
   * `decided` line.
   */
  oneAtATime(log: readonly DelegationLogLine[], subject: DelegationSubject): boolean;
  /** How the action would be undone; `undefined` when it cannot be planned. */
  planRollback(
    subject: DelegationSubject,
    ctx: DelegatedActionContext,
  ): Promise<RollbackPlan | undefined>;
  /** The subject's revision now, read where the action reads it; `undefined` when unknown. */
  currentRevision(
    subject: DelegationSubject,
    ctx: DelegatedActionContext,
  ): Promise<string | undefined>;
  /** What a watch's signals say on one read. A signal with no data is `unknown`. */
  signals(watch: Watch, ctx: DelegatedActionContext): Promise<SignalReading>;
  /**
   * What a rollback under way reads as now. An action without this one finishes its rollback in
   * the command that starts it.
   */
  rollbackState?(
    watch: Watch,
    pending: PendingRollback,
    ctx: DelegatedActionContext,
  ): Promise<RollbackState>;
  /** The signals a watch reads. */
  readonly signalIds: readonly SignalId[];
  /**
   * How long a watch stays open after the action: the rule's own watch, never above what
   * the active ceiling allows, read from `ctx.harnessDir`'s active deployment.
   */
  watchMs(terms: DelegationTerms, scope: DelegationScope, ctx: DelegatedActionContext): number;
  /** The host facts the consequences page states, from closed templates. */
  previewTerms(
    scope: DelegatedActionScope,
    ctx: DelegatedActionContext,
  ): Promise<readonly ConsequenceLine[]>;
  readonly executeKind: string;
  readonly rollbackKind: string;
};

/** An area's running code for the command kinds it owns. Later slots join this type. */
export type AreaRuntime = {
  /** The area's name, as its module in control-contract declares it. */
  readonly area: string;
  readonly executors?: Readonly<Record<string, Executor>>;
  readonly reconcilers?: Readonly<Record<string, Reconciler>>;
  /**
   * Kinds whose executor reads and writes records only, never a daemon: they are
   * dispatched without asking the head for a supervisor.
   */
  readonly unsupervised?: readonly string[];
  /**
   * Kinds whose receipts are in Home's workspace ledger and whose target is no harness (a
   * person, the vault): recovery gives their executor and reconciler Home's root as
   * `harnessDir`. Each must also be `unsupervised`.
   */
  readonly workspace?: readonly string[];
  /** Checks every activation passes; the core's protected-environment gate runs first. */
  readonly activationGates?: readonly ActivationGate[];
  /** What the area ends when a harness is retired, run in composition order. */
  readonly retireRevokers?: readonly RetireRevoker[];
  /** Run once per harness each recovery visits, in composition order. */
  readonly runSweeps?: readonly RunSweep[];
  /** The actions a delegation rule may cover, each served by this composition. */
  readonly delegatedActions?: readonly DelegatedAction[];
};

/** An executor stamp, with `probed: false` when the probe could not say when it started. */
export type ExecutorStamp = ReceiptExecutor & { readonly probed?: false };

/** Whether an executor stamp names the same head as `b`, field by field. */
export function sameExecutor(a: unknown, b: ExecutorStamp): boolean {
  if (typeof a !== "object" || a === null) return false;
  const stamp = a as Partial<ExecutorStamp>;
  return (
    stamp.pid === b.pid &&
    stamp.startedAt === b.startedAt &&
    stamp.host === b.host &&
    stamp.head === b.head
  );
}

/**
 * Whether the process that owned a receipt is gone, by the mutating lease's own rule, or
 * because it started before the machine last booted, whatever its pid answers now.
 * A stamp the probe never confirmed is judged by its pid alone. A receipt with no stamp
 * has no owner.
 */
export function executorDead(
  executor: unknown,
  probe: LeaseProbe,
  host: string,
  hostBootedAt: number,
): boolean {
  if (typeof executor !== "object" || executor === null) return true;
  const stamp = executor as Partial<ExecutorStamp>;
  if (typeof stamp.pid !== "number" || typeof stamp.host !== "string") return true;
  const started = typeof stamp.startedAt === "string" ? Date.parse(stamp.startedAt) : Number.NaN;
  if (stamp.host === host && Number.isFinite(started) && started < hostBootedAt) return true;
  return holderProvablyDead(
    {
      pid: stamp.pid,
      ...(stamp.probed !== false && Number.isFinite(started) ? { startedAtMs: started } : {}),
      host: stamp.host,
    },
    probe,
    host,
  );
}

/**
 * A probe that answers this process's own start time from its own clock and asks `probe`
 * about every other pid. A head stamps its receipts with its own start, and asking an OS
 * probe for it can mean starting a helper program (`powershell` on Windows); the clock's
 * answer is within the 2-second tolerance of what any probe later reads for this pid.
 *
 * First consumers: Home and the CLI's direct mode, for `wireControl`'s `probe`.
 */
export function withOwnStartTime(probe: LeaseProbe, pid: number = process.pid): LeaseProbe {
  const started = Date.now() - process.uptime() * 1000;
  return {
    isAlive: (other) => probe.isAlive(other),
    startTimeMs: (other) => (other === pid ? started : probe.startTimeMs(other)),
  };
}
