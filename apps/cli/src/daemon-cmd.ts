/**
 * Hangar M2 — the `crewhaus daemon` verb family: start, stop, restart,
 * inspect, tail, wake, and drain a supervised harness from the terminal.
 *
 * ONE STATE TREE, TWO HEADS. These verbs drive
 * `@crewhaus/harness-supervisor` DIRECTLY — never the manager server — so
 * they work with no console running, and so nothing that the console can do
 * is unavailable to a shell script. That is only safe because all
 * supervision state is harness-local (`<harness>/.crewhaus/run/`): the
 * runfile is the singleton lock whoever wrote it, the ledger is
 * append-only, and the log pump resumes from a byte-exact cursor. A daemon
 * this command starts is adopted by the next console boot, and vice versa.
 *
 * The safety rules the server enforces apply here for the same reasons:
 *
 *   - preflight gates EVERY start, and missing channel secrets can never be
 *     forced (the compiled daemon exits 2 on exactly that set);
 *   - the preflight env is the SPAWN env (`buildSpawnEnv`: the harness
 *     `.env` chain UNDER `process.env`), never `process.env` alone;
 *   - `CREWHAUS_CONTROL_PORT` is stamped in the ENV as 0 and the daemon
 *     announces the real port on stdout — the token is NEVER in argv;
 *   - `logs` renders the SCRUBBED capture, never the raw
 *     `logs/<runId>.log`, which is unscrubbed by construction.
 *
 * Factored out of the entry file `index.ts` (which runs a top-level argv
 * switch and so cannot be imported by a test without executing the CLI).
 * Side-effect-free on import, mirroring `hangar-cmd.ts`: every function
 * takes injected env/clock/process-ops seams and returns lines + an exit
 * code. Bad arguments throw plain `Error`s; the entry file routes them
 * through `die()`.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { LocalIdentity } from "@crewhaus/access-control";
import {
  type AvailabilityStatement,
  type CommandReceipt,
  EXIT_FOR_ERROR,
  EXIT_FOR_REJECTED_RECEIPT,
} from "@crewhaus/control-contract";
import {
  assertRunnable,
  ensureDigestKey,
  readDeployments,
  readDigestKey,
  readHarnessIdentity,
  readOperatorRecord,
} from "@crewhaus/control-records";
import {
  type ControlService,
  type OperatorControlKind,
  type Settlement,
  type StartHead,
  admitExplicitStart,
  applyOperatorControl,
  availabilityOf,
  currentLocalIdentity,
  harnessesToSweep,
  recordDesired,
  settleStart,
  settleStop,
  storedActorFor,
  wireControl,
  withOwnStartTime,
} from "@crewhaus/control-service";
import {
  type ControlLane,
  type ControlResult,
  createControlClient,
  isControlLane,
  knownControlPort,
} from "@crewhaus/gateway-protocol/control-client";
import { readSpecHeader } from "@crewhaus/harness-inventory";
import {
  type HangarHarnessEntry,
  type HangarRegistry,
  isAdopted,
  openHangarRegistry,
  resolveHangarRoot,
} from "@crewhaus/harness-registry";
import {
  type ApiRunInput,
  type Clock,
  type HarnessSupervisor,
  type HostFacts,
  MANAGER_HOOK_NAMES,
  type ProcessOps,
  buildSpawnPlan,
  bundleStaleness,
  cliTwin,
  controlTokenPath,
  createHarnessSupervisor,
  createPrepareRunner,
  createProcessOps,
  formatGateRefusal,
  formatPrepareRefusal,
  harnessScrubber,
  loadEnvChain,
  mergedSpawnEnv,
  readHookRunLog,
  readHostFacts,
  readLogTail,
  readManagerSettings,
  readRunfile,
  readsBriefOnStdin,
  recentRuns,
  resolveBundle,
  resolveCrewhausBin,
  runClassFor,
  runPreflightGate,
  stampEnv,
  systemClock,
} from "@crewhaus/harness-supervisor";
import { AGENT_TOOL_ENV, homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";
import { runDetail, runLogFile } from "@crewhaus/harness-supervisor/run-detail";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { createFileBackedRegistry } from "@crewhaus/spec-registry";
import { cliAgreementPort } from "./agreement-port";
import { hashSpecSource, readBundleSpecStamp } from "./bundle-manifest";
import { cliAuthorizeActor } from "./control-authority";
import { envChainLines } from "./env-chain-view";
import { type FirstLeaseOptions, mintFirstLeases, notFromHere } from "./first-lease";
import { homeAddress, homeRefusal } from "./github-access";
import { residentState } from "./hangar-service";
import { homeLeaseOf } from "./mutating-lease";
import { IGNORE_PAUSE_NOTICE, entryRefusalLine, mayIgnorePause } from "./operator-gate";
import { exitLines, jsonOut, printable } from "./printable";
import type { CliFamily } from "./verbs";
import { cliVersion } from "./version";

/** What a verb returns: lines for stdout + the process exit code. */
export type DaemonCommandResult = {
  readonly lines: readonly string[];
  readonly exitCode: number;
};

export type DaemonCommandOptions = {
  /** This computer's facts for `status` (`readHostFacts` by default); injected by tests. */
  readonly hostFacts?: () => HostFacts;
  /** Environment the registry, the spawn env, and preflight consult.
   *  Injected by tests; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock (epoch ms + the timer seam the stop grace uses). */
  readonly clock?: Clock;
  /** Process ops; injected by tests so nothing is ever really spawned. */
  readonly ops?: ProcessOps;
  /** Working directory the bare (harness-less) form resolves against. */
  readonly cwd?: string;
  /** Line sink for `logs --follow`, which blocks; defaults to stdout. */
  readonly write?: (line: string) => void;
  /** Poll interval for `logs --follow`; a seam so a test can drive several
   *  polls without sleeping a wall-clock second per line. */
  readonly followPollMs?: number;
  /** `fetch` for the control.v1 calls; injected in tests. */
  readonly fetch?: typeof fetch;
  /** The local user this head acts as; injected in tests. Defaults to this process's. */
  readonly identity?: LocalIdentity;
  /** This computer's keychain, for the GitHub access a start mints; absent, Home's files. */
  readonly keychain?: KeychainPort;
  /** How GitHub is reached for it, and when a start stops waiting; injected in tests. */
  readonly github?: Pick<FirstLeaseOptions, "ports" | "deadline">;
};

const DAEMON_USAGE_LINES: readonly string[] = [
  "usage:",
  "  crewhaus daemon start [<dir|hrn_id>]        supervise this harness: preflight, then spawn",
  "       [--force] [--ack <id,id>]              --force waves through forceable blocking items;",
  "       [--no-preflight]                       --ack waves specific ones through by id. Missing",
  "       [--compile] [--no-compile]             channel secrets can NEVER be forced. --compile",
  "                                              recompiles first IF the spec is newer than the",
  "                                              bundle (default: manager.autoCompile).",
  "  crewhaus daemon submit [<dir|hrn_id>]       run ONE pipeline with a brief on stdin — the",
  "       --brief-file <path>                    supervised path for crew, whose input is a",
  "       [--force] [--ack <id,id>]              document. Tracked in the run ledger like any",
  "       [--no-preflight] [--compile]           job, and NEVER restarted.",
  "  crewhaus daemon stop [<dir|hrn_id>]         SIGTERM, then SIGKILL after a 15 s grace",
  "  crewhaus daemon restart [<dir|hrn_id>]      stop, then start (the plan is rebuilt, so a",
  "       [--compile] [--no-compile]             recompile between the two is picked up)",
  "  crewhaus daemon status [<dir|hrn_id>]       runfile / liveness / control port / recent runs",
  "       [--json]",
  "  crewhaus daemon logs [<dir|hrn_id>]         the SCRUBBED captured output of a run",
  "       [--tail N] [--follow] [--run <run_id>]",
  "  crewhaus daemon wake [<dir|hrn_id>]         one synthetic tick down the daemon's OWN timer",
  "       --lane heartbeat|schedule [--reason R] path, via crewhaus.control.v1",
  "       (or --lane schedule:<name>)            for a named schedule lane",
  "  crewhaus daemon drain [<dir|hrn_id>]        stop intake, finish in-flight work, exit 0",
  "  crewhaus daemon pause [<dir|hrn_id>]        pause new work: nothing new starts until",
  "       [--quiet]                              resumed (--quiet: channels show no notice)",
  "  crewhaus daemon resume [<dir|hrn_id>]       take new work again",
  "  crewhaus daemon disable [<dir|hrn_id>]      nothing starts or runs, a supervisor start",
  "                                              included, until it is enabled",
  "  crewhaus daemon enable [<dir|hrn_id>]       allow starts and new work again",
  "",
  "  submit takes --ignore-pause to run once while new work is paused.",
  "",
  "  start | stop | restart also take --group <name> [--parallel] instead of a",
  "  harness: every member in the group's boot order (REVERSED for stop), set with",
  "  `crewhaus harness group <name> --add <dir> --member-order <n>`. The walk keeps",
  "  going past a member that refuses, skips shapes with no daemon (with a note),",
  "  prints a per-member summary, and exits non-zero if any member failed.",
  "",
  "  Per-harness prep lives in <harness>/.crewhaus/settings.json under `manager`:",
  "  `autoCompile: true` makes every start recompile a stale bundle, and",
  "  `hooks.postCompile` / `hooks.preSpawn` run an operator step between compile",
  "  and spawn. A hook that exits non-zero refuses the start, like preflight.",
  "",
  "  With no <dir|hrn_id>, the harness is the current directory (the standalone-",
  "  harness convention). These verbs drive the supervisor DIRECTLY, so they work",
  "  with no Hangar console running — and a daemon started either way is adopted",
  "  by the other. All state is harness-local, under .crewhaus/run/.",
];

/** `start` and `restart` take the same flags (they share one parse). */
const START_FLAGS = {
  force: "boolean",
  ack: "value",
  "no-preflight": "boolean",
  compile: "boolean",
  "no-compile": "boolean",
  group: "value",
  parallel: "boolean",
} as const;

/**
 * The `daemon` family in the CLI's verb inventory (`verbs.ts`): each sub-verb
 * and the flags its parser takes. Every `parseVerbArgs` call below reads its
 * flags from here, and the key order is the order the unknown-verb message
 * lists them in ({@link DAEMON_VERBS}).
 */
export const CLI_FAMILY = {
  verb: "daemon",
  since: "0.8.0",
  sub: {
    start: { flags: START_FLAGS },
    submit: {
      flags: {
        "brief-file": "value",
        "no-preflight": "boolean",
        force: "boolean",
        ack: "value",
        compile: "boolean",
        "no-compile": "boolean",
        "ignore-pause": "boolean",
      },
    },
    stop: { flags: { grace: "value", group: "value", parallel: "boolean" } },
    restart: { flags: START_FLAGS },
    status: { flags: { json: "boolean" } },
    logs: { flags: { tail: "value", follow: "boolean", run: "value" } },
    wake: { flags: { lane: "value", reason: "value" } },
    drain: { flags: {} },
    pause: { flags: { quiet: "boolean" } },
    resume: { flags: {} },
    disable: { flags: {} },
    enable: { flags: {} },
  },
} as const satisfies CliFamily;

// ---------------------------------------------------------------------------
// Tiny per-verb flag parsing (hangar-cmd posture: throw plain Errors)
// ---------------------------------------------------------------------------

type VerbFlagSpec = Readonly<Record<string, "value" | "boolean">>;

type VerbArgs = {
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
};

function parseVerbArgs(verb: string, argv: readonly string[], spec: VerbFlagSpec): VerbArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const kind = spec[name];
      if (kind === undefined) {
        const known = Object.keys(spec).map((k) => `--${k}`);
        throw new Error(
          `daemon ${verb}: unknown flag "${a}"${known.length > 0 ? ` (expected: ${known.join(", ")})` : ""}`,
        );
      }
      if (kind === "value") {
        const v = argv[i + 1];
        if (v === undefined) throw new Error(`daemon ${verb}: ${a} requires a value`);
        flags.set(name, v);
        i++;
      } else {
        flags.set(name, true);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

// ---------------------------------------------------------------------------
// Resolving the harness
// ---------------------------------------------------------------------------

export type ResolvedHarness = {
  readonly dir: string;
  readonly target: string;
  readonly specName: string;
};

function openRegistrySafe(opts: DaemonCommandOptions): HangarRegistry | undefined {
  try {
    return openHangarRegistry({ ...(opts.env !== undefined ? { env: opts.env } : {}) });
  } catch {
    return undefined;
  }
}

/**
 * Resolve `[<dir|hrn_id>]` to a harness. A bare verb means the CURRENT
 * DIRECTORY — the standalone-harness convention every other cwd-relative
 * verb follows — and an `hrn_` id (or a registered dir) resolves through
 * the registry so the two heads name harnesses the same way.
 */
export function resolveHarness(
  ref: string | undefined,
  opts: DaemonCommandOptions,
): ResolvedHarness {
  const cwd = opts.cwd ?? process.cwd();
  let dir: string;
  if (ref === undefined || ref === "") {
    dir = resolve(cwd);
  } else if (ref.startsWith("hrn_")) {
    const entry = openRegistrySafe(opts)?.get(ref);
    if (entry === undefined) {
      throw new Error(`no registered harness matches "${ref}" — see \`crewhaus harness list\``);
    }
    dir = entry.dir;
  } else {
    dir = resolve(cwd, ref);
  }
  const specPath = join(dir, "crewhaus.yaml");
  if (!existsSync(specPath)) {
    throw new Error(
      `${dir} is not a harness — no crewhaus.yaml here (run this from inside the harness, or pass a dir/hrn_ id)`,
    );
  }
  let header: { name?: string; target?: string } = {};
  try {
    header = readSpecHeader(readFileSync(specPath, "utf8"));
  } catch {
    header = {};
  }
  return {
    dir,
    target: header.target ?? "cli",
    specName: header.name ?? dir.split("/").filter(Boolean).at(-1) ?? dir,
  };
}

// ---------------------------------------------------------------------------
// The supervisor
// ---------------------------------------------------------------------------

/** Build a supervisor for one harness with the CLI's own seams. The plan is
 *  a closure, not a value: it is rebuilt on every start so a recompile
 *  between two starts is picked up. */
export function supervisorFor(
  harness: ResolvedHarness,
  opts: DaemonCommandOptions,
  gate: { readonly enabled: boolean; readonly force?: boolean; readonly acknowledge?: string[] },
  prep: { readonly compile?: boolean } = {},
  run: {
    readonly briefFile?: string;
    readonly apiRun?: ApiRunInput;
    readonly pauseIgnored?: boolean;
    /** For an API run: whether whoever asked for it may still start it. */
    readonly mayStart?: () => boolean;
  } = {},
  head: StartHead = "cli-direct",
  /** What a start gets ready once nothing refuses it (`SupervisorOptions.beforeSpawn`). */
  beforeSpawn?: () => Promise<void>,
): HarnessSupervisor {
  const env = opts.env ?? process.env;
  const ops = opts.ops ?? createProcessOps();
  return createHarnessSupervisor({
    harnessDir: harness.dir,
    target: harness.target,
    ops,
    // A person's start from this head: `daemon start|restart <dir>` and `daemon submit` may
    // record and activate the build on disk; a group member runs only an active build.
    admit: async ({ harnessDir, target, entry, ledgerAbsent, decideOnly }) => {
      const registryId = openRegistrySafe(opts)
        ?.list()
        .find((entry) => entry.dir === harnessDir)?.id;
      if (decideOnly) {
        // A restart asking before it stops the daemon: every refusal the start would make is
        // decided as that start decides it, writing nothing. The actor is the one the start
        // stores, resolved under the existing key; with no key yet there is none to key it.
        const read = await readDigestKey(harnessDir);
        if (read.state === "unreadable") {
          return {
            ok: false,
            message: "the harness's digest key cannot be read; nothing was started",
          };
        }
        const actor =
          read.state === "present"
            ? await storedActorFor(
                resolveHangarRoot(env),
                harnessDir,
                currentLocalIdentity(),
                read.hmac,
              )
            : "";
        return admitExplicitStart(harnessDir, target, {
          head,
          entry,
          ledgerAbsent,
          actor,
          decideOnly: true,
          ...(registryId !== undefined ? { registryId } : {}),
          ...(opts.clock !== undefined ? { now: opts.clock.now } : {}),
        });
      }
      const key = await ensureDigestKey(harnessDir);
      if (key.state !== "present") {
        return {
          ok: false,
          message: "the harness's digest key cannot be read; nothing was started",
        };
      }
      const actor = await storedActorFor(
        resolveHangarRoot(env),
        harnessDir,
        currentLocalIdentity(),
        key.hmac,
      );
      return admitExplicitStart(harnessDir, target, {
        head,
        entry,
        ledgerAbsent,
        actor,
        ...(registryId !== undefined ? { registryId } : {}),
        ...(opts.clock !== undefined ? { now: opts.clock.now } : {}),
      });
    },
    ...(run.mayStart !== undefined ? { mayStart: run.mayStart } : {}),
    ...(beforeSpawn !== undefined ? { beforeSpawn } : {}),
    clock: opts.clock ?? systemClock,
    managerVersion: cliVersion() ?? "0.0.0",
    // A person's start and stop are written down for the recovery that runs after a reboot.
    recordDesired: (desired) => recordDesired(harness.dir, desired),
    plan: () =>
      buildSpawnPlan({
        harnessDir: harness.dir,
        target: harness.target,
        processEnv: env,
        crewhausBin: resolveCrewhausBin(harness.dir),
        // Kernel-assigned; the daemon announces the real port on stdout.
        ports: { controlPort: 0 },
        // The PATH only. A token in argv is readable by every process here.
        controlTokenPath: controlTokenPath(harness.dir),
        // A crew brief, as a PATH: never in argv, and readable by the child
        // for as long as it needs it.
        ...(run.briefFile !== undefined ? { briefFile: run.briefFile } : {}),
        // A run the control API queued: its id and its input file, never its text.
        ...(run.apiRun !== undefined ? { apiRun: run.apiRun } : {}),
        // `--ignore-pause` let this start past a paused intake: the run's stamp says so.
        ...(run.pauseIgnored === true ? { pauseIgnored: true } : {}),
      }),
    // Built per start, like the plan: `.crewhaus/settings.json` is edited
    // between starts exactly as the spec is.
    prepare: () =>
      createPrepareRunner({
        harnessDir: harness.dir,
        target: harness.target,
        ops,
        // The env the SPAWN receives — a prep step patching the bundle needs
        // the same credentials the daemon will run with, which is what the
        // `run.sh` wrapper it replaces has today. The compile and the hooks of a run
        // started for the control API are told the names the run itself is told, and the
        // lease of the Home job this process is, when it is one: they run under it.
        env: stampEnv(
          mergedSpawnEnv(env, harness.dir).env as Record<string, string>,
          run.apiRun === undefined
            ? {}
            : homeSpawnEnv({}, homeLeaseOf(harness.dir, env)?.leaseRef, env),
        ),
        crewhausBin: resolveCrewhausBin(harness.dir),
        ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
        ...(prep.compile !== undefined ? { compile: prep.compile } : {}),
      }),
    ...(gate.enabled
      ? {
          gate: (gateOptions) =>
            runPreflightGate({
              harnessDir: harness.dir,
              // The env the SPAWN receives, not process.env: checking a
              // different record is how "passed preflight, died on a
              // missing key" happens.
              env: mergedSpawnEnv(env, harness.dir).env,
              ...gateOptions,
              ...(gate.force === true ? { force: true } : {}),
              ...(gate.acknowledge !== undefined ? { acknowledge: gate.acknowledge } : {}),
            }),
        }
      : {}),
  });
}

type ControlTarget = { harnessDir: string; controlPort: number | undefined };

/** The control.v1 target for a harness, from its runfile. */
export function controlTargetFor(harness: ResolvedHarness): ControlTarget {
  // `knownControlPort` because the runfile records the plan's request (0 =
  // "kernel, pick one") until the daemon announces the real number.
  return {
    harnessDir: harness.dir,
    controlPort: knownControlPort(readRunfile(harness.dir)?.controlPort),
  };
}

/**
 * Pump the run log once so the announced control port lands in the runfile,
 * then re-read it.
 *
 * The plan asks the kernel for a port (`CREWHAUS_CONTROL_PORT=0`) and the
 * daemon prints the real number on stdout; the supervisor captures that line
 * while draining the log and patches it into the runfile. A head that never
 * pumps therefore never learns the port — and `daemon start` exits long
 * before the announcement lands, so on the CLI-only path the runfile would
 * hold `0` forever and wake/drain would refuse with `no_control_port`
 * permanently. Pumping once here is what makes the terminal head reach a
 * daemon it started itself, with no console ever running.
 *
 * Only ever called against a LIVE runfile: adopting a stale one clears it,
 * and a read verb must not delete state out from under `daemon status`.
 */
function pumpForControlPort(
  harness: ResolvedHarness,
  supervisor: HarnessSupervisor,
): ControlTarget {
  supervisor.pumpNow();
  return controlTargetFor(harness);
}

/** crewhaus releases from this one on emit a control plane into daemon
 *  bundles; anything older cannot answer wake/drain however it is started. */
const CONTROL_V1_SINCE = "0.5.0";

/** Dotted numeric compare; a pre-release suffix rides with its release
 *  (`0.5.0-rc.1` already carries the control plane). */
function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] =>
    (v.split("-")[0] ?? "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * Can this harness's compiled bundle speak control.v1 at all?
 *
 * The bundle manifest's provenance stamp is the fact: `compiledWith` names
 * the release whose emitters produced it, and an UNSTAMPED bundle is one no
 * stamping crewhaus ever wrote — older than the control plane by
 * construction. Guessing instead is how an operator gets told to recompile a
 * bundle that is already current and has simply not booted far enough.
 */
function bundleSpeaksControlV1(harnessDir: string): {
  readonly speaks: boolean;
  readonly compiledWith: string | undefined;
} {
  for (const dir of ["dist", "build"]) {
    const stamp = readBundleSpecStamp(join(harnessDir, dir));
    if (stamp === undefined) continue;
    const compiledWith = stamp.compiledWith;
    if (compiledWith === undefined) return { speaks: false, compiledWith: undefined };
    return {
      speaks: compareVersions(compiledWith, CONTROL_V1_SINCE) >= 0,
      compiledWith,
    };
  }
  return { speaks: false, compiledWith: undefined };
}

/**
 * Why this harness has no control port, said precisely.
 *
 * "Recompile" is only true advice when the bundle really does predate
 * control.v1. Telling an operator to recompile a current bundle that has
 * simply not announced yet sends them down a road that changes nothing —
 * which is exactly what the single mushed sentence used to do.
 */
function noControlPortReason(harness: ResolvedHarness): string {
  const bundle = bundleSpeaksControlV1(harness.dir);
  if (bundle.speaks) {
    return "no control port recorded yet — the daemon binds one at boot and announces it on stdout; try again in a moment";
  }
  const provenance =
    bundle.compiledWith !== undefined
      ? `compiled with ${bundle.compiledWith}`
      : "the bundle carries no provenance stamp";
  return `this bundle predates crewhaus.control.v1 (${provenance}) — recompile it with \`crewhaus compile\` to enable wake/drain`;
}

/** Render a control refusal as the operator-facing line + exit code. */
function controlLines(
  result: ControlResult<unknown>,
  ok: (body: unknown) => string[],
): DaemonCommandResult {
  if (result.ok) return { lines: ok(result.body), exitCode: 0 };
  const lines = [`${result.code}: ${result.reason}`];
  if (result.retryable) lines.push("  this one is retryable — try again in a moment");
  // An expected refusal (no control port, lane not armed, draining) is a
  // FACT about the bundle, not a failure of the command.
  return { lines, exitCode: result.expected ? 0 : 1 };
}

// ---------------------------------------------------------------------------
// Direct mode: every change is a command, its receipt written first
// ---------------------------------------------------------------------------

/**
 * The control service this terminal head acts through. It writes the same command
 * receipts Home writes, into the harness's own ledger, so each head sees what the other
 * did. A re-run it starts after a crash goes through this file's own supervisor, with
 * preflight on and nothing forced.
 */
export function directControl(opts: DaemonCommandOptions): ControlService {
  const env = opts.env ?? process.env;
  return wireControl(
    {
      hangarRoot: resolveHangarRoot(env),
      ...homeAddress(resolveHangarRoot(env), opts.cwd),
      harnessDirOf: (hrn) => openRegistrySafe(opts)?.get(hrn)?.dir,
      supervisorFor: (dir) => supervisorFor(resolveHarness(dir, opts), opts, { enabled: true }),
      releaseSupervisor: (_dir, supervisor) => supervisor.close(),
      drainRequest: (dir) => async () => {
        const control = createControlClient(opts.fetch !== undefined ? { fetch: opts.fetch } : {});
        const outcome = await control.drain(controlTargetFor(resolveHarness(dir, opts)));
        if (!outcome.ok) throw new Error(outcome.reason);
      },
      identity: opts.identity ?? currentLocalIdentity(),
      now: (opts.clock ?? systemClock).now,
      probe: withOwnStartTime(opts.ops ?? createProcessOps()),
      authorizeActor: cliAuthorizeActor({
        hangarRoot: resolveHangarRoot(env),
        env,
        now: (opts.clock ?? systemClock).now,
      }),
      agreements: cliAgreementPort(resolveHangarRoot(env)),
      // A revocation settles what it left on every registered harness. `list` of a read-only
      // registry persists nothing; a list that cannot be read throws, and is no empty one.
      registeredHarnesses: () =>
        harnessesToSweep(
          openHangarRegistry({ env: { ...env, CREWHAUS_NO_REGISTRY: "1" } }).list({
            unreadable: "throw",
          }),
        ),
    },
    { mode: "direct" },
  );
}

/** Harnesses this process has recovered: once per process per harness. */
const recoveredHarnesses = new Set<string>();

/**
 * The harness as a ref: its registry row's id when it is registered, else the id its own
 * `harness.json` carries; otherwise the receipt names itself. Only reads.
 */
function targetFor(harness: ResolvedHarness, opts: DaemonCommandOptions): string | undefined {
  const id = harnessIdOf(harness.dir, opts);
  return id !== undefined ? `home/harness/${id}` : undefined;
}

/** Whether two paths name the same directory: the same resolved spelling, or the same real
 *  location (a path that can't be followed keeps its resolved spelling). */
function sameHarnessDir(a: string, b: string): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync(resolve(path));
    } catch {
      return resolve(path);
    }
  };
  return resolve(a) === resolve(b) || real(a) === real(b);
}

/**
 * A harness directory's id: the id of the registry row for this directory (by its resolved
 * spelling, else by its real location), else the one its `harness.json` carries, but only
 * when no registry row in another directory holds that id. A directory whose `harness.json`
 * names another directory's row has no id here. When the registry can't be opened there is
 * no row to compare, and the `harness.json` id stands. Only reads.
 */
export function harnessIdOf(dir: string, opts: DaemonCommandOptions): string | undefined {
  const rows = openRegistrySafe(opts)?.list();
  const entry =
    rows?.find((e) => resolve(e.dir) === resolve(dir)) ??
    rows?.find((e) => sameHarnessDir(e.dir, dir));
  if (entry !== undefined) return entry.id;
  const identity = readHarnessIdentity(dir);
  if (identity.state !== "present") return undefined;
  const id = identity.identity.id;
  if (rows?.some((e) => e.id === id && !sameHarnessDir(e.dir, dir))) return undefined;
  return id;
}

/**
 * The harness Home lists as `ref` (an `hrn_` id, or a folder; without one, the current
 * directory), from its registry row alone: nothing in the folder is asked, so it answers the
 * same when the spec, or the folder itself, is gone. `undefined` when no row matches.
 *
 * First consumers: `crewhaus repo bind|unbind`, and the GitHub access a start mints.
 */
export function listedHarness(
  ref: string | undefined,
  opts: DaemonCommandOptions,
): Pick<HangarHarnessEntry, "id" | "dir" | "archived"> | undefined {
  const rows = openRegistrySafe(opts)?.list() ?? [];
  if (ref?.startsWith("hrn_")) return rows.find((e) => e.id === ref);
  const dir = resolve(opts.cwd ?? process.cwd(), ref ?? "");
  return rows.find((e) => resolve(e.dir) === dir) ?? rows.find((e) => sameHarnessDir(e.dir, dir));
}

/** Every registered harness whose directory is there now, for a head that must find one. */
export function liveHarnessDirs(opts: DaemonCommandOptions): readonly string[] {
  return (openRegistrySafe(opts)?.list() ?? [])
    .filter((entry) => entry.missingSince === null && existsSync(entry.dir))
    .map((entry) => entry.dir);
}

type Settled = { readonly result: DaemonCommandResult; readonly settle: Settlement };

/**
 * Run a verb as a command: recover this harness's unfinished commands (once per
 * process), write the `accepted` receipt, run the verb, and settle the receipt from what
 * it did. The verb's own lines stand, followed by the receipt's id. A refusal before
 * acceptance exits through the control band (50-56); a `rejected` receipt exits 55, or
 * 38 when the harness is disabled.
 */
async function receipted(
  harness: ResolvedHarness,
  kind:
    | "controls.start"
    | "controls.restart"
    | "controls.stop"
    | "controls.drain"
    | OperatorControlKind,
  opts: DaemonCommandOptions,
  verb: (receipt: CommandReceipt) => Promise<Settled>,
  body?: Readonly<Record<string, unknown>>,
): Promise<DaemonCommandResult> {
  const control = directControl(opts);
  if (!recoveredHarnesses.has(harness.dir)) {
    recoveredHarnesses.add(harness.dir);
    try {
      await control.commands.recover({ harness: harness.dir });
    } catch {
      // Recovery is the writer's courtesy to the last crash, never a gate on this verb.
    }
  }
  const target = targetFor(harness, opts);
  const answer = await control.commands.submit(
    {
      kind,
      ...(target !== undefined ? { target } : {}),
      ledger: { harness: harness.dir },
      via: "cli",
      ...(body !== undefined ? { body } : {}),
    },
    async (receipt) => {
      const done = await verb(receipt);
      return { settle: done.settle, value: done.result };
    },
  );
  if (!answer.ok) {
    return {
      lines: [`${harness.specName}: not done — ${answer.refusal.message}`],
      exitCode: EXIT_FOR_ERROR[answer.refusal.code],
    };
  }
  const result = answer.replayed ? undefined : answer.value;
  const lines = result?.lines ?? [];
  const { id, state } = answer.receipt;
  if (state === "succeeded") return { lines: [...lines, `Done (${id})`], exitCode: 0 };
  if (state === "rejected") {
    // A disabled harness exits with the operator-state code, whatever the verb.
    const exitCode =
      answer.receipt.outcome?.code === "disabled"
        ? EXIT_FOR_ERROR.disabled
        : EXIT_FOR_REJECTED_RECEIPT;
    return { lines: [...lines, `Not done (${id})`], exitCode };
  }
  const exitCode = result === undefined || result.exitCode === 0 ? 1 : result.exitCode;
  return { lines: [...lines, `Not done (${id})`], exitCode };
}

// ---------------------------------------------------------------------------
// start / restart
// ---------------------------------------------------------------------------

/**
 * What a start says of the GitHub access it minted first: nothing when there was none to
 * mint, or it was minted. Only for the harness Home lists at this folder, by the list and
 * the Home the shell names and no file in the folder, and never for an agent's tool, since
 * refreshing access is a person's command.
 */
async function firstLeaseLines(
  harness: ResolvedHarness,
  opts: DaemonCommandOptions,
  verb: "start" | "restart",
): Promise<readonly string[]> {
  const env = opts.env ?? process.env;
  const agentTool = env[AGENT_TOOL_ENV];
  if (agentTool !== undefined && agentTool !== "") return [];
  const asked = { command: `daemon ${verb}`, cwd: opts.cwd };
  const refusal = homeRefusal(asked);
  if (refusal !== undefined) return notFromHere(harness.dir, refusal);
  const row = listedHarness(harness.dir, opts);
  if (row === undefined || row.archived !== undefined) return [];
  return mintFirstLeases({
    hangarRoot: resolveHangarRoot(env),
    harness: { id: row.id, dir: harness.dir },
    asked,
    keychain: opts.keychain,
    ...opts.github,
  });
}

/** A restart refused before it stopped anything: the daemon keeps running. */
function keptLine(name: string, reason: string): string {
  return `${name}: not restarted, it keeps running — ${reason}`;
}

async function daemonStart(
  argv: readonly string[],
  opts: DaemonCommandOptions,
  restart: boolean,
  head: StartHead = "cli-direct",
): Promise<DaemonCommandResult> {
  const verb = restart ? "restart" : "start";
  const args = parseVerbArgs(verb, argv, CLI_FAMILY.sub[verb].flags);
  if (args.flags.get("compile") === true && args.flags.get("no-compile") === true) {
    throw new Error(`daemon ${verb}: --compile and --no-compile are mutually exclusive`);
  }
  const groupFlag = args.flags.get("group");
  if (typeof groupFlag === "string") {
    if (args.positional[0] !== undefined) {
      throw new Error(`daemon ${verb}: --group and a harness argument are mutually exclusive`);
    }
    // The group's own BOOT order for start/restart. Members walk it as
    // written; a restart is a start of each member, not a stop-then-start of
    // the whole group, so the order that matters is the boot order.
    const members = resolveGroup(groupFlag, opts, verb);
    const rest = passthroughFlags(args);
    // Each member is admitted as a group start: it runs only an active build.
    return await walkGroup(members, verb, args.flags.get("parallel") === true, (member) =>
      daemonStart([member.harness.dir, ...rest], opts, restart, "group"),
    );
  }
  const harness = resolveHarness(args.positional[0], opts);
  const ackFlag = args.flags.get("ack");
  const acknowledge =
    typeof ackFlag === "string"
      ? ackFlag
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "")
      : undefined;
  return await receipted(
    harness,
    restart ? "controls.restart" : "controls.start",
    opts,
    async () => {
      let access: readonly string[] = [];
      const supervisor = supervisorFor(
        harness,
        opts,
        {
          enabled: args.flags.get("no-preflight") !== true,
          force: args.flags.get("force") === true,
          ...(acknowledge !== undefined ? { acknowledge } : {}),
        },
        // Neither flag ⇒ the harness's own `manager.autoCompile` decides, so the
        // console's Restart button and this verb agree without a flag.
        args.flags.get("compile") === true
          ? { compile: true }
          : args.flags.get("no-compile") === true
            ? { compile: false }
            : {},
        {},
        head,
        async () => {
          access = await firstLeaseLines(harness, opts, verb);
        },
      );
      try {
        // A restart from the terminal is by construction a restart of a daemon
        // THIS process did not spawn, so it has to adopt off the runfile first:
        // a supervisor with no pid stops nothing, leaves the runfile in place,
        // and then refuses its own start with "already running".
        if (restart) await supervisor.adopt();
        const result = restart ? await supervisor.restart() : await supervisor.start();
        const settle = settleStart(result);
        if (result.ok) {
          const plan = supervisor.snapshot();
          return {
            settle,
            result: {
              lines: [
                `${harness.specName}: ${restart ? "restarted" : "started"} ${result.runId}${
                  result.pid !== undefined ? ` (pid ${result.pid})` : ""
                }`,
                // An operator who asked for a recompile is told it happened —
                // "nothing recompiled and nobody said so" is the failure this
                // whole path exists to end.
                ...(result.prepared ?? []).map((note) => `  ${note}`),
                ...access,
                `  class ${runClassFor(harness.target)} · state ${plan.state}`,
                `  logs: crewhaus daemon logs ${harness.dir} --run ${result.runId}`,
              ],
              exitCode: 0,
            },
          };
        }
        switch (result.reason) {
          case "disabled":
            return {
              settle,
              result: {
                lines: [
                  result.kept === true
                    ? keptLine(harness.specName, result.message)
                    : `${harness.specName}: ${result.message}`,
                ],
                exitCode: EXIT_FOR_ERROR.disabled,
              },
            };
          case "already-running":
            return {
              settle,
              result: {
                lines: [
                  `${harness.specName}: already running${
                    result.runfile !== undefined
                      ? ` (pid ${result.runfile.pid}, run ${result.runfile.runId})`
                      : ""
                  } — the runfile is the lock`,
                ],
                exitCode: EXIT_FOR_REJECTED_RECEIPT,
              },
            };
          case "preflight-blocked":
            return {
              settle,
              result: {
                lines: [
                  ...(result.kept === true
                    ? [
                        keptLine(
                          harness.specName,
                          `preflight refused: ${result.gate.refused.map((i) => i.message).join("; ")}`,
                        ),
                      ]
                    : []),
                  ...formatGateRefusal(result.gate),
                  "",
                  "  re-run with --force to wave through the forceable items,",
                  "  or --ack <id,id> to wave specific ones through by id.",
                ],
                exitCode: EXIT_FOR_REJECTED_RECEIPT,
              },
            };
          case "prepare-refused":
            return {
              settle,
              result: {
                lines: [`${harness.specName}:`, ...formatPrepareRefusal(result.refusal)],
                exitCode: EXIT_FOR_REJECTED_RECEIPT,
              },
            };
          case "build-not-active":
            return {
              settle,
              result: {
                lines: [
                  result.kept === true
                    ? keptLine(harness.specName, result.message)
                    : `${harness.specName}: ${result.message}`,
                ],
                exitCode: EXIT_FOR_REJECTED_RECEIPT,
              },
            };
          case "plan-failed":
            return {
              settle,
              result:
                result.kept === true
                  ? {
                      lines: [keptLine(harness.specName, result.error.message)],
                      exitCode: EXIT_FOR_REJECTED_RECEIPT,
                    }
                  : { lines: [`${harness.specName}: ${result.error.message}`], exitCode: 1 },
            };
        }
      } finally {
        supervisor.close();
      }
    },
  );
}

// ---------------------------------------------------------------------------
// --group — the whole fleet, in dependency order
// ---------------------------------------------------------------------------

/**
 * A group member and what a lifecycle verb should do with it.
 *
 * Fleets have dependency order: a secretary whose A2A door every other spec
 * mounts has to be up first, the archivist that owns the shared wiki space
 * second, the chief that supervises the rest last — and stops go the other
 * way. Before this that was N terminal commands or N console clicks in an
 * order the operator had to remember, with nothing recording it.
 */
type GroupMember = {
  readonly harness: ResolvedHarness;
  readonly entryId: string;
  /** Why this member is skipped, when it is. */
  readonly skip?: string;
};

/**
 * Resolve a group to its members in BOOT order, each already classified.
 *
 * Interactive and one-shot members are SKIPPED WITH A NOTE rather than
 * failed: a fleet legitimately contains a `cli` shape and a crew, and
 * neither has a daemon to start — but silently dropping them from a
 * `--group` walk would leave an operator believing the group is up when a
 * third of it was never considered.
 */
function resolveGroup(
  name: string,
  opts: DaemonCommandOptions,
  verb: "start" | "restart" | "stop",
): readonly GroupMember[] {
  const registry = openRegistrySafe(opts);
  if (registry === undefined) {
    throw new Error(
      "daemon --group: no registry available (CREWHAUS_NO_REGISTRY, or an unreadable registry root) — --group resolves membership through it",
    );
  }
  const entries = registry.groupMembers(name);
  if (entries.length === 0) {
    const known = registry
      .listGroups()
      .map((g) => g.name)
      .join(", ");
    throw new Error(
      `daemon --group: group "${name}" has no members${known !== "" ? ` (known groups: ${known})` : ""} — add some with \`crewhaus harness group ${name} --add <dir> --member-order <n>\``,
    );
  }
  const adoptionSince = registry.adoptionSince();
  return entries.map((entry): GroupMember => {
    // A group start runs only the harnesses adopted on this machine; a stop reaches all.
    if (verb !== "stop" && !isAdopted(entry, adoptionSince)) {
      return {
        harness: { dir: entry.dir, target: entry.target, specName: entry.specName },
        entryId: entry.id,
        skip: `not adopted on this machine — crewhaus harness adopt ${entry.id}`,
      };
    }
    // A vanished directory is reported, never silently walked past: it is
    // the difference between "the fleet is up" and "the fleet is up except
    // the one whose checkout someone moved".
    if (entry.missingSince !== null || !existsSync(entry.dir)) {
      return {
        harness: { dir: entry.dir, target: entry.target, specName: entry.specName },
        entryId: entry.id,
        skip: `directory is missing (since ${entry.missingSince ?? "now"}) — relocate or remove it`,
      };
    }
    let harness: ResolvedHarness;
    try {
      harness = resolveHarness(entry.dir, opts);
    } catch (err) {
      return {
        harness: { dir: entry.dir, target: entry.target, specName: entry.specName },
        entryId: entry.id,
        skip: err instanceof Error ? err.message : String(err),
      };
    }
    const runClass = runClassFor(harness.target);
    if (runClass !== "daemon" && runClass !== "worker") {
      return {
        harness,
        entryId: entry.id,
        skip: `${harness.target} is the ${runClass} class — it has no daemon to start${
          readsBriefOnStdin(harness.target) ? " (use `crewhaus daemon submit --brief-file`)" : ""
        }`,
      };
    }
    return { harness, entryId: entry.id };
  });
}

/**
 * The flags to re-issue against each member of a group, rebuilt from the
 * PARSED arguments rather than by filtering the raw argv.
 *
 * Filtering strings would drop the wrong token the moment a flag's VALUE
 * happened to equal the group name (`--group ops --ack ops`), which is the
 * kind of bug that shows up once, in production, on someone else's fleet.
 */
function passthroughFlags(args: VerbArgs): string[] {
  const out: string[] = [];
  for (const [name, value] of args.flags) {
    if (name === "group" || name === "parallel") continue;
    if (value === true) out.push(`--${name}`);
    else out.push(`--${name}`, value);
  }
  return out;
}

/** One member's outcome inside a group walk. */
type MemberOutcome = {
  readonly member: GroupMember;
  readonly lines: readonly string[];
  readonly exitCode: number;
  readonly skipped: boolean;
};

/**
 * Walk a group through one lifecycle verb.
 *
 * Two rules the issue asks for, and both matter:
 *
 *   - **keep going past individual refusals.** A member that will not start
 *     must not strand the six behind it — an operator brings up what can
 *     come up and fixes the one that cannot;
 *   - **a non-zero exit if ANY member failed**, so a shell script that
 *     brings a fleet up still fails loudly.
 *
 * `--parallel` is opt-in and exists for the groups where order genuinely
 * does not matter; it cannot be the default, because the ordering is the
 * entire point of the feature.
 */
async function walkGroup(
  members: readonly GroupMember[],
  verb: "start" | "stop" | "restart",
  parallel: boolean,
  run: (member: GroupMember) => Promise<DaemonCommandResult>,
): Promise<DaemonCommandResult> {
  const runnable = members.filter((m) => m.skip === undefined);
  const skipped = members.filter((m) => m.skip !== undefined);
  const one = async (member: GroupMember): Promise<MemberOutcome> => {
    try {
      const result = await run(member);
      return { member, lines: result.lines, exitCode: result.exitCode, skipped: false };
    } catch (err) {
      // A thrown argument/resolution error is THIS member's failure, not the
      // walk's: the remaining members still get their turn.
      return {
        member,
        lines: [`${member.harness.specName}: ${err instanceof Error ? err.message : String(err)}`],
        exitCode: 1,
        skipped: false,
      };
    }
  };

  let outcomes: MemberOutcome[];
  if (parallel) {
    outcomes = await Promise.all(runnable.map(one));
  } else {
    outcomes = [];
    for (const member of runnable) outcomes.push(await one(member));
  }

  const lines: string[] = [];
  for (const outcome of outcomes) lines.push(...outcome.lines);
  for (const member of skipped) {
    lines.push(`${member.harness.specName}: skipped — ${member.skip}`);
  }

  const failed = outcomes.filter((o) => o.exitCode !== 0);
  lines.push("");
  lines.push(
    `${verb} ${runnable.length} member(s)${parallel ? " in parallel" : ""}: ${
      outcomes.length - failed.length
    } ok, ${failed.length} failed${skipped.length > 0 ? `, ${skipped.length} skipped` : ""}`,
  );
  if (failed.length > 0) {
    lines.push(`  failed: ${failed.map((o) => o.member.harness.specName).join(", ")}`);
  }
  return { lines, exitCode: failed.length > 0 ? 1 : 0 };
}

// ---------------------------------------------------------------------------
// submit — one crew pipeline, with a brief
// ---------------------------------------------------------------------------

/**
 * `crewhaus daemon submit <dir> --brief-file brief.md`
 *
 * The supervised path for the shapes whose INPUT is a document. Crew is the
 * motivating one: its compiled bundle reads a brief on stdin and exits 2
 * without one, so `daemon start` — which spawns detached with no stdin —
 * could only ever produce an instant exit, and 2 is not in the terminal
 * code set, so the supervisor walked the backoff ladder into
 * `crash-looping`. A crew harness was effectively unsupervisable, and the
 * remedy in every fleet README was "do not daemon start this one".
 *
 * A submit is a JOB, not a daemon: one run, tracked in the same run ledger
 * with the same scrubbed log capture, and NEVER restarted. That is what
 * matches how crews are actually used — on demand, per piece.
 */
async function daemonSubmit(
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const args = parseVerbArgs("submit", argv, CLI_FAMILY.sub.submit.flags);
  const harness = resolveHarness(args.positional[0], opts);
  // A submitted run is work with no one at the keyboard: paused or disabled, it does not run.
  // Only a person lifts the pause for one run, as at the CLI's other entry points.
  const mayIgnore = mayIgnorePause(opts.env ?? process.env);
  const ignorePause = mayIgnore && args.flags.get("ignore-pause") === true;
  const runnable = assertRunnable(harness.dir, { mode: "run", ignorePause });
  if (!runnable.ok) {
    return {
      lines: [
        entryRefusalLine(
          harness.specName,
          runnable.reason,
          harness.dir,
          mayIgnore,
          runnable.renewsAt,
          runnable.timezone,
        ),
      ],
      exitCode: EXIT_FOR_ERROR[runnable.exitName],
    };
  }
  if (!readsBriefOnStdin(harness.target)) {
    // Only the brief-taking shapes have an input document. Saying which verb
    // this harness DOES take is more useful than "unsupported".
    throw new Error(
      `daemon submit: ${harness.specName} is a ${harness.target} harness, whose input is not a brief on stdin — use \`crewhaus daemon start\` (class ${runClassFor(harness.target)})`,
    );
  }
  const briefFlag = args.flags.get("brief-file");
  if (typeof briefFlag !== "string") {
    throw new Error(
      "daemon submit: --brief-file <path> is required — the brief is the run's input",
    );
  }
  // Resolved against the CALLER's cwd, not the harness: an operator submits
  // a brief they are looking at, which is rarely inside the harness.
  const briefFile = resolve(opts.cwd ?? process.cwd(), briefFlag);
  if (!existsSync(briefFile)) {
    throw new Error(`daemon submit: no brief at ${briefFile}`);
  }
  if (statSync(briefFile).size === 0) {
    // The bundle would exit 2 on an empty brief exactly as it does on none;
    // saying so here is one round trip shorter than reading the log.
    throw new Error(`daemon submit: ${briefFile} is empty — a crew brief must have content`);
  }
  const ackFlag = args.flags.get("ack");
  const supervisor = supervisorFor(
    harness,
    opts,
    {
      enabled: args.flags.get("no-preflight") !== true,
      force: args.flags.get("force") === true,
      ...(typeof ackFlag === "string"
        ? {
            acknowledge: ackFlag
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s !== ""),
          }
        : {}),
    },
    args.flags.get("compile") === true
      ? { compile: true }
      : args.flags.get("no-compile") === true
        ? { compile: false }
        : {},
    { briefFile, ...(runnable.pauseIgnored === true ? { pauseIgnored: true } : {}) },
  );
  try {
    const result = await supervisor.start();
    if (result.ok) {
      return {
        lines: [
          ...(runnable.pauseIgnored === true ? [IGNORE_PAUSE_NOTICE] : []),
          `${harness.specName}: submitted ${result.runId}${
            result.pid !== undefined ? ` (pid ${result.pid})` : ""
          }`,
          ...(result.prepared ?? []).map((note) => `  ${note}`),
          `  brief: ${briefFile}`,
          `  class ${runClassFor(harness.target)} — one run, never restarted`,
          `  logs: crewhaus daemon logs ${harness.dir} --run ${result.runId}`,
        ],
        exitCode: 0,
      };
    }
    switch (result.reason) {
      case "disabled":
        return {
          lines: [`${harness.specName}: ${result.message}`],
          exitCode: EXIT_FOR_ERROR.disabled,
        };
      case "already-running":
        return {
          lines: [`${harness.specName}: a run is already in flight for this harness`],
          exitCode: 1,
        };
      case "preflight-blocked":
        return {
          lines: [
            ...formatGateRefusal(result.gate),
            "",
            "  re-run with --force to wave through the forceable items,",
            "  or --ack <id,id> to wave specific ones through by id.",
          ],
          exitCode: 1,
        };
      case "prepare-refused":
        return {
          lines: [`${harness.specName}:`, ...formatPrepareRefusal(result.refusal)],
          exitCode: 1,
        };
      case "build-not-active":
        return { lines: [`${harness.specName}: ${result.message}`], exitCode: 1 };
      case "plan-failed":
        return { lines: [`${harness.specName}: ${result.error.message}`], exitCode: 1 };
    }
  } finally {
    supervisor.close();
  }
}

// ---------------------------------------------------------------------------
// stop / drain
// ---------------------------------------------------------------------------

async function daemonStop(
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const args = parseVerbArgs("stop", argv, CLI_FAMILY.sub.stop.flags);
  const groupFlag = args.flags.get("group");
  if (typeof groupFlag === "string") {
    if (args.positional[0] !== undefined) {
      throw new Error("daemon stop: --group and a harness argument are mutually exclusive");
    }
    // REVERSED. A fleet boots dependencies-first, so it stops
    // dependents-first: stopping the secretary while the six specs that
    // mount its A2A door are still live is how a clean shutdown turns into
    // six connection errors.
    const members = [...resolveGroup(groupFlag, opts, "stop")].reverse();
    const rest = passthroughFlags(args);
    return await walkGroup(members, "stop", args.flags.get("parallel") === true, (member) =>
      daemonStop([member.harness.dir, ...rest], opts),
    );
  }
  const harness = resolveHarness(args.positional[0], opts);
  // Checked before the command is written: a refused argument writes nothing.
  const graceFlag = args.flags.get("grace");
  const graceMs = typeof graceFlag === "string" ? Number(graceFlag) : undefined;
  if (graceMs !== undefined && (!Number.isFinite(graceMs) || graceMs < 0)) {
    throw new Error("daemon stop: --grace must be a non-negative number of ms");
  }
  return await receipted(harness, "controls.stop", opts, async () => {
    const supervisor = supervisorFor(harness, opts, { enabled: false });
    try {
      // Adopt first: a daemon this process did not spawn is exactly the case
      // `stop` exists for, and without adoption there is no pid to signal.
      const adopted = await supervisor.adopt();
      if (adopted === "none" || adopted === "lost") {
        // A person who stops a harness that is not running means it to stay stopped.
        const desired = await desiredStopped(harness);
        const nothingToStop = settleStop({ stopped: false, forced: false, desired });
        return adopted === "none"
          ? {
              settle: nothingToStop,
              result: { lines: [`${harness.specName}: not running (no runfile)`], exitCode: 0 },
            }
          : {
              settle: nothingToStop,
              result: {
                lines: [
                  `${harness.specName}: the recorded daemon is gone — the stale runfile was cleared`,
                ],
                exitCode: 0,
              },
            };
      }
      const result = await supervisor.stop(graceMs !== undefined ? { graceMs } : {});
      if (!result.stopped) {
        // A live daemon holds the runfile that this supervisor never adopted,
        // so nothing was signalled. Reporting "stopped" here would walk an
        // operator away from a channel bot that is still answering.
        return {
          settle: settleStop(result),
          result: {
            lines: [
              `${harness.specName}: NOT stopped — a live daemon${
                result.runfile !== undefined ? ` (pid ${result.runfile.pid})` : ""
              } holds the runfile but was not adopted; nothing was signalled`,
            ],
            exitCode: 1,
          },
        };
      }
      return {
        settle: settleStop(result),
        result: {
          lines: [
            `${harness.specName}: stopped${result.forced ? " (SIGKILL — it ignored SIGTERM)" : ""}`,
          ],
          exitCode: 0,
        },
      };
    } finally {
      supervisor.close();
    }
  });
}

async function daemonDrain(
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const args = parseVerbArgs("drain", argv, CLI_FAMILY.sub.drain.flags);
  const harness = resolveHarness(args.positional[0], opts);
  return await receipted(harness, "controls.drain", opts, () => drainOnce(harness, opts));
}

async function drainOnce(harness: ResolvedHarness, opts: DaemonCommandOptions): Promise<Settled> {
  const control = createControlClient(opts.fetch !== undefined ? { fetch: opts.fetch } : {});
  const supervisor = supervisorFor(harness, opts, { enabled: false });
  try {
    const adopted = await supervisor.adopt();
    if (adopted !== "adopted") {
      // A person who drains a harness that is not running means it to stay stopped.
      const desired = await desiredStopped(harness);
      return {
        settle: settleStop({ stopped: false, forced: false, desired }),
        result: { lines: [`${harness.specName}: not running`], exitCode: 0 },
      };
    }
    // Adopting attaches the pump; draining it once is what turns the
    // daemon's stdout announcement into a control port we can dial. Without
    // it the graceful drain this verb exists for silently degrades to
    // SIGTERM against a daemon that was listening the whole time.
    const target = pumpForControlPort(harness, supervisor);
    let outcome: ControlResult<unknown> | undefined;
    const result = await supervisor.drain(async () => {
      outcome = await control.drain(target);
      if (!outcome.ok) throw new Error(outcome.reason);
    });
    if (!result.stopped) {
      return {
        settle: settleStop(result),
        result: {
          lines: [
            `${harness.specName}: NOT drained — a live daemon${
              result.runfile !== undefined ? ` (pid ${result.runfile.pid})` : ""
            } holds the runfile but was not adopted; nothing was signalled`,
          ],
          exitCode: 1,
        },
      };
    }
    const viaSignal = outcome === undefined || !outcome.ok;
    const lines = [
      `${harness.specName}: ${viaSignal ? "stopped (SIGTERM)" : "drained"}${
        result.forced ? " — forced" : ""
      }`,
    ];
    if (viaSignal && outcome !== undefined && !outcome.ok) {
      // Honest about the degradation: this was not a graceful drain — and
      // precise about WHY, because "no control port" has two very different
      // remedies and only one of them is a recompile.
      lines.push(
        `  control.v1 unavailable (${outcome.code}): ${
          outcome.code === "no_control_port" ? noControlPortReason(harness) : outcome.reason
        }`,
      );
    }
    return { settle: settleStop(result), result: { lines, exitCode: 0 } };
  } finally {
    supervisor.close();
  }
}

/** Record that the harness should stay stopped, for a stop or drain that found no daemon. */
async function desiredStopped(harness: ResolvedHarness): Promise<"recorded" | "not-recorded"> {
  const written = await recordDesired(harness.dir, "stopped");
  return written.ok ? "recorded" : "not-recorded";
}

// ---------------------------------------------------------------------------
// pause / resume / disable / enable
// ---------------------------------------------------------------------------

/**
 * `crewhaus daemon pause|resume|disable|enable`: write the harness's operator record as a
 * command, then ask a running daemon to read it now. The line says what the daemon made
 * of it: confirmed, within a second, when it starts, or not enforced by an older build.
 */
async function daemonOperator(
  verb: "pause" | "resume" | "disable" | "enable",
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const args = parseVerbArgs(verb, argv, CLI_FAMILY.sub[verb].flags);
  const harness = resolveHarness(args.positional[0], opts);
  const kind: OperatorControlKind = `controls.${verb}`;
  const quiet = verb === "pause" && args.flags.get("quiet") === true;
  const control = createControlClient(opts.fetch !== undefined ? { fetch: opts.fetch } : {});
  const ops = opts.ops ?? createProcessOps();
  return await receipted(
    harness,
    kind,
    opts,
    async (receipt) => {
      // A daemon this terminal started announces its control port on stdout: pump once so
      // the port reaches the runfile, as `wake` does.
      const runfile = readRunfile(harness.dir);
      if (runfile !== undefined && knownControlPort(runfile.controlPort) === undefined) {
        const supervisor = supervisorFor(harness, opts, { enabled: false });
        try {
          if ((await supervisor.adopt()) === "adopted") supervisor.pumpNow();
        } finally {
          supervisor.close();
        }
      }
      const done = await applyOperatorControl(
        {
          receipt,
          harnessDir: harness.dir,
          now: (opts.clock ?? systemClock).now,
          probe: ops,
        },
        { kind, quiet, reload: (target) => control.reload(target) },
      );
      return {
        settle: done.settle,
        result: {
          lines: [`${harness.specName}: ${done.line}`],
          exitCode: done.settle.state === "succeeded" ? 0 : EXIT_FOR_ERROR.unavailable,
        },
      };
    },
    verb === "pause" ? { quiet } : undefined,
  );
}

// ---------------------------------------------------------------------------
// wake
// ---------------------------------------------------------------------------

async function daemonWake(
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const args = parseVerbArgs("wake", argv, CLI_FAMILY.sub.wake.flags);
  const harness = resolveHarness(args.positional[0], opts);
  const laneFlag = args.flags.get("lane");
  if (typeof laneFlag !== "string" || !isControlLane(laneFlag)) {
    throw new Error("daemon wake: --lane must be heartbeat, schedule or schedule:<name>");
  }
  const lane: ControlLane = laneFlag;
  const reasonFlag = args.flags.get("reason");
  const control = createControlClient(opts.fetch !== undefined ? { fetch: opts.fetch } : {});

  // Adopt + pump before giving up. The port is announced on the daemon's
  // stdout and only ever reaches the runfile through the log pump, so a head
  // that starts a daemon and exits can never see it without this — which is
  // what made `wake` refuse `no_control_port` FOREVER on the CLI-only path.
  let target = controlTargetFor(harness);
  if (target.controlPort === undefined) {
    const supervisor = supervisorFor(harness, opts, { enabled: false });
    try {
      const adopted = await supervisor.adopt();
      if (adopted === "none") {
        return { lines: [`${harness.specName}: not running (no runfile)`], exitCode: 0 };
      }
      if (adopted === "lost") {
        return {
          lines: [
            `${harness.specName}: the recorded daemon is gone — the stale runfile was cleared`,
          ],
          exitCode: 0,
        };
      }
      target = pumpForControlPort(harness, supervisor);
    } finally {
      supervisor.close();
    }
  }
  if (target.controlPort === undefined) {
    // Still nothing: say which of the two causes it is, because one is
    // "wait a moment" and the other is "recompile".
    return { lines: [`no_control_port: ${noControlPortReason(harness)}`], exitCode: 0 };
  }

  const result = await control.wake(target, {
    lane,
    ...(typeof reasonFlag === "string" ? { reason: reasonFlag } : {}),
    by: "crewhaus daemon wake",
  });
  return controlLines(result, (body) => {
    const wake = body as { sessionId?: string };
    return [
      `${harness.specName}: ${lane} tick accepted${
        wake.sessionId !== undefined ? ` (session ${wake.sessionId})` : ""
      }`,
      "  the tick runs down the daemon's OWN timer path — the same code the schedule fires",
    ];
  });
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

/**
 * Where this harness runs, in sentences: its run class, Home's installed service, the
 * operator's last word, whether its deployment starts on its own, and this computer's
 * facts, probed now (the status verb is asked for them).
 */
function availabilityFor(
  harness: ResolvedHarness,
  runClass: string,
  opts: DaemonCommandOptions,
): AvailabilityStatement[] {
  const env = opts.env ?? process.env;
  let user: string | undefined;
  try {
    user = userInfo().username;
  } catch {
    user = env["USER"];
  }
  const facts = (opts.hostFacts ?? (() => readHostFacts(user !== undefined ? { user } : {})))();
  const operator = readOperatorRecord(harness.dir);
  const deployments = readDeployments(harness.dir);
  const desired =
    operator.state === "present" &&
    (operator.record.desired === "running" || operator.record.desired === "stopped")
      ? operator.record.desired
      : undefined;
  const autostart =
    deployments.state === "present" && deployments.active !== undefined
      ? deployments.active["autostart"] === true
      : undefined;
  const unit = residentState({
    platform: facts.platform,
    homedir: env["HOME"] ?? homedir(),
  }).state;
  return availabilityOf({
    runClass,
    harness: /^[\w./~:-]+$/.test(harness.dir)
      ? harness.dir
      : `'${harness.dir.replaceAll("'", "'\\''")}'`,
    resident: unit,
    ...(desired !== undefined ? { desired } : {}),
    ...(autostart !== undefined ? { autostart } : {}),
    platform: facts.platform,
    host: {
      platform: facts.platform,
      ...(facts.sleeps !== undefined ? { sleeps: facts.sleeps } : {}),
      ...(facts.suspendEnabled !== undefined ? { suspendEnabled: facts.suspendEnabled } : {}),
      ...(facts.lingering !== undefined ? { lingering: facts.lingering } : {}),
      resumeGaps: 0,
      checkedAt: new Date((opts.clock?.now ?? Date.now)()).toISOString(),
    },
    ...(user !== undefined ? { user } : {}),
  });
}

async function daemonStatus(
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const args = parseVerbArgs("status", argv, CLI_FAMILY.sub.status.flags);
  const harness = resolveHarness(args.positional[0], opts);
  const ops = opts.ops ?? createProcessOps();
  const runfile = readRunfile(harness.dir);
  const aliveness = runfile === undefined ? false : ops.isAlive(runfile.pid);
  // A status verb reports what it observed. `undefined` means the probe did
  // not answer, which is neither "running" nor "not running" — see the note
  // on ProcessOps.isAlive.
  const alive = aliveness === true;
  const alivenessUnknown = aliveness === undefined;
  const runs = recentRuns(harness.dir, 5).reverse();
  const runClass = runClassFor(harness.target);
  let controlPort = knownControlPort(runfile?.controlPort);
  // Same pump wake/drain do, so the three verbs agree about the port — but
  // only against a LIVE runfile: adopting a stale one clears it, and a read
  // verb must not delete the very record it is about to report.
  if (controlPort === undefined && alive) {
    const supervisor = supervisorFor(harness, opts, { enabled: false });
    try {
      if ((await supervisor.adopt()) === "adopted") {
        controlPort = pumpForControlPort(harness, supervisor).controlPort;
      }
    } finally {
      supervisor.close();
    }
  }

  let plan: string | undefined;
  let planError: string | undefined;
  try {
    plan = cliTwin(
      buildSpawnPlan({
        harnessDir: harness.dir,
        target: harness.target,
        processEnv: opts.env ?? process.env,
        crewhausBin: resolveCrewhausBin(harness.dir),
        ports: { controlPort: 0 },
        controlTokenPath: controlTokenPath(harness.dir),
      }),
    );
  } catch (err) {
    planError = err instanceof Error ? err.message : String(err);
  }
  // The chain is reported whether or not a plan could be built: "which env
  // files does this daemon read" is exactly the question an operator has
  // when a key resolves from a shared fleet file rather than a local one,
  // and a harness with no bundle yet still answers it.
  const envChain = loadEnvChain(harness.dir, { nodeEnv: (opts.env ?? process.env)["NODE_ENV"] });
  const settings = readManagerSettings(harness.dir);
  const hookRuns = readHookRunLog(harness.dir);
  const freshness = bundleStaleness(harness.dir, harness.target);
  const pins = await registryPinFreshness(harness);
  const availability = availabilityFor(harness, runClass, opts);

  if (args.flags.get("json") === true) {
    return {
      lines: jsonOut({
        specName: harness.specName,
        dir: harness.dir,
        target: harness.target,
        runClass,
        running: alive,
        runfile: runfile ?? null,
        controlPort: controlPort ?? null,
        recentRuns: runs,
        envFiles: envChain.refs,
        bundle: freshness,
        pins: pins ?? null,
        prep: {
          autoCompile: settings.autoCompile,
          hooks: Object.fromEntries(
            MANAGER_HOOK_NAMES.filter((name) => settings.hooks[name] !== undefined).map((name) => [
              name,
              {
                declaredAs: settings.hooks[name]?.declaredAs ?? "",
                lastRun: hookRuns[name] ?? null,
              },
            ]),
          ),
        },
        plan: plan ?? null,
        planError: planError ?? null,
        availability,
      }).split("\n"),
      exitCode: 0,
    };
  }

  const lines: string[] = [];
  if (runfile === undefined) {
    lines.push(`${harness.specName}: not running (no runfile) · class ${runClass}`);
  } else if (alivenessUnknown) {
    lines.push(
      `${harness.specName}: pid ${runfile.pid} — could not determine whether it is running · run ${runfile.runId} · since ${runfile.startedAt}`,
    );
  } else if (alive) {
    lines.push(
      `${harness.specName}: running · pid ${runfile.pid} · run ${runfile.runId} · since ${runfile.startedAt}`,
    );
    lines.push(
      controlPort !== undefined
        ? `  control: crewhaus.control.v1 on 127.0.0.1:${controlPort}`
        : `  control: none recorded — ${noControlPortReason(harness)}`,
    );
  } else {
    // A runfile whose pid is gone: the record of a daemon that died while
    // nothing was watching. Reported, not silently swallowed.
    lines.push(
      `${harness.specName}: NOT running, but a runfile remains (pid ${runfile.pid} is gone) — the next start clears it`,
    );
  }
  if (runs.length > 0) {
    lines.push("  recent runs:");
    for (const run of runs) {
      lines.push(
        `    ${run.runId}  ${run.kind}  ${run.startedAt}${
          run.endedAt !== undefined
            ? ` → ${run.endedAt}${run.exitCode !== undefined ? ` (exit ${run.exitCode})` : ""}`
            : " (open)"
        }${run.forced === true ? " [forced]" : ""}`,
      );
    }
  }
  lines.push(...envChainLines(envChain.refs));
  lines.push(...prepLines(settings, hookRuns, freshness));
  lines.push(...pinLines(pins, alive));
  lines.push(planError !== undefined ? `  plan: ${planError}` : `  would run: ${plan}`);
  lines.push("  where it runs:");
  for (const statement of availability) {
    lines.push(`    ${statement.text}${statement.verb !== null ? ` (${statement.verb})` : ""}`);
  }
  return { lines, exitCode: 0 };
}

// ---------------------------------------------------------------------------
// pin freshness (0.6.0 §9.4 — the "restart-to-serve-pin" signal)
// ---------------------------------------------------------------------------

/** One registry pin compared against the bundle this daemon serves. */
export type PinFreshness = {
  readonly env: string;
  readonly version: string;
  /**
   * `served`: the running bundle was compiled from exactly the pinned spec
   * text (spec-hash stamp match). `not-served`: the pin names a different
   * spec — the daemon keeps serving its own bundle until someone recompiles
   * and restarts. `unstamped`: the bundle carries no spec-hash stamp (compiled
   * by an older crewhaus, or no bundle yet), so nothing can be compared.
   * `unreadable`: the pinned version is missing from the registry on disk.
   */
  readonly state: "served" | "not-served" | "unstamped" | "unreadable";
  readonly detail: string;
};

export type PinFreshnessReport = {
  /** The harness-local registry consulted. */
  readonly registryDir: string;
  readonly entries: readonly PinFreshness[];
};

/**
 * Nothing propagates a registry pin to a running daemon: a local daemon
 * serves the harness directory's own bundle, and `.crewhaus/deployments.json`
 * has no writer. So `status` names the gap instead of hiding it — for every
 * env pinned in `<harness>/.crewhaus/specs/<name>/manifest.json`, hash the
 * pinned spec text and compare it with the running bundle's spec-hash stamp
 * (the compile path writes `hashSpecSource(crewhaus.yaml)` into the bundle
 * manifest; the two sides are different types, so this IS the comparison).
 * `undefined` when the harness keeps no registry or pins nothing — the
 * common case, which must add no output.
 */
export async function registryPinFreshness(
  harness: ResolvedHarness,
): Promise<PinFreshnessReport | undefined> {
  const registryDir = join(harness.dir, ".crewhaus", "specs");
  if (!existsSync(join(registryDir, harness.specName, "manifest.json"))) return undefined;
  const registry = createFileBackedRegistry({ rootDir: registryDir });
  let manifest: Awaited<ReturnType<typeof registry.manifest>>;
  try {
    manifest = await registry.manifest(harness.specName);
  } catch {
    return undefined;
  }
  const pinned = Object.entries(manifest.pins).sort(([a], [b]) => a.localeCompare(b));
  if (pinned.length === 0) return undefined;
  const bundle = resolveBundle(harness.dir, harness.target);
  const stamp = bundle === undefined ? undefined : readBundleSpecStamp(bundle.bundleDir);
  const entries: PinFreshness[] = [];
  for (const [env, version] of pinned) {
    let yaml: string;
    try {
      yaml = await registry.get(harness.specName, version);
    } catch {
      entries.push({
        env,
        version,
        state: "unreadable",
        detail: `pinned version ${version} is not in the registry on disk`,
      });
      continue;
    }
    if (stamp === undefined) {
      entries.push({
        env,
        version,
        state: "unstamped",
        detail:
          bundle === undefined
            ? "no compiled bundle to compare against"
            : "the bundle carries no spec-hash stamp (compiled by an older crewhaus) — recompile to compare",
      });
      continue;
    }
    const matches = hashSpecSource(yaml) === stamp.specHash;
    entries.push({
      env,
      version,
      state: matches ? "served" : "not-served",
      detail: matches
        ? "the running bundle was compiled from this pinned spec"
        : "the bundle this daemon serves was compiled from a DIFFERENT spec than the pin",
    });
  }
  return { registryDir, entries };
}

/**
 * Render the pin report under the prep block. A pin that is not served is
 * the actionable line: a pin flip (canary promote, `crewhaus spec pin`) ends
 * at the registry, and only a recompile + restart makes the daemon serve it.
 */
function pinLines(report: PinFreshnessReport | undefined, running: boolean): string[] {
  if (report === undefined) return [];
  const lines = [`  pins (${report.registryDir}):`];
  for (const p of report.entries) {
    switch (p.state) {
      case "served":
        lines.push(
          `    ${p.env} → ${p.version} · served by the ${running ? "running" : "compiled"} bundle`,
        );
        break;
      case "not-served":
        lines.push(
          `    ${p.env} → ${p.version} · NOT served — ${p.detail}; restart-to-serve-pin: \`crewhaus spec get <name> ${p.version} > crewhaus.yaml && crewhaus compile crewhaus.yaml && crewhaus daemon restart\``,
        );
        break;
      case "unstamped":
      case "unreadable":
        lines.push(`    ${p.env} → ${p.version} · cannot compare — ${p.detail}`);
        break;
    }
  }
  return lines;
}

/**
 * The prep contract, as `status` reports it: whether a start would
 * recompile, which hooks exist, and when each last ran.
 *
 * A hook that exists but has never fired is the state worth naming — that is
 * a harness whose operator believes prep is happening and whose daemon has
 * never had it. A hook whose recorded run names a DIFFERENT declaration than
 * the current one is named too: the record is of the command that ran, not
 * of the command that would run now.
 */
function prepLines(
  settings: ReturnType<typeof readManagerSettings>,
  hookRuns: ReturnType<typeof readHookRunLog>,
  freshness: ReturnType<typeof bundleStaleness>,
): string[] {
  const declared = MANAGER_HOOK_NAMES.filter((name) => settings.hooks[name] !== undefined);
  if (!settings.autoCompile && declared.length === 0) return [];
  const lines = ["  prep (.crewhaus/settings.json → manager):"];
  if (settings.autoCompile) {
    lines.push(`    autoCompile: on · bundle: ${freshness.label}`);
  }
  for (const name of declared) {
    const hook = settings.hooks[name];
    const run = hookRuns[name];
    const last =
      run === undefined
        ? "never run"
        : `last ${run.ok ? "ok" : `FAILED${run.exitCode !== undefined ? ` (exit ${run.exitCode})` : ""}`} at ${run.at}${
            run.declaredAs !== hook?.declaredAs ? ` — as \`${run.declaredAs}\`, since edited` : ""
          }`;
    lines.push(`    ${name}: \`${hook?.declaredAs}\` · ${last}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// logs
// ---------------------------------------------------------------------------

const DEFAULT_LOG_TAIL = 40;
const FOLLOW_POLL_MS = 500;
/** How far back `--tail N` may reach for its N lines. */
const LOG_TAIL_BUDGET_BYTES = 512 * 1024;

/**
 * A byte cursor over a run's captured log, for `--follow`.
 *
 * `readLogTail` answers "the last N lines", which is exactly wrong to poll:
 * driving `--follow` off it made the emitted count saturate at the window
 * size, so once a run outgrew N lines every later poll had nothing new to
 * slice and the command sat silent while the daemon kept writing. A byte
 * offset — the same cursor the supervisor's own pump keeps — cannot skip a
 * line however fast the run outruns the window.
 *
 * Reads are decoded through ONE streaming decoder so a multi-byte character
 * split across a poll boundary is held, not replaced; a torn final line is
 * held the same way and completed by the next read.
 */
function createLogFollower(logFile: string, scrub: (text: string) => string) {
  let offset = 0;
  let partial = "";
  let decoder = new TextDecoder("utf-8");

  const sizeNow = (): number | undefined => {
    try {
      return statSync(logFile).size;
    } catch {
      return undefined;
    }
  };

  const readRange = (from: number, to: number): Uint8Array => {
    const fd = openSync(logFile, "r");
    try {
      const buf = Buffer.alloc(to - from);
      const read = readSync(fd, buf, 0, to - from, from);
      return buf.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  };

  /** Complete lines out of `text`, scrubbed; the trailing fragment is held. */
  const complete = (text: string): string[] => {
    const parts = (partial + text).split("\n");
    partial = parts.pop() ?? "";
    const out: string[] = [];
    for (const raw of parts) {
      // Scrubbed per line: the scrubber is the read-side gate, and a
      // credential never spans a newline.
      const line = scrub(raw).trimEnd();
      if (line.trim() !== "") out.push(line);
    }
    return out;
  };

  return {
    /**
     * Seek to EOF, returning the last `lines` complete lines. Establishing
     * the cursor and rendering the opening window in ONE read is what makes
     * the handover exact: nothing written between the two can be duplicated
     * or dropped.
     */
    open(lines: number, maxBytes: number): string[] {
      const size = sizeNow();
      if (size === undefined) return [];
      const from = Math.max(0, size - maxBytes);
      const slice = readRange(from, size);
      // A window taken from the middle can start mid-character; drop the
      // leading continuation bytes rather than emit replacement characters.
      let start = 0;
      while (start < slice.length && ((slice[start] as number) & 0b1100_0000) === 0b1000_0000) {
        start++;
      }
      offset = size;
      const text = decoder.decode(slice.subarray(start), { stream: true });
      // …and it can start mid-LINE, which is not a line an operator should
      // read as one. Only ever drops the row straddling the budget edge.
      const body = from > 0 ? text.slice(text.indexOf("\n") + 1) : text;
      return complete(body).slice(-lines);
    },

    /** Every complete line written since the last call. */
    next(): string[] {
      const size = sizeNow();
      if (size === undefined) return [];
      if (size < offset) {
        // Truncated or rotated under us — re-read from the top rather than
        // seek past the end and go permanently silent.
        offset = 0;
        partial = "";
        decoder = new TextDecoder("utf-8");
      }
      if (size === offset) return [];
      const slice = readRange(offset, size);
      offset = size;
      return complete(decoder.decode(slice, { stream: true }));
    },
  };
}

async function daemonLogs(
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const args = parseVerbArgs("logs", argv, CLI_FAMILY.sub.logs.flags);
  const harness = resolveHarness(args.positional[0], opts);
  const tailFlag = args.flags.get("tail");
  const tail = typeof tailFlag === "string" ? Number(tailFlag) : DEFAULT_LOG_TAIL;
  if (!Number.isInteger(tail) || tail <= 0) {
    throw new Error(`daemon logs: --tail must be a positive integer (got "${String(tailFlag)}")`);
  }
  const runFlag = args.flags.get("run");
  const runId =
    typeof runFlag === "string"
      ? runFlag
      : (readRunfile(harness.dir)?.runId ?? latestRun(harness.dir));
  if (runId === undefined) {
    return { lines: [printable(`${harness.specName}: no runs recorded yet`)], exitCode: 0 };
  }
  const detail = runDetail(harness.dir, runId, { maxEvents: tail });
  if (detail === undefined) {
    return { lines: [printable(`${harness.specName}: no such run "${runId}"`)], exitCode: 1 };
  }
  const logFile = runLogFile(harness.dir, runId);
  // NEVER the raw file: `logs/<runId>.log` is unscrubbed by construction,
  // and the scrubber is what turns the harness's own credential values into
  // «NAME» before a byte leaves this process.
  const scrub = harnessScrubber(harness.dir);

  if (args.flags.get("follow") !== true) {
    // `tail` is the LINE count the operator asked for; the byte budget only
    // bounds how far back we may reach to find those lines.
    const lines =
      logFile === undefined ? [] : readLogTail(logFile, scrub, LOG_TAIL_BUDGET_BYTES, tail);
    // Each scrubbed line prints with its display controls escaped.
    return { lines: [`— ${runId} —`, ...lines.slice(-tail)].map(printable), exitCode: 0 };
  }

  // Follow: open at the tail, then emit every line written after it, until
  // the run closes or the operator interrupts. The cursor is a BYTE offset,
  // not an index into a sliding window — see `createLogFollower`.
  const writeRaw = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const write = (line: string): void => writeRaw(printable(line));
  const ops = opts.ops ?? createProcessOps();
  const pollMs = opts.followPollMs ?? FOLLOW_POLL_MS;
  write(`— ${runId} (following; Ctrl-C to stop) —`);
  const follower = logFile === undefined ? undefined : createLogFollower(logFile, scrub);
  for (const line of follower?.open(tail, LOG_TAIL_BUDGET_BYTES) ?? []) write(line);
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
  };
  process.once("SIGINT", onSigint);
  try {
    for (;;) {
      if (interrupted) break;
      const rf = readRunfile(harness.dir);
      // Only stop following on an observed exit; an unanswered probe keeps
      // the follower attached rather than truncating a live daemon's output.
      const alive = rf !== undefined && ops.isAlive(rf.pid) !== false;
      // Read AFTER the liveness check on the last pass too: a daemon that
      // exits mid-poll still wrote its final lines, and dropping them is how
      // a crash's last words disappear.
      for (const line of follower?.next() ?? []) write(line);
      if (!alive) break;
      await new Promise<void>((r) => setTimeout(r, pollMs));
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
  return { lines: [], exitCode: 0 };
}

/** The newest run in the ledger, when no runfile names one. */
function latestRun(harnessDir: string): string | undefined {
  const runs = recentRuns(harnessDir, 1);
  return runs[0]?.runId;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** Every daemon verb, in the order the unknown-verb message lists them. */
export const DAEMON_VERBS: readonly string[] = Object.keys(CLI_FAMILY.sub);

/**
 * HM-188 — lead the output with the win32 supervision notice.
 *
 * Only `start` and `restart` carry it, for two reasons. The failure the
 * notice names IS the start path: a wrong liveness verdict on Windows is
 * what lets a restart spawn a SECOND copy of a channel daemon (double
 * message processing, double provider spend). And the notice's own remedy is
 * "confirm with `crewhaus daemon status`" — printing it above `status` would
 * be circular, and above `status --json` it would corrupt the document a
 * caller is piping into `jq`.
 */
/** Run `crewhaus daemon <verb> …`. Bad arguments throw plain `Error`s (the
 *  entry file routes them through `die()`); everything else returns lines +
 *  an exit code. */
export async function runDaemonCommand(
  argv: readonly string[],
  opts: DaemonCommandOptions = {},
): Promise<DaemonCommandResult> {
  const out = await dispatchDaemonCommand(argv, opts);
  // Every line a daemon verb returns prints with its display controls escaped:
  // a run id, a hook's record or a captured log line shows what it holds.
  return { ...out, lines: exitLines(out.lines, argv.slice(1).includes("--json")) };
}

async function dispatchDaemonCommand(
  argv: readonly string[],
  opts: DaemonCommandOptions,
): Promise<DaemonCommandResult> {
  const verb = argv[0] ?? "";
  const rest = argv.slice(1);
  // `daemon <verb> --help` answers before any harness is resolved or read.
  if (
    verb === "" ||
    verb === "--help" ||
    verb === "-h" ||
    rest.includes("--help") ||
    rest.includes("-h")
  ) {
    return { lines: DAEMON_USAGE_LINES, exitCode: 0 };
  }
  switch (verb) {
    case "start":
      return await daemonStart(rest, opts, false);
    case "submit":
      return await daemonSubmit(rest, opts);
    case "restart":
      return await daemonStart(rest, opts, true);
    case "stop":
      return await daemonStop(rest, opts);
    case "drain":
      return await daemonDrain(rest, opts);
    case "pause":
    case "resume":
    case "disable":
    case "enable":
      return await daemonOperator(verb, rest, opts);
    case "wake":
      return await daemonWake(rest, opts);
    case "status":
      return await daemonStatus(rest, opts);
    case "logs":
      return await daemonLogs(rest, opts);
    default:
      throw new Error(`unknown daemon verb "${verb}" (expected: ${DAEMON_VERBS.join(" | ")})`);
  }
}
