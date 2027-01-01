/** What every part of the service shares once `wireControl` has resolved its inputs. */
import type { LocalIdentity } from "@crewhaus/access-control";
import type { CommandReceipt, ReceiptEffect } from "@crewhaus/control-contract";
import type { ApproverRead, LeaseProbe } from "@crewhaus/control-records";
import type { HarnessSupervisor } from "@crewhaus/harness-supervisor";
import type { AuditSinkFor, Executor, ExecutorStamp, Reconciler, Reconciliation } from "./executor";
import type { ActorVerdict } from "./verdict";

/**
 * Where the control plane runs: Home in a window (`server`), Home as the installed
 * service (`resident`), the CLI acting on one harness (`direct`), or the CLI acting
 * through a remote Home's API (`client`). A `client` head is built by
 * `wireClientControl`: it holds no executor, reconciler, recovery, job or ledger, and
 * acts on no harness on its own computer, so the Home it names is the one that decides.
 */
export type ControlMode = "server" | "resident" | "direct" | "client";

export type ControlCore = {
  readonly mode: ControlMode;
  readonly hangarRoot: string;
  /** Home's own configured address, when its owner set one. */
  readonly homeUrl?: string;
  readonly identity: LocalIdentity;
  readonly now: () => number;
  readonly probe: LeaseProbe;
  readonly host: string;
  readonly hostBootedAt: () => number;
  readonly executors: ReadonlyMap<string, Executor>;
  readonly reconcilers: ReadonlyMap<string, Reconciler>;
  /** Kinds dispatched without a supervisor: their executors act on records alone. */
  readonly unsupervised: ReadonlySet<string>;
  /** Kinds that act on Home's own records: recovery hands their executor Home's root. */
  readonly workspaceKinds: ReadonlySet<string>;
  readonly harnessDirOf: (hrn: string) => string | undefined;
  readonly harnessDirs: () => readonly string[];
  readonly supervisorFor: (harnessDir: string) => HarnessSupervisor | undefined;
  readonly releaseSupervisor: (harnessDir: string, supervisor: HarnessSupervisor) => void;
  readonly drainRequest: (harnessDir: string) => () => Promise<void>;
  readonly warn: (message: string) => void;
  /** Whether this head checks a receipt's actor again before it runs (Home does). */
  readonly checksActors: boolean;
  /**
   * Whether a receipt's command may still run, checked before it runs: `allowed`,
   * `refused`, or `undecided`. A receipt that names a credential or a session runs only on
   * `allowed`. `needed` asks about that permission in place of the kind's. A receipt under
   * an owner's rule for Home's assistant is `refused` while {@link ruleAllows} says no.
   */
  actorVerdict(receipt: CommandReceipt, needed?: string): ActorVerdict;
  /**
   * Whether the rule for Home's assistant that a receipt names still lets its command run:
   * `true` for a receipt that names none.
   */
  ruleAllows(receipt: CommandReceipt): boolean;
  /**
   * When (epoch milliseconds) `actorVerdict` stops allowing a receipt's command by a date
   * its access already carries (see `verdictEnds`), or the rule for Home's assistant it names;
   * `undefined` when no date ends it.
   */
  actorUntil(receipt: CommandReceipt, needed?: string): number | undefined;
  /** This process, as a receipt's executor. Stamped once. */
  selfExecutor(): ExecutorStamp;
  /**
   * Who may decide on a harness: Home's own records under Home, the harness's projection
   * in direct mode. Read uncached on every call.
   */
  readonly approvers: (harnessDir: string) => ApproverRead;
  /** The harness's audit log, where one is configured; nothing is made when none is. */
  readonly audit?: AuditSinkFor;
  /** What only this head can see of a command's effect, for the reconcilers that need it. */
  readonly observeExternal?: (receipt: CommandReceipt) => Promise<Reconciliation>;
  /** What else a finished job's receipt says was done, beside the job itself. */
  readonly jobEffects?: (
    receipt: CommandReceipt,
    harnessDir: string,
  ) => Promise<readonly ReceiptEffect[]>;
};
