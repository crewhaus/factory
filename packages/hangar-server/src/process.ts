/**
 * The M2 process layer — one `HarnessSupervisor` per registered harness,
 * plus the shared port ledger, the job queue, and the control-port capture
 * that turns the read-only console into a driver.
 *
 * Everything supervision-shaped lives in `@crewhaus/harness-supervisor`;
 * this module is the manager's composition root for it and nothing more. In
 * particular:
 *
 *   - **`plan` is rebuilt on EVERY start.** `buildSpawnPlan` re-resolves the
 *     bundle, the `crewhaus` bin, and the env chain each time, so a
 *     recompile or a spec edit between two starts is picked up without
 *     recreating the supervisor.
 *   - **The preflight gate evaluates `plan.env`.** It goes through
 *     `mergedSpawnEnv`, which delegates to `buildSpawnEnv` — the same
 *     function the plan uses. Checking a different env than the spawn gets
 *     is how "passed preflight, died on a missing key" happens.
 *   - **`CREWHAUS_CONTROL_PORT=0`.** The kernel picks the port, the daemon
 *     announces it on stdout, and the pump hands us that line. Reserving a
 *     number in advance would race every other manager on the box; parsing
 *     the announcement cannot. The port is written back into the runfile so
 *     a manager restart adopts it instead of losing wake/drain.
 *   - **No `CREWHAUS_CONTROL_TOKEN` is stamped.** Omitting it makes the
 *     daemon mint `<harness>/.crewhaus/run/control-token` (0600) FRESH at
 *     every boot, which is what keeps a dead daemon's token from
 *     authenticating against its replacement. The client re-reads the file
 *     per call.
 *   - **Boot order is load-bearing**: open the port ledger → `adopt()` every
 *     registered harness → `jobQueue.restore()`. Restore last, so a job that
 *     was running when the manager died is closed as `interrupted` against a
 *     process picture that is already accurate.
 *   - **Boot adoption is not sufficient.** It only sees daemons that existed
 *     at that instant. A daemon started afterwards from a terminal, by a
 *     launchd unit, or for a harness registered later would never be
 *     adopted, and an unadopted supervisor holds no pid — so the console
 *     would report `stopped` over a live runfile and stop/drain would answer
 *     "stopped" having signalled nothing. The server therefore calls
 *     `supervisor.adoptIfRunfile()` on the request path (see `processFor` in
 *     `server.ts`); it is a no-op unless a runfile exists and this
 *     supervisor holds no pid.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { readModelConnection } from "@crewhaus/access-control";
import {
  type LeaseHolder,
  type LeaseJob,
  type LeaseOptions,
  withMutatingLease,
} from "@crewhaus/control-records";
import {
  API_RUN_BUSY_MESSAGES,
  API_RUN_NOT_ALLOWED_MESSAGE,
  type ApiRunCapacity,
  admitExplicitStart,
  recordDesired,
  runRowOf,
} from "@crewhaus/control-service";
import { sessionHolder } from "@crewhaus/creation-engine/session";
import {
  type HangarHarnessEntry,
  type HangarRegistry,
  runsOwnCode,
} from "@crewhaus/harness-registry";
import {
  type ApiRunInput,
  type BinResolverDeps,
  type Clock,
  DEFAULT_JOB_CONCURRENCY,
  DEFAULT_JOB_STOP_GRACE_MS,
  type DaemonRunfile,
  type HarnessJob,
  type HarnessSubmitInput,
  type HarnessSupervisor,
  type JobQueue,
  type JobRecord,
  type JobRunContext,
  type JobRunner,
  type JobStore,
  type PortLedger,
  type ProcessOps,
  type SpawnPlan,
  SpawnPlanError,
  type StartResult,
  type SupervisorEvent,
  type SupervisorOptions,
  type SupervisorSnapshot,
  type WorkspaceJob,
  type WorkspaceSubmitInput,
  buildSpawnEnv,
  buildSpawnPlan,
  controlTokenPath,
  createFileJobStore,
  createHarnessSupervisor,
  createJobQueue,
  createPortLedger,
  createPrepareRunner,
  createProcessOps,
  ensureRunDir,
  homeCrewhausArgv,
  isReadOnlyJob,
  isWorkspaceJob,
  operatorRefusal,
  processOpsChild,
  readManagerSettings,
  readRunfile,
  resolveCrewhausBin,
  runClassFor,
  runLogPath,
  runManagerHook,
  runPreflightGate,
  stampEnv,
  systemClock,
  writeRunfile,
} from "@crewhaus/harness-supervisor";
import {
  BUILD_JOB_KIND,
  HOME_JOB_COMMAND_ENV,
  HOME_JOB_DECIDER_ENV,
  HOME_JOB_OWNER_ENV,
  INSTALL_JOB_KIND,
  JobArgumentError,
  LEASE_REF_ENV,
  PEOPLE_KEY_ENV,
  REHEARSE_JOB_KIND,
  homeJobEnv,
  homeSpawnEnv,
  isWorkspaceJobKind,
  workspaceJobArgv,
  workspaceJobEnv,
} from "@crewhaus/harness-supervisor/job-kinds";
import { type PreflightItem, workspaceItems } from "@crewhaus/preflight";
import { liveTarget } from "./compile-job";
import { knownControlPort, parseControlPort } from "./control-client";
import { mergedSpawnEnv } from "./env-file";
import { HttpError } from "./http";
import { currentCommand } from "./receipts";
import { DEV_JOB_KIND, MCP_JOB_KIND } from "./runtime-ops";

/**
 * The job vocabulary — which jobs the M2 action faces submit, and the closed
 * `crewhaus` argv each one runs — lives in
 * `@crewhaus/harness-supervisor/job-kinds`, beside the queue that runs it.
 * Re-exported here, as the same bindings (so `instanceof JobArgumentError`
 * holds wherever it was thrown), for one release.
 */
export {
  isJobKind,
  JOB_KINDS,
  JobArgumentError,
  jobArgv,
  type JobKind,
  type JobOptions,
} from "@crewhaus/harness-supervisor/job-kinds";

/** How Home runs its own `crewhaus` for a job (from `@crewhaus/harness-supervisor`). */
export { homeCrewhausArgv };

/** How many API runs one harness holds live at once, unless the layer is told otherwise. */
export const DEFAULT_API_RUNS_PER_HARNESS = DEFAULT_JOB_CONCURRENCY;

/** How many API runs the whole Home holds live at once, unless the layer is told otherwise. */
export const DEFAULT_API_RUNS_PER_HOME = 12;

/** When an API run refused for a full cap is told to ask again. */
export const API_RUN_RETRY_AFTER_MS = 10_000;

/** What an API start of a run this layer already holds is answered. */
const API_RUN_HELD_MESSAGE = "This run is already starting or running.";

/** What an API start is answered when, at its turn, its run is no longer waiting to start. */
const API_RUN_NOT_STARTABLE_MESSAGE = "This run is no longer waiting to start.";

/** The run states an API start may open a run from: a create's, and a resume's. */
const API_STARTABLE_STATES: ReadonlySet<string> = new Set(["queued", "waiting-for-approval"]);

/** Whether a run's newest row still lets an API start open it; an unreadable one does not. */
function startableAtTurn(harnessDir: string, runId: string): boolean {
  try {
    const row = runRowOf(harnessDir, runId);
    return row !== undefined && API_STARTABLE_STATES.has(String(row["state"]));
  } catch {
    return false;
  }
}

/** The key an API run is held under: its harness and its run id, so a run id in one
 *  harness never names another harness's run. */
function apiRunKey(harnessDir: string, runId: string): string {
  return `${harnessDir}\u0000${runId}`;
}

/** An API run this layer holds: from its admitted start until its job exits. */
type HeldApiRun = {
  readonly harnessDir: string;
  supervisor?: HarnessSupervisor;
  /** Its turn on the harness came: its preparation may be under way. */
  turn?: true;
  /** Withdrawn while it waited for its turn: it is refused when the turn comes. */
  withdrawn?: true;
};

export type ProcessLayerOptions = {
  readonly registry: HangarRegistry;
  /** The manager's own environment — the base layer of every spawn env. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly onWarn: (message: string) => void;
  /** Where the durable job ledger lives (`<hangarRoot>/jobs.jsonl`). */
  readonly hangarRoot: string;
  readonly managerVersion: string;
  /**
   * The argv that runs this Home's own `crewhaus` (see {@link homeCrewhausArgv}): what a job
   * runs for a harness that does not run its own code. Without it, such a job runs the
   * `crewhaus` on `PATH`.
   */
  readonly homeCrewhaus?: readonly string[];
  /** Injected in tests — the fake never spawns anything. */
  readonly ops?: ProcessOps;
  readonly clock?: Clock;
  readonly ports?: PortLedger;
  readonly jobStore?: JobStore;
  /** Wraps the job store (the given one or the default file), so command receipts move
   *  with their jobs. */
  readonly wrapJobStore?: (store: JobStore) => JobStore;
  /** Job executor. Defaults to spawning the `crewhaus` CLI through `ops`. */
  readonly runJob?: JobRunner;
  /** Wraps the job executor (the given one or the default), so a job that carries a command
   *  starts only while that command may still run. */
  readonly wrapJobRun?: (run: JobRunner) => JobRunner;
  readonly jobConcurrency?: number;
  /** Skip the preflight gate entirely (tests, and `daemon start
   *  --no-preflight`). */
  readonly noPreflight?: boolean;
  readonly pumpIntervalMs?: number;
  /**
   * How many API runs are live at once: on one harness (default
   * {@link DEFAULT_API_RUNS_PER_HARNESS}) and on the whole Home (default
   * {@link DEFAULT_API_RUNS_PER_HOME}). A run is live from its start until its job exits.
   */
  readonly apiRunLimits?: { readonly perHarness?: number; readonly perHome?: number };
  /** Builds an API run's supervisor (default `createHarnessSupervisor`): the seam tests use. */
  readonly createApiSupervisor?: (options: SupervisorOptions) => HarnessSupervisor;
};

/** One harness's supervision handle, memoized by harness dir. */
export type HarnessProcess = {
  readonly harnessId: string;
  readonly harnessDir: string;
  readonly target: string;
  readonly supervisor: HarnessSupervisor;
  snapshot(): SupervisorSnapshot;
  /** Build the spawn plan WITHOUT spawning — the console's "what would Start
   *  actually run" preview. Returns the plan or the typed failure (whose
   *  `remedy` the UI turns into a button: compile / add-spec / install-cli). */
  planPreview(): { readonly plan: SpawnPlan } | { readonly error: Error };
  /** The control port, from the runfile or the daemon's boot announcement. */
  controlPort(): number | undefined;
  /** Marks the next exit as an operator stop — the drain contract: the
   *  daemon answers 202 and exits 0 shortly after, and an unflagged exit 0
   *  from a long-running shape reads as "exited cleanly (unexpected)" and
   *  gets restarted. Reaches the SUPERVISOR (`markOperatorStop`), not just
   *  the display flag: a boolean this layer keeps to itself would leave the
   *  restart policy free to spawn the daemon the operator just drained. */
  markDraining(): void;
  /** Undo a `markDraining()` the drain never earned — a refused control call
   *  or a no-op drain. Without this the flag can only be cleared by an exit
   *  that is never coming, and the console's four process verbs stay
   *  disabled ("this daemon is draining") for the manager's lifetime. */
  clearDraining(): void;
  isDraining(): boolean;
  close(): void;
};

/** A Home job's submission: the queue's, plus the acknowledgements for this one job. */
export type HomeJobInput = HarnessSubmitInput & {
  /** Preflight item ids acknowledged for this job only. Never stored. */
  readonly acknowledge?: readonly string[];
};

/** The job queue as Home submits to it: every submission is checked first. */
export type HomeJobQueue = Omit<JobQueue, "submit"> & {
  /**
   * Enqueue a job, after the checks a start makes of where it runs. A harness its operator
   * disabled runs no job that runs its own code or runs or serves its spec
   * ({@link jobRunsSpec}): an `HttpError` 409 `disabled` is thrown and nothing is enqueued.
   * A directory that holds the home directory needs `workspace.holds-home` in
   * `acknowledge`, for this job, or {@link JobRefusedError} is thrown and nothing is
   * enqueued. The acknowledgement is not
   * kept: the job's record carries no trace of it, and the next job asks again.
   */
  submit(input: HomeJobInput): JobRecord;
  /**
   * Enqueue a creation session's job: its command line comes from its kind and its session
   * alone. It names no harness, so none of the harness checks apply to it.
   */
  submitWorkspace(input: Omit<WorkspaceSubmitInput, "argv" | "scope" | "mutating">): JobRecord;
  /**
   * Stop a creation session's jobs: what is queued never starts, and what runs is signalled,
   * a job an earlier Home left running among them. Resolves once each has ended, or after
   * {@link CANCEL_WAIT_MS}.
   */
  cancelWorkspace(crs: string): Promise<void>;
  /** Throw the refusal {@link HomeJobQueue.submit} would for these fields, enqueuing nothing.
   *  Without `argv`, the job's verb is not known yet, so only the checks every job gets run. */
  check(
    input: Pick<HomeJobInput, "harnessDir" | "acknowledge"> & { readonly argv?: readonly string[] },
  ): void;
};

/** The `eval` read verbs, which run no spec. */
const EVAL_READ_VERBS: ReadonlySet<string> = new Set([
  "coverage",
  "plan",
  "leaderboard",
  "history",
  "baseline",
  "baselines",
  "diff",
]);

/**
 * Whether a job's `crewhaus` argv runs or serves the harness's spec: the verbs the CLI's
 * entry gate checks (`serve`, `dev`, `run`, `optimize`, `eval` but its read verbs,
 * `flywheel run`, `dream` but `status` and `init`).
 *
 * First consumer: {@link createProcessLayer}'s job check.
 */
export function jobRunsSpec(argv: readonly string[]): boolean {
  const [verb, sub = ""] = argv;
  switch (verb) {
    case "serve":
    case "dev":
    case "run":
    case "optimize":
      return true;
    case "eval":
      return !EVAL_READ_VERBS.has(sub);
    case "flywheel":
      return sub === "run";
    case "dream":
      return sub !== "status" && sub !== "init";
    default:
      return false;
  }
}

/** A Home job refused before it was enqueued, carrying the preflight item that refused it. */
export class JobRefusedError extends Error {
  override readonly name = "JobRefusedError";
  readonly item: PreflightItem;
  constructor(item: PreflightItem) {
    super(item.message);
    this.item = item;
  }
}

export type ProcessLayer = {
  /** The (memoized) supervision handle for a registered harness. */
  get(entry: HangarHarnessEntry): HarnessProcess;
  /** Already-created handles only — no side effects. */
  peek(harnessDir: string): HarnessProcess | undefined;
  /**
   * Every handle this layer currently HOLDS, in insertion order.
   *
   * The same iteration `close()` does, exposed so a caller that must reach
   * every live supervisor (manager shutdown) enumerates what this process
   * actually supervises rather than re-deriving it from the registry — a
   * harness removed, relocated or never registered mid-session still has a
   * handle here, and that handle is the only thing that can stop it.
   *
   * SIDE-EFFECT FREE, exactly like {@link peek}: no supervisor is built and
   * nothing is adopted, so enumerating is never how a daemon gets picked up.
   */
  held(): readonly HarnessProcess[];
  readonly jobs: HomeJobQueue;
  /** The process seam every supervisor here acts through: what a read judges a runfile by. */
  readonly ops: ProcessOps;
  /**
   * Start one job for a run the control API queued, on a supervisor of its own whose plan
   * passes `apiRun`: the run's id and its input file. `mayStart` is asked at the start's
   * turn, before its preparation, and again once that is done, right before the spawn: on
   * `false` nothing is spawned. Optional, for a layer a test builds.
   */
  startApiRun?(
    entry: HangarHarnessEntry,
    apiRun: ApiRunInput,
    mayStart: () => boolean,
  ): Promise<StartResult>;
  /** Stop the job a run started here is running; `false` when this layer holds none for it. */
  stopApiRun?(entry: HangarHarnessEntry, runId: string): Promise<boolean>;
  /** Whether one more API run fits under this layer's caps on a harness, right now. */
  apiRunCapacity?(entry: HangarHarnessEntry): ApiRunCapacity;
  /** Adopt every registered harness, then restore the job queue. */
  boot(): Promise<{ readonly adopted: number; readonly lost: number; readonly jobs: number }>;
  close(): void;
};

/**
 * What holds a harness's mutating lease, in words. A CLI holder's kind is the verb it
 * runs (`crewhaus eval`); a Home holder's is a job's label, which is not always a
 * command, so it is named as a job.
 */
export function leaseHolderWords(holder: LeaseHolder): string {
  const what =
    holder.head === "cli"
      ? `\`crewhaus ${holder.kind}\` from the CLI`
      : `${holder.head === "resident" ? "the Home service's" : "Home's"} ${holder.kind} job`;
  return `${what} (pid ${holder.pid}, since ${holder.since})`;
}

/** Why a mutating job could not start: another process holds the harness. */
export function leaseRefusal(holder: LeaseHolder): string {
  return `another change is running on this harness: ${leaseHolderWords(holder)}; try again when it finishes`;
}

/**
 * Job kinds that serve until they are stopped: the MCP projection and the dev loop. They
 * take no mutating lease, as a running daemon takes none: held for a server's whole life,
 * it would refuse every terminal compile and eval on the harness until someone stopped it.
 */
export const LONG_LIVED_JOB_KINDS: ReadonlySet<string> = new Set([MCP_JOB_KIND, DEV_JOB_KIND]);

/** The env name a job's child reads to run under the lease its parent holds. */
export { LEASE_REF_ENV };

/** Default job runner: spawn `crewhaus <argv>` in the harness root through
 *  the same `ProcessOps` seam the supervisor uses, capturing into the run
 *  dir. Never a shell — argv is passed as a vector.
 *
 *  DETACHED, like every other non-interactive spawn in the system. A job is
 *  a TREE, not a process: `crewhaus eval` connects the spec's `mcp_servers`
 *  and the bash tool spawns `sh -c`, so the thing that has to be signalled
 *  is the process GROUP. `detached: true` makes the child a group leader,
 *  which is the only thing that makes `createPosixProcessOps.signalGroup`'s
 *  `kill(-pid, sig)` succeed — attached, that call raises ESRCH and silently
 *  degrades to `kill(pid, sig)`, so cancel/shutdown reach `crewhaus eval`
 *  and leave its MCP servers holding the harness env. Nothing is lost by
 *  detaching: the child is registered as a {@link CancellableChild} below
 *  and is signalled explicitly through it. */
export function defaultJobRunner(
  ops: ProcessOps,
  harnessBin: (dir: string) => string | readonly string[] | undefined,
  lease: Omit<LeaseOptions, "probe"> = {},
  workspace?: WorkspaceJobHost,
): JobRunner {
  return async (record: JobRecord, ctx: JobRunContext) => {
    if (isWorkspaceJob(record)) return runWorkspaceChild(ops, workspace, record, ctx);
    if (record.harnessDir === undefined) return { error: "this job names no harness folder" };
    const job = record as HarnessJob;
    const found = harnessBin(job.harnessDir);
    const bin = typeof found === "string" ? [found] : found;
    if (bin === undefined || bin.length === 0) {
      return { error: "no resolvable `crewhaus` CLI (harness node_modules/.bin, then PATH)" };
    }
    ensureRunDir(job.harnessDir);
    // A mutating job holds the harness's mutating lease, the one the CLI's long verbs
    // take, so a terminal `crewhaus eval` and this job never write the tree at once. The
    // child is told the lease's ref and runs under it rather than waiting on itself. A
    // server that runs until stopped takes none (LONG_LIVED_JOB_KINDS).
    if (job.mutating && !LONG_LIVED_JOB_KINDS.has(job.kind)) {
      const held = await withMutatingLease(
        job.harnessDir,
        // What Home decided of the job, as its command is told: the command holds what it is
        // told against this record.
        { head: "server", kind: job.kind, ...leaseJobOf(job) },
        (held) => runJobChild(ops, bin, job, ctx, held.leaseRef),
        { ...lease, probe: ops },
      );
      if (held.ok) return held.value;
      return { error: "holder" in held ? leaseRefusal(held.holder) : held.reason };
    }
    return runJobChild(ops, bin, job, ctx, undefined);
  };
}

/** What the lease records of a job: its receipt, its class and whether it carries the owner's part, as `homeJobEnv` tells them. */
function leaseJobOf(job: HarnessJob): LeaseJob {
  const told = homeJobEnv(job, undefined);
  const cmd = told[HOME_JOB_COMMAND_ENV];
  const decider = told[HOME_JOB_DECIDER_ENV];
  return {
    ...(cmd !== undefined && cmd !== "" ? { cmd } : {}),
    ...(decider === "maintainer" || decider === "owner" ? { decider } : {}),
    ...(told[HOME_JOB_OWNER_ENV] === "1" ? { owner: true } : {}),
  };
}

/**
 * A job's environment with every `PATH` entry that is not absolute left out, so a command
 * the job (or what it starts) finds on `PATH` never depends on the directory it runs in.
 */
export function absolutePathEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = { ...env };
  const sep = process.platform === "win32" ? ";" : ":";
  for (const key of Object.keys(out)) {
    if (key.toUpperCase() !== "PATH") continue;
    out[key] = (out[key] as string)
      .split(sep)
      .filter((dir) => dir !== "" && isAbsolute(dir))
      .join(sep);
  }
  return out;
}

/** Where Home's creation jobs run, and how: its records' root, its own `crewhaus` and env. */
export type WorkspaceJobHost = {
  readonly hangarRoot: string;
  readonly bin: () => readonly string[] | undefined;
  readonly env: () => Readonly<Record<string, string | undefined>>;
};

/**
 * How long a cancel waits for a creation job to end: longer than the grace a child that
 * ignores its signal gets before it is ended.
 */
export const CANCEL_WAIT_MS = 10_000;

/** How often a cancel looks whether a job an earlier Home left running has ended. */
const LEFT_LOOK_MS = 100;

/** The most of a failed creation job's last line Home keeps as its reason. */
const WORKSPACE_REASON_CAP = 300;

/**
 * One creation job: Home's own `crewhaus`, in the session's empty `work/` folder, with no
 * harness env file, no harness lease and no hooks. The command holds the session's own lock
 * while it runs. Its log sits in the session's folder, beside the session's records.
 */
async function runWorkspaceChild(
  ops: ProcessOps,
  host: WorkspaceJobHost | undefined,
  job: WorkspaceJob,
  ctx: JobRunContext,
): ReturnType<JobRunner> {
  if (ctx.isCancelled()) return { cancelled: true };
  const bin = host?.bin();
  if (host === undefined || bin === undefined || bin.length === 0) {
    return { error: "no `crewhaus` command to run this job with" };
  }
  const session = join(host.hangarRoot, "creation", job.crs);
  if (!existsSync(join(session, "session.json"))) {
    return { error: "this creation session is not here any more" };
  }
  if (!isWorkspaceJobKind(job.kind)) return { error: "this creation job is not known" };
  let argv: string[];
  try {
    // Rebuilt from the kind and the session, so a job row is never a command line.
    argv = workspaceJobArgv(job.kind, job.crs);
  } catch (err) {
    if (err instanceof JobArgumentError) return { error: err.message };
    throw err;
  }
  const work = join(session, "work");
  const logs = join(session, "jobs");
  for (const dir of [work, logs]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = join(logs, `${job.jobId.replace(/[^A-Za-z0-9_-]/g, "")}.log`);
  const model = readModelConnection(host.hangarRoot);
  const child = ops.spawn({
    argv: [...bin, ...argv],
    cwd: work,
    env: absolutePathEnv({
      ...workspaceJobEnv(
        job,
        host.env(),
        model.state === "set" ? model.connection.keyVariable : undefined,
      ),
      CREWHAUS_HANGAR_ROOT: host.hangarRoot,
    }),
    stdio: { mode: "file", path: log },
    detached: true,
  });
  ctx.register(processOpsChild(ops, child.pid));
  const { code } = await child.exited;
  if (code === 0) return { exitCode: 0 };
  return { exitCode: code ?? 1, error: lastLine(log) ?? "the job stopped early" };
}

/** A job log's last line that says something, bounded; `undefined` when there is none. */
function lastLine(path: string): string | undefined {
  try {
    const lines = readFileSync(path, "utf8").slice(-4_096).trim().split("\n");
    const line = (lines.at(-1) ?? "").trim();
    return line === "" ? undefined : line.slice(0, WORKSPACE_REASON_CAP);
  } catch {
    return undefined;
  }
}

/** The jobs a person watches for: each one's own words say why it stopped. */
const SAYS_WHY: ReadonlySet<string> = new Set([
  BUILD_JOB_KIND,
  REHEARSE_JOB_KIND,
  INSTALL_JOB_KIND,
]);

/** The last line of a job's log that is no hint of the line above it, bounded. */
function lastSaid(path: string): string | undefined {
  try {
    const lines = readFileSync(path, "utf8").slice(-8_192).split("\n");
    const line = lines.findLast((text) => text.trim() !== "" && !text.startsWith("  "));
    return line?.trim().slice(0, WORKSPACE_REASON_CAP);
  } catch {
    return undefined;
  }
}

async function runJobChild(
  ops: ProcessOps,
  bin: readonly string[],
  job: HarnessJob,
  ctx: JobRunContext,
  leaseRef: string | undefined,
): ReturnType<JobRunner> {
  if (ctx.isCancelled()) return { cancelled: true };
  const logFile = runLogPath(job.harnessDir, job.jobId.replace(/^job_/, "run_"));
  // One environment for the job's command and its postCompile hook. Every reserved name
  // (homeSpawnEnv) is laid over everything as the caller's stamps, in the one spelling
  // buildSpawnEnv keeps for each name, so every command the job runs is told by Home
  // alone whether it runs for Home, whether it acts for the owner (only when the job's
  // handler decided the owner's part), the class it acts at for the person who asked
  // (`job.decider`, read directly: only a job whose start the job adapter allowed after
  // deciding that class again reaches this runner), the receipt it carries out, which lease
  // it holds, whether an agent's tool started Home, and that it is sent to no other Home.
  // Each is set, `""` included, so a command never reads one from an env file in its
  // directory.
  const env = absolutePathEnv(
    buildSpawnEnv({
      harnessRoot: job.harnessDir,
      processEnv: process.env,
      extra: {
        ...homeSpawnEnv(job, leaseRef, process.env),
        // A rehearsal uses no person's records, so it never gets the key that opens them.
        ...(job.kind === REHEARSE_JOB_KIND ? { [PEOPLE_KEY_ENV]: "" } : {}),
      },
    }).env,
  );
  const child = ops.spawn({
    argv: [...bin, ...job.argv],
    cwd: job.harnessDir,
    env,
    stdio: { mode: "file", path: logFile },
    detached: true,
  });
  // HAND THE CHILD TO THE QUEUE. Without this the queue knows a job is
  // "running" but holds nothing it can signal: `cancel()` answers false and
  // manager shutdown marks the ledger row while the process keeps going —
  // the orphan M4 exists to stop, reintroduced through the console path.
  ctx.register(processOpsChild(ops, child.pid));
  const { code } = await child.exited;
  if (code !== 0 && SAYS_WHY.has(job.kind)) {
    return { exitCode: code ?? 1, error: lastSaid(logFile) ?? "the job stopped early" };
  }
  if (code !== 0 || job.kind !== "compile") return { exitCode: code ?? 1 };

  // A manager-initiated compile replaces the bundle, which SILENTLY
  // discarded whatever the operator's post-compile step had patched into
  // it — the reason fleets had a "never use console compile jobs" rule.
  // Running the harness's own `postCompile` hook here closes that: the
  // console's compile and `daemon start --compile` leave the same bundle.
  const outcome = await runManagerHook(
    "postCompile",
    readManagerSettings(job.harnessDir).hooks.postCompile,
    {
      harnessDir: job.harnessDir,
      target: liveTarget(job.harnessDir) ?? "cli",
      ops,
      env,
      crewhausBin: bin[0],
    },
    readManagerSettings(job.harnessDir).hooks.timeoutMs,
  );
  if (outcome.ok) return { exitCode: 0 };
  // The compile itself succeeded; the job did not. Reporting 0 here would
  // leave a bundle nobody patched behind a green job row.
  return {
    exitCode: outcome.refusal.exitCode ?? 1,
    error: [outcome.refusal.message, ...outcome.refusal.output].join("\n"),
  };
}

/**
 * The `crewhaus` a Home job runs for the harness at `dir`, as an argv prefix: the harness's
 * own (contained) copy when its row was adopted with `crewhaus harness adopt` on this
 * machine; otherwise Home's own `crewhaus` (`home`, {@link homeCrewhausArgv}) when the host
 * names it, else the `crewhaus` on PATH. A directory with no registry row is not adopted.
 */
export function jobCrewhausBin(
  registry: Pick<HangarRegistry, "list">,
  dir: string,
  deps: Omit<BinResolverDeps, "allowHarnessLocal"> = {},
  home?: readonly string[],
): readonly string[] | undefined {
  const entry = registry.list().find((row) => row.dir === dir);
  const ownCode = entry !== undefined && runsOwnCode(entry);
  if (!ownCode && home !== undefined && home.length > 0) return [...home];
  const bin = resolveCrewhausBin(dir, { ...deps, allowHarnessLocal: ownCode });
  return bin === undefined ? undefined : [bin];
}

export function createProcessLayer(options: ProcessLayerOptions): ProcessLayer {
  const clock = options.clock ?? systemClock;
  const ops = options.ops ?? createProcessOps();
  const ports = options.ports ?? createPortLedger({ now: options.now });
  const handles = new Map<string, HarnessProcess>();

  const store = options.jobStore ?? createFileJobStore(`${options.hangarRoot}/jobs.jsonl`);
  const run =
    options.runJob ??
    defaultJobRunner(
      ops,
      (dir) => jobCrewhausBin(options.registry, dir, {}, options.homeCrewhaus),
      {},
      {
        hangarRoot: options.hangarRoot,
        bin: () => jobCrewhausBin(options.registry, options.hangarRoot, {}, options.homeCrewhaus),
        env: () => options.env,
      },
    );
  const queue = createJobQueue({
    store: options.wrapJobStore !== undefined ? options.wrapJobStore(store) : store,
    run: options.wrapJobRun !== undefined ? options.wrapJobRun(run) : run,
    now: options.now,
    ...(options.jobConcurrency !== undefined ? { concurrency: options.jobConcurrency } : {}),
  });
  // The env `/proc/start`'s gate checks; an empty directory is the server's own.
  const check: HomeJobQueue["check"] = ({ harnessDir, acknowledge, argv }) => {
    // A disabled harness runs no job that runs its own code (every job of an adopted
    // harness, which runs its own `crewhaus`) or runs or serves its spec.
    if (harnessDir !== "") {
      const entry = options.registry.list().find((row) => row.dir === harnessDir);
      const ownCode = entry !== undefined && runsOwnCode(entry);
      if (ownCode || (argv !== undefined && jobRunsSpec(argv))) {
        const disabled = operatorRefusal(harnessDir);
        if (disabled !== undefined && disabled.reason === "disabled") {
          throw new HttpError(409, disabled.message, {
            ok: false,
            reason: "disabled",
            message: disabled.message,
            verb: "crewhaus daemon enable",
          });
        }
      }
    }
    const acknowledged = new Set(acknowledge ?? []);
    const refused = workspaceItems(harnessDir, mergedSpawnEnv(options.env, harnessDir).env).find(
      (item) => item.id === "workspace.holds-home" && !acknowledged.has(item.id),
    );
    if (refused !== undefined) throw new JobRefusedError(refused);
  };
  /**
   * The job an earlier Home started for this session and left running, by its process: the
   * session's lease names it as a Home job on this computer, and the process there now is the
   * one that took the lease. One that cannot be told for it is never signalled.
   */
  const leftRunning = (crs: string): number | undefined => {
    const holder = sessionHolder(join(options.hangarRoot, "creation"), crs, ops);
    if (holder?.homeJob !== true || holder.host !== hostname()) return undefined;
    if (holder.pid === process.pid || holder.startedAtMs === undefined) return undefined;
    // `sessionHolder` passed over a process that started at another time; none is no proof.
    return ops.startTimeMs(holder.pid) === undefined ? undefined : holder.pid;
  };
  /** Signal it, force it once its grace is over, and wait as for any job. */
  const stopLeft = async (pid: number): Promise<void> => {
    ops.terminate(pid);
    for (let waited = 0; waited < CANCEL_WAIT_MS; waited += LEFT_LOOK_MS) {
      if (ops.isAlive(pid) === false) return;
      if (waited === DEFAULT_JOB_STOP_GRACE_MS) ops.forceKill(pid);
      await new Promise<void>((resolve) => {
        clock.setTimeout(resolve, LEFT_LOOK_MS);
      });
    }
  };
  const jobs: HomeJobQueue = {
    ...queue,
    check,
    cancelWorkspace: async (crs) => {
      // What waits is dropped first, so nothing takes the running one's place.
      const own = [...queue.pending(), ...queue.running()].filter((job) => job.crs === crs);
      const ended = Promise.all(own.map((job) => queue.ended(job.jobId)));
      for (const job of own) queue.cancel(job.jobId);
      let timer: unknown;
      const enough = new Promise<void>((resolve) => {
        timer = clock.setTimeout(resolve, CANCEL_WAIT_MS);
      });
      await Promise.race([ended, enough]);
      clock.clearTimeout(timer);
      const left = leftRunning(crs);
      if (left !== undefined && own.every((job) => job.state !== "running")) await stopLeft(left);
    },
    submit: ({ acknowledge, ...input }) => {
      check({
        harnessDir: input.harnessDir,
        argv: input.argv,
        ...(acknowledge !== undefined ? { acknowledge } : {}),
      });
      return queue.submit(input);
    },
    submitWorkspace: (input) => {
      if (!isWorkspaceJobKind(input.kind)) throw new Error(`unknown creation job ${input.kind}`);
      return queue.submit({
        ...input,
        scope: "workspace",
        argv: workspaceJobArgv(input.kind, input.crs),
        mutating: true,
      });
    },
  };

  /** How Home admits a person's start of a harness's build. */
  const homeAdmit =
    (entry: HangarHarnessEntry): SupervisorOptions["admit"] =>
    async ({ harnessDir: dir, target: shape, entry: launched, ledgerAbsent, decideOnly }) => {
      const command = currentCommand();
      return admitExplicitStart(dir, shape, {
        head: "home",
        entry: launched,
        ledgerAbsent,
        decideOnly,
        actor: command?.by ?? "sys:executor",
        registryId: entry.id,
        ...(command !== undefined ? { cmd: command.commandId } : {}),
        now: options.now,
      });
    };

  /**
   * The operator prep a start runs: the SAME prep the terminal head runs, built per start
   * because `.crewhaus/settings.json` is edited between starts like the spec is. Home's
   * Start and Restart and every API start run it. `stamps` are the names an API start tells
   * its compile and its hooks, laid over their environment as over the run's own.
   */
  const prepareFor =
    (
      harnessDir: string,
      target: string,
      stamps: Readonly<Record<string, string>> = {},
    ): SupervisorOptions["prepare"] =>
    () =>
      createPrepareRunner({
        harnessDir,
        target,
        ops,
        env: stampEnv(
          mergedSpawnEnv(options.env, harnessDir).env as Record<string, string>,
          stamps,
        ),
        crewhausBin: resolveCrewhausBin(harnessDir),
        clock,
      });

  /**
   * The API runs this layer holds, by harness and run id (see {@link apiRunKey}): each
   * from the moment its start is admitted until its job exits, its start settles without
   * a job, or it is withdrawn while it waits for its turn; with its supervisor once it
   * has one. A run id names a run in one harness only.
   */
  const apiRuns = new Map<string, HeldApiRun>();
  /** Each harness's API starts, chained: one prepares and spawns at a time. */
  const apiStarts = new Map<string, Promise<void>>();
  const createApiSupervisor = options.createApiSupervisor ?? createHarnessSupervisor;
  const perHarness = options.apiRunLimits?.perHarness ?? DEFAULT_API_RUNS_PER_HARNESS;
  const perHome = options.apiRunLimits?.perHome ?? DEFAULT_API_RUNS_PER_HOME;

  const apiRunCapacityOf = (harnessDir: string): ApiRunCapacity => {
    let here = 0;
    for (const held of apiRuns.values()) if (held.harnessDir === harnessDir) here += 1;
    if (here >= perHarness) {
      return { ok: false, scope: "harness", retryAfterMs: API_RUN_RETRY_AFTER_MS };
    }
    if (apiRuns.size >= perHome) {
      return { ok: false, scope: "home", retryAfterMs: API_RUN_RETRY_AFTER_MS };
    }
    return { ok: true };
  };

  /** A start refused before anything was spawned for it. */
  const refusedStart = (message: string): StartResult => ({
    ok: false,
    reason: "plan-failed",
    stage: "spawn",
    error: new Error(message),
  });

  const startApiRun = async (
    entry: HangarHarnessEntry,
    apiRun: ApiRunInput,
    mayStart: () => boolean,
  ): Promise<StartResult> => {
    const harnessDir = entry.dir;
    // Reserved before the first await, so two starts in one tick count each other.
    const key = apiRunKey(harnessDir, apiRun.runId);
    if (apiRuns.has(key)) return refusedStart(API_RUN_HELD_MESSAGE);
    const capacity = apiRunCapacityOf(harnessDir);
    if (!capacity.ok) return refusedStart(API_RUN_BUSY_MESSAGES[capacity.scope]);
    const held: HeldApiRun = { harnessDir };
    apiRuns.set(key, held);
    const previous = apiStarts.get(harnessDir) ?? Promise.resolve();
    let done!: () => void;
    const gate = new Promise<void>((resolve) => {
      done = resolve;
    });
    const turn = previous.then(() => gate);
    apiStarts.set(harnessDir, turn);
    try {
      await previous;
      held.turn = true;
      // The run is decided again at its turn: one cancelled, or withdrawn, while it
      // waited runs no preparation and starts no job.
      if (held.withdrawn === true || !startableAtTurn(harnessDir, apiRun.runId)) {
        return refusedStart(API_RUN_NOT_STARTABLE_MESSAGE);
      }
      // So is who asked for it: access taken away while it waited starts nothing.
      if (!mayStart()) return refusedStart(API_RUN_NOT_ALLOWED_MESSAGE);
      return await startHeldApiRun(entry, apiRun, held, mayStart);
    } finally {
      // Every way out without a live job frees its place.
      if (apiRuns.get(key) === held && held.supervisor === undefined) apiRuns.delete(key);
      done();
      if (apiStarts.get(harnessDir) === turn) apiStarts.delete(harnessDir);
    }
  };

  /**
   * One admitted API start, its turn on the harness come: prepare, then spawn. Its hooks may
   * take minutes, so the supervisor asks `mayStart` again once they are done.
   */
  const startHeldApiRun = async (
    entry: HangarHarnessEntry,
    apiRun: ApiRunInput,
    held: HeldApiRun,
    mayStart: () => boolean,
  ): Promise<StartResult> => {
    const harnessDir = entry.dir;
    let allowed = true;
    const target = liveTarget(harnessDir) ?? entry.target;
    const supervisor = createApiSupervisor({
      harnessDir,
      target,
      ops,
      clock,
      ports,
      managerVersion: options.managerVersion,
      plan: () =>
        buildSpawnPlan({
          harnessDir,
          target,
          processEnv: options.env,
          crewhausBin: resolveCrewhausBin(harnessDir),
          apiRun,
        }),
      admit: homeAdmit(entry),
      mayStart: () => {
        allowed = mayStart();
        return allowed;
      },
      prepare: prepareFor(harnessDir, target, homeSpawnEnv({}, undefined, options.env)),
      ...(options.noPreflight === true
        ? {}
        : {
            gate: (gateOptions) =>
              runPreflightGate({
                harnessDir,
                env: mergedSpawnEnv(options.env, harnessDir, target).env,
                ...gateOptions,
              }),
          }),
    });
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const key = apiRunKey(harnessDir, apiRun.runId);
      if (apiRuns.get(key) === held) apiRuns.delete(key);
    };
    // Watched before the start, so an exit is never missed: the run stays live until it.
    const off = supervisor.subscribe((event: SupervisorEvent) => {
      if (event.type !== "exit") return;
      off();
      release();
      // Its rows close after the exit: let them land before the supervisor goes.
      void supervisor.idle().then(() => supervisor.close());
    });
    let started: StartResult;
    try {
      started = await supervisor.start();
    } catch (err) {
      started = {
        ok: false,
        reason: "plan-failed",
        stage: "spawn",
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
    if (!started.ok) {
      off();
      release();
      supervisor.close();
      return allowed ? started : refusedStart(API_RUN_NOT_ALLOWED_MESSAGE);
    }
    if (!released) held.supervisor = supervisor;
    return started;
  };

  /**
   * Stop the job an API run is running in. A start still waiting for its turn is
   * withdrawn and frees its place at once (`true`); one whose preparation is under way
   * keeps its place until it settles (`false`), and its spawn opens only a run that is
   * still startable. Only a run of `entry`'s own harness is ever stopped.
   */
  const stopApiRun = async (entry: HangarHarnessEntry, runId: string): Promise<boolean> => {
    const key = apiRunKey(entry.dir, runId);
    const held = apiRuns.get(key);
    if (held === undefined || held.harnessDir !== entry.dir) return false;
    if (held.supervisor === undefined) {
      if (held.turn === true) return false;
      held.withdrawn = true;
      apiRuns.delete(key);
      return true;
    }
    return (await held.supervisor.stop()).stopped;
  };

  const build = (entry: HangarHarnessEntry): HarnessProcess => {
    const harnessDir = entry.dir;
    // The LIVE spec's target wins over the registry row, which is a cached
    // copy that goes stale the moment someone edits `target:` — and the
    // target decides the run class, the entry file, and whether a crash is
    // restartable at all.
    const target = liveTarget(harnessDir) ?? entry.target;
    // The runfile records what the PLAN asked for, which is 0 ("kernel,
    // pick one") until the daemon announces the real number on stdout.
    let controlPort: number | undefined = knownControlPort(readRunfile(harnessDir)?.controlPort);
    let draining = false;

    const plan = (): SpawnPlan =>
      buildSpawnPlan({
        harnessDir,
        target,
        processEnv: options.env,
        crewhausBin: resolveCrewhausBin(harnessDir),
        // 0 = kernel-assigned; the daemon announces the real port on stdout.
        ports: { controlPort: 0 },
        // The PATH only — never the token itself, which the daemon mints.
        controlTokenPath: controlTokenPath(harnessDir),
      });

    const supervisor = createHarnessSupervisor({
      harnessDir,
      target,
      ops,
      clock,
      ports,
      managerVersion: options.managerVersion,
      // A person's start and stop from Home are written down for the recovery that runs
      // after a reboot.
      recordDesired: (desired) => recordDesired(harnessDir, desired),
      plan,
      // Home's Start, Restart and group start run only the active build (a harness with no
      // deployment record yet is recorded at its first start).
      admit: homeAdmit(entry),
      prepare: prepareFor(harnessDir, target),
      ...(options.pumpIntervalMs !== undefined ? { pumpIntervalMs: options.pumpIntervalMs } : {}),
      ...(options.noPreflight === true
        ? {}
        : {
            gate: (gateOptions) =>
              runPreflightGate({
                harnessDir,
                // The env the spawn will really see (chain UNDER process env).
                env: mergedSpawnEnv(options.env, harnessDir, target).env,
                ...gateOptions,
              }),
          }),
    });

    // Watch the captured output for the control plane's boot announcement.
    // This is the ONLY way to learn a kernel-assigned control port, and
    // recording it in the runfile is what lets a manager restart adopt
    // wake/drain instead of silently losing them.
    const unsubscribe = supervisor.subscribe((event: SupervisorEvent) => {
      if (event.type === "exit") {
        controlPort = undefined;
        draining = false;
        return;
      }
      if (event.type !== "output" || event.prose === "") return;
      const port = parseControlPort(event.prose);
      if (port === undefined || port === controlPort) return;
      controlPort = port;
      const runfile: DaemonRunfile | undefined = readRunfile(harnessDir);
      if (runfile === undefined) return;
      try {
        writeRunfile(harnessDir, { ...runfile, controlPort: port });
      } catch (err) {
        options.onWarn(
          `hangar-server: could not record control port ${port} for ${harnessDir}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    });

    return {
      harnessId: entry.id,
      harnessDir,
      target,
      supervisor,
      snapshot: () => supervisor.snapshot(),
      planPreview: () => {
        try {
          return { plan: plan() };
        } catch (err) {
          return { error: err instanceof Error ? err : new Error(String(err)) };
        }
      },
      controlPort: () => controlPort ?? knownControlPort(readRunfile(harnessDir)?.controlPort),
      markDraining: () => {
        draining = true;
        // The latch the exit classifier reads. A drained daemon exits 0, and
        // an unflagged exit 0 from a long-running shape is "exited cleanly
        // (unexpected)" — restartable — so without this the control-plane
        // drain is undone by our own restart policy ~500 ms later.
        supervisor.markOperatorStop();
      },
      clearDraining: () => {
        draining = false;
      },
      isDraining: () => draining,
      close: () => {
        unsubscribe();
        supervisor.close();
      },
    };
  };

  return {
    get: (entry) => {
      const existing = handles.get(entry.dir);
      if (existing !== undefined) return existing;
      const created = build(entry);
      handles.set(entry.dir, created);
      return created;
    },
    peek: (harnessDir) => handles.get(harnessDir),
    held: () => [...handles.values()],
    startApiRun,
    stopApiRun,
    apiRunCapacity: (entry) => apiRunCapacityOf(entry.dir),
    jobs,
    ops,
    boot: async () => {
      let adopted = 0;
      let lost = 0;
      for (const entry of options.registry.list()) {
        if (entry.missingSince !== null || !existsSync(entry.dir)) continue;
        // Only harnesses with a runfile can have anything to adopt; skipping
        // the rest keeps boot O(daemons) rather than O(fleet).
        if (readRunfile(entry.dir) === undefined) continue;
        const handle = handles.get(entry.dir) ?? build(entry);
        handles.set(entry.dir, handle);
        try {
          const result = await handle.supervisor.adopt();
          if (result === "adopted") adopted += 1;
          else if (result === "lost") lost += 1;
        } catch (err) {
          options.onWarn(
            `hangar-server: adopt failed for ${entry.dir}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      // Last: pending work re-enqueues, running work closes as `interrupted`
      // (never silently re-run) against an already-accurate process picture.
      const restored = jobs.restore();
      return { adopted, lost, jobs: restored.requeued.length };
    },
    close: () => {
      for (const handle of handles.values()) handle.close();
      handles.clear();
    },
  };
}

/** True when a job kind runs alongside other work on the same harness. */
export { isReadOnlyJob };

/** The run class a spec target is supervised under (`daemon`, `one-shot`, …). */
export { runClassFor };

/** Re-exported so route handlers can name the plan failure's remedy. */
export { SpawnPlanError };
