/**
 * What a versioned-API handler is handed: the operation it serves, its parsed params,
 * query and body, the caller's authority (`RequestAccess`), and Home's own parts. A
 * handler answers a body and a status; the router masks every answer at its one exit.
 */
import type { DeviceRequests } from "@crewhaus/access-control";
import type {
  CommandReceipt,
  CreationCatalogAnswer,
  OperationRow,
  ReceiptAuthority,
  ReceiptVia,
} from "@crewhaus/control-contract";
import type { LeaseProbe } from "@crewhaus/control-records";
import type {
  ApiRunCapacity,
  ControlService,
  LedgerChoice,
  Projection,
} from "@crewhaus/control-service";
import type { ControlClient, ControlTarget } from "@crewhaus/gateway-protocol/control-client";
import type { HangarHarnessEntry, HangarRegistry } from "@crewhaus/harness-registry";
import type { ApiRunInput, JobRecord, StartResult } from "@crewhaus/harness-supervisor";
import type { ThredzSource } from "@crewhaus/knowledge-index";
import type { AccessView, Caller, HomeAccess, RequestAccess } from "../access";
import type { Assistant } from "../assistant/service";
import type { TextScrubber } from "../mask";
import type { HomeNotificationsService } from "../notification-ports";
import type { DemoAvailability } from "../onboarding";
import type { ThredzTasksRead } from "../thredz";
import type { ThredzPort } from "../thredz-index";
import type { StreamSourceDecl } from "./event-map";
import type { GithubDeps } from "./github";
import type { StreamPlan, StreamTimings } from "./stream";

/** The daemon's state as Home's supervisor sees it. */
export type DaemonState = "running" | "starting" | "draining" | "stopped" | "crashed" | "unknown";

/** A daemon's control answer: its `/status` body, or why it could not be asked. */
export type DaemonStatus =
  | { readonly ok: true; readonly body: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string };

export type V1Deps = {
  readonly hangarRoot: string;
  /** Home's notifications. Absent: the `notifications.*` operations answer that Home has none. */
  readonly notifications?: HomeNotificationsService;
  /** Home's installed service: absent, installed, or this Home running as it. */
  readonly residentState?: () => "absent" | "installed" | "running";
  /** The OS user Home runs as, for a command line it shows (never a host name). */
  readonly hostUser?: string;
  /** Where installed plugins live (`~/.crewhaus/plugins`). */
  readonly pluginsDir: string;
  readonly registry: HangarRegistry;
  readonly control: ControlService;
  readonly home: HomeAccess;
  readonly devices: DeviceRequests;
  readonly now: () => number;
  readonly onWarn: (message: string) => void;
  readonly version: string;
  /** The owner's public address for Home, when set. */
  readonly baseUrl?: string;
  /** Home's GitHub App pieces; absent, the GitHub operations answer 501. */
  readonly github?: GithubDeps;
  readonly harnessScrub: (dir: string) => TextScrubber;
  readonly fleetScrub: () => TextScrubber;
  /**
   * What Home's supervisor says the daemon is doing, for an operation that acts on it:
   * a daemon Home has not attached yet is attached first.
   */
  readonly daemonState: (entry: HangarHarnessEntry) => Promise<DaemonState>;
  /** The daemon's own control status, when one is reachable, for an operation that acts. */
  readonly daemonStatus: (entry: HangarHarnessEntry) => Promise<DaemonStatus>;
  /**
   * What the daemon is doing, for a read: observed, never attached, cleared or written.
   * A live daemon Home does not hold yet is `running`.
   */
  readonly observedDaemonState: (entry: HangarHarnessEntry) => Promise<DaemonState>;
  /**
   * The daemon's own control status, for a read: a live daemon Home does not hold yet is
   * asked at the port its runfile records. Nothing is attached, cleared or written.
   */
  readonly observedDaemonStatus: (entry: HangarHarnessEntry) => Promise<DaemonStatus>;
  /**
   * Start one job for a run the control API queued, through Home's supervisor: its plan
   * passes `apiRun`, and `mayStart` is asked at its turn. Absent: Home starts no jobs, and a
   * job run is refused.
   */
  readonly startRunJob?: (
    entry: HangarHarnessEntry,
    apiRun: ApiRunInput,
    mayStart: () => boolean,
  ) => Promise<StartResult>;
  /**
   * Queue the job that writes a harness's archive (`crewhaus state backup --out <path>`),
   * carrying out the command named. Absent: Home starts no jobs, and an export is refused.
   */
  readonly submitExportJob?: (
    entry: HangarHarnessEntry,
    argv: readonly string[],
    command: { readonly commandId: string; readonly by: string },
  ) => JobRecord;
  /**
   * Queue a closed command an inbox item's choice starts (a graph run's resume, an approved
   * version's move, an Advisor finding's job), carrying out the command named and checked
   * again for `needs`, and for the class `decider` names, when it starts. Absent: Home
   * starts no jobs, and the choice is refused.
   */
  readonly submitItemJob?: (
    entry: HangarHarnessEntry,
    job: {
      readonly kind: string;
      readonly argv: readonly string[];
      readonly needs: readonly string[];
      /** The class the command's submit required of the person who asked. */
      readonly decider?: "maintainer" | "owner";
    },
    command: { readonly commandId: string; readonly by: string },
  ) => JobRecord;
  /**
   * Resolves once a job has ended and its receipt says so, with the job as it ended;
   * `undefined` when Home does not hold it any more. Absent: Home starts no jobs.
   */
  readonly jobEnded?: (jobId: string) => Promise<JobRecord | undefined>;
  /** Stop a job: a queued one never starts, a running one is ended. */
  readonly cancelJob?: (jobId: string) => void;
  /** Whether a job of Home's runs on this harness, or waits its turn. */
  readonly harnessAtWork?: (harnessDir: string) => boolean;
  /** Whether a harness's code can run in a sandbox here, with the environment it starts in. */
  readonly sandboxFor?: (harnessDir: string) => boolean;
  /**
   * Queue one of a creation session's jobs: its command line comes from its kind and session
   * alone. Absent: Home starts no jobs, and the session says which command to run instead.
   */
  readonly submitCreationJob?: (
    job: {
      readonly kind: "creation-discover" | "creation-fetch" | "creation-reflect";
      readonly crs: string;
      readonly needs: readonly string[];
    },
    command: { readonly commandId: string; readonly by: string },
  ) => JobRecord;
  /**
   * Stop a creation session's jobs: a queued one never starts, a running one is ended. It
   * resolves once each has ended and its receipt says so, or after a bounded wait. Absent:
   * Home starts no jobs.
   */
  readonly cancelWorkspaceJobs?: (crs: string) => Promise<void>;
  /**
   * Places on Home's computer a new harness involves. Each is read only for a caller who
   * manages Home's harnesses. Absent: none is offered.
   */
  readonly creationPlaces?: {
    readonly scanRootCount: () => number;
    readonly demo: () => DemoAvailability;
    /** The folder new harnesses go in when nobody names one. */
    readonly harnessParent?: string;
    /** The signed templates Home may offer, and why a registry it is told of offers none. */
    readonly templates?: () => Promise<{
      readonly templates: CreationCatalogAnswer["registry"];
      readonly reason: string | null;
    }>;
  };
  /**
   * End now, instead of within a minute, each queued run that may no longer start: for what
   * takes that away at once. It never fails. Absent: Home's own pass ends them.
   */
  readonly endRefusedRuns?: () => Promise<void>;
  /** Stop the job a run Home started is running in; `false` when Home holds none for it. */
  readonly stopRunJob?: (entry: HangarHarnessEntry, runId: string) => Promise<boolean>;
  /** Whether Home has room for one more API job run on a harness. Absent: no cap is asked. */
  readonly apiRunCapacity?: (entry: HangarHarnessEntry) => ApiRunCapacity;
  /** The control client Home reaches daemons with, and where a harness's daemon listens. */
  readonly controlClient?: ControlClient;
  readonly controlTarget?: (entry: HangarHarnessEntry) => Promise<ControlTarget>;
  /** Asked whether a process a runfile names is alive. Absent: a runfile counts as live. */
  readonly processProbe?: LeaseProbe;
  /**
   * Where a harness's daemon listens, for a read: the port Home holds, or, for a live
   * daemon it does not hold yet, the port its runfile records. Never attaches anything.
   */
  readonly observedControlTarget?: (entry: HangarHarnessEntry) => Promise<ControlTarget>;
  /** Stop a harness's daemon the way `crewhaus daemon stop` does, for retire. */
  readonly stopDaemon: (entry: HangarHarnessEntry) => Promise<{
    readonly ok: boolean;
    readonly detail: string;
  }>;
  /**
   * An event stream's abort signal and its end: the client going away, its session
   * ending, or its re-check refusing it. A stream calls `dispose` once it finishes, for
   * every reason, and calls `check` before every batch it reads: it answers the event the
   * stream closes with when the request is no longer allowed. Absent: a stream closes
   * only when its client goes.
   */
  readonly streamSignal?: (req: Request) => {
    readonly signal: AbortSignal | undefined;
    readonly dispose: () => void;
    readonly check?: () => "auth.revoked" | "auth.expired" | undefined;
  };
  /**
   * The caller's authority as the access records stand now. A stream's reads run after
   * its handler returned, so each batch decides on this, never on the request's own.
   */
  readonly accessNow?: (caller: Caller) => RequestAccess;
  /**
   * The access records and the registry as they stand now, for a read Home makes in
   * process for a member. Absent: no such read is served.
   */
  readonly viewNow?: () => AccessView;
  /**
   * The key a run's, an execution's and a harness's stream seal their cursors with, made
   * once where Home starts; `undefined` when it cannot be read. Absent, or `undefined`: those
   * streams refuse to open (503), never sending a plain cursor.
   */
  readonly streamCursorKey?: () => Promise<Uint8Array | undefined>;
  /** A stream's pacing, shortened by tests. */
  readonly streamTimings?: StreamTimings;
  /**
   * One read of a harness's Thredz tasks, for the Work view and an adoption. Absent: no
   * Thredz workspace is read, and both answer that Home cannot reach one.
   */
  readonly thredzTasks?: (entry: HangarHarnessEntry) => Promise<ThredzTasksRead>;
  /**
   * A harness's Thredz workspace: its keys, the names Home holds, and whether they are in
   * search. Absent: the `knowledge.*` operations reach no Thredz.
   */
  readonly thredz?: ThredzPort;
  /** What Home last read of a harness's Thredz names. Asks nothing of the network. */
  readonly knowledgeThredz?: (harness: {
    readonly id: string;
    readonly dir: string;
  }) => ThredzSource | undefined;
  /** Whether Home is in read-only mode now: then nothing that writes a receipt is done. */
  readonly readOnlyNow: () => boolean;
  /**
   * Whether the way a request came in still holds, for work that goes on after its answer
   * could be read: `false` once its session was signed out, ran out or ended with its device,
   * or the caller may no longer make it. A client that goes away changes nothing. Whoever asks
   * calls `dispose` when the work is over.
   */
  readonly requestStands: (req: Request) => {
    readonly stands: () => boolean;
    readonly dispose: () => void;
  };
  /** Home's assistant. Absent: the `assistant.*` operations answer that Home has none. */
  readonly assistant?: Assistant;
};

/** One read `invoke` is asked for. */
export type InvokeRead = {
  readonly operation: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  /** Said by every caller: what is about people is never in the answer. */
  readonly withholdPeople: true;
  /** The one harness the read may be about: a row that names another is refused. */
  readonly onlyHarness?: string;
  /** The origin Home is reached at, for the links an answer carries. */
  readonly origin?: string;
};

/** What `invoke` answers: the masked body, or why there is none. */
export type InvokeAnswer =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly reason: string;
      readonly message: string;
    };

/** One operation a member confirmed, for {@link V1Context.carryOut} to run as them. */
export type CarryOut = {
  readonly operation: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
  /** The owner's rule it runs under, which its receipt names beside the member. */
  readonly authority: ReceiptAuthority;
  /** The one harness it may act on. */
  readonly onlyHarness: string;
  /** Its own idempotency value: the plan's receipt, and its place in the plan. */
  readonly idempotency: string;
};

/** How it went: its receipt when one was written, and why it was refused when it was. */
export type CarriedOut = {
  readonly status: number;
  readonly receipt?: Pick<CommandReceipt, "id" | "state" | "effects">;
  readonly refused?: { readonly code: string; readonly reason: string };
};

export type V1Context = {
  readonly req: Request;
  readonly url: URL;
  readonly op: OperationRow;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  /** The request body, checked against the operation's request schema. */
  readonly body: Readonly<Record<string, unknown>>;
  /** The file the request carried, for an operation whose body is one (`rawBody`). */
  readonly raw?: Uint8Array;
  readonly access: RequestAccess;
  readonly deps: V1Deps;
  /** The `Idempotency-Key` the caller sent, checked. */
  readonly idempotency?: string;
  /** Which door this came through, for the receipts it writes. */
  readonly via: ReceiptVia;
  /**
   * The owner's rule this operation runs under, for every receipt it writes. Set only where
   * the router carries out what a member confirmed ({@link V1Context.carryOut}).
   */
  readonly authority?: ReceiptAuthority;
  /**
   * Told each receipt this operation wrote, or was answered from, and the ledger it is in,
   * whatever the operation answers then. Set only where the router carries out what a member
   * confirmed.
   */
  readonly receipted?: (receipt: CommandReceipt, ledger: LedgerChoice) => void;
  /** Run one operation of a confirmed plan as this request's caller. `assistant.act` alone has it. */
  readonly carryOut?: (input: CarryOut) => Promise<CarriedOut>;
  /** The caller as a receipt's actor: a `prn_`, or absent for Home's own OS user. */
  readonly actor?: string;
  /** The credential (`crd_…`) the caller authenticated with, when it used one. */
  readonly credentialRef?: string;
  /** The sign-in session (`crd_…`) the caller came through, when it came through one. */
  readonly sessionRef?: string;
  /** Every area's ref resolvers, by kind. */
  readonly refResolvers: ReadonlyMap<string, RefResolver>;
  /** Every area's capability providers. */
  readonly capabilityProviders: readonly CapabilityProvider[];
  /** Every area's projections, with the area that registered each. */
  readonly projections: ReadonlyArray<{
    readonly area: string;
    readonly projection: Projection<unknown>;
  }>;
  /** Every area's sources of a harness's event stream. */
  readonly streamSources: readonly StreamSourceDecl[];
  /** One read as this request's caller, in process: see `V1Router.invoke`. */
  readonly invoke: (read: Omit<InvokeRead, "origin">) => Promise<InvokeAnswer>;
  /**
   * The harness an operation with these params would act on, as the choke point works it
   * out: `null` when it names none, `undefined` when the params do not fit its path.
   */
  readonly actsOn: (
    op: OperationRow,
    params: Readonly<Record<string, string>>,
  ) => string | null | undefined;
};

/** A handler's answer with a body. `scrubDir` names the harness whose secrets the masker scrubs. */
export type V1BodyAnswer = {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly scrubDir?: string;
};

/** A handler's answer: a body, or an event stream. */
export type V1Answer =
  | V1BodyAnswer
  | {
      readonly status: 200;
      /** An event stream: the router sends it through the one stream writer. */
      readonly stream: StreamPlan;
      readonly scrubDir?: string;
    };

export type V1Handler = (ctx: V1Context) => Promise<V1Answer>;

/** A ref kind's resolver: what `refs.resolve` answers for `<scope>/<kind>/<id>`. */
export type RefResolver = (
  ctx: V1Context,
  ref: { readonly scope: string; readonly kind: string; readonly id: string },
) => Promise<V1Answer>;

/** One capability key a provider can answer for a harness, beside the core's eight. */
export type CapabilityProvider = {
  readonly key: string;
  answer(
    entry: HangarHarnessEntry,
    ctx: V1Context,
  ): Promise<
    | { readonly supported: true }
    | { readonly supported: false; readonly reason: string; readonly verb: string | null }
    | { readonly supported: "unknown"; readonly reason: string }
  >;
};
