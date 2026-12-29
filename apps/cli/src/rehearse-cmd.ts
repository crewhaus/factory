/**
 * `crewhaus rehearse`: one job on one kept build, with no effect outside a scratch copy of the
 * harness (`./rehearse-scratch`).
 *
 * | Verb | Does |
 * |---|---|
 * | `run` | rehearse a job on the newest prepared build, or the one named; keep what it showed |
 * | `list` · `show` | the rehearsals of this harness; what one of them showed |
 *
 * `run` records the rehearsal before it makes anything, runs the job in a process of its own
 * (`./rehearse-child`) with an environment given whole, and settles the record however that
 * ends: a rehearsal whose process is gone is settled `failed` by the next one. It is refused
 * when an agent's tool started it. What it shows is kept in the harness's own folder, masked.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { lower } from "@crewhaus/compiler";
import {
  EXIT_FOR_ERROR,
  type ErrorCode,
  REHEARSAL_CODE,
  type RehearsalCode,
  type RehearsalReason,
  isId,
  mintId,
  mintRunId,
} from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  type RehearsalHolder,
  type RehearsalRow,
  casAppend,
  controlPaths,
  ensureDigestKey,
  foldStates,
  readDeployments,
  readRehearsals,
  rehearsalOf,
  rehearsalsLedger,
  standingRehearsal,
  withLedgerLock,
} from "@crewhaus/control-records";
import { currentLocalIdentity, storedActorFor, withOwnStartTime } from "@crewhaus/control-service";
import { nextCronMatch } from "@crewhaus/durable-execution";
import { isRehearsable } from "@crewhaus/eval-runner/rehearsal";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import {
  artifactOf,
  closeExecution,
  createProcessOps,
  homeCrewhausArgv,
  keptSpecText,
  mergedSpawnEnv,
  openRootRun,
  previousDeployment,
  runLedgerOff,
  verifyKept,
} from "@crewhaus/harness-supervisor";
import {
  HOME_JOB_COMMAND_ENV,
  HOME_JOB_ENV,
  rehearsalInputFile,
} from "@crewhaus/harness-supervisor/job-kinds";
import type { IrNode, IrRepository, IrSchedule } from "@crewhaus/ir";
import { HARNESS_KEY_ENV } from "@crewhaus/people/vault";
import { terminalSafe } from "@crewhaus/run-inspect";
import { sandboxAvailableFromEnv } from "@crewhaus/sandbox";
import { parseSpec } from "@crewhaus/spec";
import { leaseProblem, readLease, refreshVerb } from "@crewhaus/tool-codehost/credentials";
import { ensureDirContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { spawnBounded } from "@crewhaus/tool-safety/streams";
import { openWorkStore } from "@crewhaus/tool-work/work-items";
import { agentToolRefusal } from "./create-job";
import { resolveHarnessDir } from "./deploy-activate-cmd";
import { type FamilyArgs, parseFamilyArgs as parseVerbArgs } from "./family-args";
import { type FromHere, fromHere } from "./from-here";
import { jsonOut } from "./printable";
import {
  OUTCOME_FILE,
  REHEARSAL_ENV,
  type RehearsalJob,
  type RehearsalOutcome,
  settingsRevision,
  signed,
} from "./rehearse-child";
import { harnessSecrets, keepEvidence, keptOutcome, previewOf } from "./rehearse-evidence";
import {
  REHEARSAL_WORK_DIR,
  type Scratch,
  makeScratch,
  recordFoldersOf,
  recordVariablesIn,
  removeScratch,
} from "./rehearse-scratch";
import type { CliFamily } from "./verbs";
import { cliVersion } from "./version";

const COMMON = { json: "boolean", harness: "value" } as const;

export const CLI_FAMILY = {
  verb: "rehearse",
  since: "0.9.0",
  sub: {
    run: {
      flags: {
        ...COMMON,
        deployment: "value",
        case: "value",
        "input-file": "value",
        "allow-code": "value",
        "jobs-per-week": "value",
      },
    },
    list: { flags: COMMON },
    show: { flags: COMMON },
  },
} as const satisfies CliFamily;

type Sub = keyof typeof CLI_FAMILY.sub;

const USAGE = [
  "usage: crewhaus rehearse run [--deployment <dep>] [--case <id> | --input-file <file>]",
  "                             [--allow-code sandbox|host] [--jobs-per-week <n>]",
  "       crewhaus rehearse list | show <rh>",
  "  Runs one job on a build before you activate it. It reads for real; anything that would",
  "  change the outside world is recorded instead of done, and files change in a copy only.",
  "  --deployment    the build (default: the newest prepared, else the active one)",
  "  --case          a case of eval/dataset.jsonl (default: rehearsal_01)",
  "  --input-file    the job, from a file",
  "  --allow-code    let it run code: in the sandbox, or on this computer. A command on this",
  "                  computer can change things outside the copy.",
  "  --jobs-per-week how many jobs the weekly cost is worked out for (default: its schedule,",
  "                  else 5)",
  "  It is stopped at the build's own deadline, or after 30 minutes when it has none.",
  "  All take --harness <hrn|dir> and --json.",
];

export type RehearseDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly now?: () => number;
  /** How this `crewhaus` starts itself (default: worked out from this process). */
  readonly self?: readonly string[];
  /** Ends the rehearsal as cancelled. */
  readonly signal?: AbortSignal;
  /** Told what is about to run, before it does (default: a line on standard error). */
  readonly progress?: (line: string) => void;
  /** How long a job without a deadline of its own may take. */
  readonly timeoutMs?: number;
};

export type RehearseOutput = { readonly lines: readonly string[]; readonly exitCode: number };

class RehearseError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "invalid",
    readonly hint?: string,
  ) {
    super(message);
  }
}

/** Said for a build this CrewHaus did not make, or whose spec is not known. */
const BUILD_AGAIN = "Build it again with this CrewHaus.";
const REHEARSAL_CASE = "rehearsal_01";
const DEFAULT_JOBS_PER_WEEK = 5;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** A job with no deadline of its own is stopped after this long. */
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
/** What of its process's errors is read, and the largest answer. */
const ERRORS_MAX_BYTES = 64 * 1024;
const OUTCOME_MAX_BYTES = 512 * 1024 * 1024;
/** What a job's own deadline is given to end by itself. */
const DEADLINE_GRACE_MS = 60_000;
/** How much of what it was asked is kept beside what it showed. */
const JOB_KEPT = 64 * 1024;
/** How many rehearsals keep what they showed, beside the ones a build rests on. */
const EVIDENCE_KEPT = 10;

const sha256 = (text: string): string =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

export async function runRehearseCommand(
  argv: readonly string[],
  deps: RehearseDeps = {},
): Promise<RehearseOutput> {
  const out = await commandLines(argv, deps);
  return { ...out, lines: out.lines.map(terminalSafe) };
}

async function commandLines(argv: readonly string[], deps: RehearseDeps): Promise<RehearseOutput> {
  const sub = argv[0];
  if (sub === undefined || argv.includes("--help") || argv.includes("-h")) {
    return { lines: USAGE, exitCode: 0 };
  }
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown rehearse verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  const verb = sub as Sub;
  const command = `rehearse ${verb}`;
  const args = parseVerbArgs(command, argv.slice(1), CLI_FAMILY.sub[verb].flags);
  const env = deps.env ?? process.env;
  const byTool = verb === "run" ? agentToolRefusal("run", env, "rehearse") : undefined;
  if (byTool !== undefined) return byTool;
  const { dir } = resolveHarnessDir(flag(args, "harness"), {
    env,
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
  });
  const harnessDir = realpathSync(dir);
  const here = fromHere(dir, flag(args, "harness"), deps.cwd);
  try {
    switch (verb) {
      case "run":
        return await run(harnessDir, args, env, deps, here);
      case "list":
        return list(harnessDir, args, here);
      case "show":
        return show(harnessDir, args);
    }
  } catch (err) {
    if (!(err instanceof RehearseError)) throw err;
    return {
      lines: [
        `rehearse ${verb}: ${err.message}`,
        ...(err.hint !== undefined ? [`  try: ${here(err.hint)}`] : []),
      ],
      exitCode: EXIT_FOR_ERROR[err.code] ?? 1,
    };
  }
}

const flag = (args: FamilyArgs, name: string): string | undefined => args.values.get(name)?.[0];

// ---------------------------------------------------------------------------
// The build, the job and what it may do
// ---------------------------------------------------------------------------

type Build = {
  readonly dep: string;
  readonly artifact: NonNullable<ReturnType<typeof artifactOf>> & {
    readonly compiledWith?: string;
    readonly shape?: string;
  };
};

function buildFor(harnessDir: string, asked: string | undefined): Build {
  const read = readDeployments(harnessDir);
  if (read.state === "unreadable") {
    throw new RehearseError(`the deployment records can't be read: ${read.reason}`, "unavailable");
  }
  const records = read.state === "present" ? read.records : [];
  const newest = [...records].reverse().find((r) => r["state"] === "prepared");
  const active = read.state === "present" ? read.active : undefined;
  const record = asked !== undefined ? records.find((r) => r["id"] === asked) : (newest ?? active);
  if (record === undefined) {
    throw asked !== undefined
      ? new RehearseError(`no deployment ${asked} in this harness`, "not_found")
      : new RehearseError(
          "nothing is built here yet",
          "conflict",
          "crewhaus compile crewhaus.yaml --stage",
        );
  }
  const artifact = artifactOf(record);
  if (artifact === undefined) {
    throw new RehearseError(`${String(record["id"])} names no build. ${BUILD_AGAIN}`, "conflict");
  }
  return {
    dep: String(record["id"]),
    artifact: { ...(record["artifact"] as object), ...artifact },
  };
}

/** One case of the harness's own dataset, by its id. */
function caseOf(harnessDir: string, id: string): string | undefined {
  const file = readRegularFile(join(harnessDir, "eval", "dataset.jsonl"), 16 * 1024 * 1024);
  if (file.kind !== "read") return undefined;
  for (const text of file.text.split("\n")) {
    if (text.trim() === "") continue;
    try {
      const row = JSON.parse(text) as { readonly id?: unknown; readonly input?: unknown };
      if (row.id === id && typeof row.input === "string") return row.input;
    } catch {
      // Not a case.
    }
  }
  return undefined;
}

type Job = { readonly text: string; readonly input: RehearsalRow["input"] };

/**
 * Whether this is the file Home kept a typed job in for the command it runs here. It is read
 * once, and goes as it is read: what a person typed stays nowhere but in the masked evidence.
 */
function isHomesInput(
  harnessDir: string,
  path: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const cmd = env[HOME_JOB_COMMAND_ENV];
  if (env[HOME_JOB_ENV] !== "1" || !isId("cmd", cmd)) return false;
  const at = join(realpathSync(dirname(path)), basename(path));
  return at === join(harnessDir, rehearsalInputFile(cmd as string));
}

function jobFor(
  harnessDir: string,
  args: FamilyArgs,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Job {
  const [ref, file] = [flag(args, "case"), flag(args, "input-file")];
  if (ref !== undefined && file !== undefined) {
    throw new RehearseError("give --case or --input-file, not both");
  }
  if (file !== undefined) {
    const path = resolve(cwd, file);
    const read = readRegularFile(path, 1 << 20);
    if (isHomesInput(harnessDir, path, env)) rmSync(path, { force: true });
    if (read.kind !== "read" || read.text.trim() === "") {
      throw new RehearseError(`${file} holds no job (a text file of at most 1 MB)`);
    }
    return { text: read.text, input: { kind: "text", inputDigest: sha256(read.text) } };
  }
  const id = ref ?? REHEARSAL_CASE;
  const text = caseOf(harnessDir, id);
  if (text === undefined) {
    throw new RehearseError(
      `eval/dataset.jsonl has no case ${id}`,
      "not_found",
      "crewhaus rehearse run --input-file <file>",
    );
  }
  return { text, input: { kind: "case", ref: id, inputDigest: sha256(text) } };
}

function codeFor(args: FamilyArgs, env: Readonly<Record<string, string | undefined>>) {
  const asked = flag(args, "allow-code") ?? "none";
  const code = REHEARSAL_CODE.find((word) => word === asked);
  if (code === undefined || (code === "none" && flag(args, "allow-code") !== undefined)) {
    throw new RehearseError("--allow-code is sandbox or host");
  }
  if (code === "sandbox" && !sandboxAvailableFromEnv(env)) {
    throw new RehearseError(
      "no sandbox is set up here (CREWHAUS_SANDBOX), so no code can run in one",
      "conflict",
    );
  }
  return code;
}

/** How often its schedule starts a job in the week from `now`, or `undefined` with no schedule. */
export function jobsPerWeek(ir: IrNode, now: number): number | undefined {
  const { schedule, scheduleLanes, heartbeat } = ir as {
    readonly schedule?: IrSchedule;
    readonly scheduleLanes?: readonly IrSchedule[];
    readonly heartbeat?: { readonly everyMs?: number };
  };
  const lanes = scheduleLanes ?? (schedule !== undefined ? [schedule] : []);
  const every = (ms: number) => Math.max(1, Math.floor(WEEK_MS / ms));
  const counts = lanes.map((lane) => {
    if (lane.kind === "interval") return every(lane.everyMs);
    let count = 0;
    try {
      let at = nextCronMatch(lane.cron, new Date(now), lane.timezone);
      while (at.getTime() < now + WEEK_MS) {
        count += 1;
        at = nextCronMatch(lane.cron, at, lane.timezone);
      }
    } catch {
      // A date that never comes starts nothing.
    }
    return count;
  });
  if (counts.length === 0)
    return heartbeat?.everyMs !== undefined ? every(heartbeat.everyMs) : undefined;
  return counts.reduce((a, b) => a + b, 0);
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

/** What a rehearsal's process is recorded by, and looked for by later. */
const PROBE = () => withOwnStartTime(createProcessOps());

/**
 * Record a rehearsal as running, one at a time: another whose process is up refuses it, and
 * one whose process is provably gone is settled first.
 */
async function begin(harnessDir: string, row: RehearsalRow, now: () => number): Promise<string[]> {
  const ledger = rehearsalsLedger(harnessDir);
  const probe = PROBE();
  const gone: string[] = [];
  const written = await withLedgerLock(ledger, (append) => {
    const fold = foldStates(ledger);
    if (!fold.ok && fold.code !== "not-found") return { ok: false as const, reason: fold.reason };
    for (const object of fold.ok ? fold.objects.values() : []) {
      if (object.state !== "running") continue;
      const other = rehearsalOf({ ...object.record, state: "running" });
      if (other !== undefined && standingRehearsal(other, probe).state === "running") {
        return { ok: false as const, reason: `${other.id} is still running here` };
      }
      const { gen: _g, claim: _c, ...record } = object.record as Record<string, unknown>;
      const closed = append({
        ...record,
        state: "failed",
        reason: "interrupted",
        endedAt: new Date(now()).toISOString(),
      });
      if (!closed.ok) return { ok: false as const, reason: closed.reason };
      gone.push(object.id);
    }
    const added = append(row as unknown as LedgerRecord);
    return added.ok ? { ok: true as const } : { ok: false as const, reason: added.reason };
  });
  if (!written.ok) throw new RehearseError(written.reason, "conflict");
  return gone;
}

type Ending = Pick<RehearsalRow, "state" | "reason" | "effects" | "asks" | "cost">;

async function settle(
  harnessDir: string,
  row: RehearsalRow,
  ending: Ending,
  now: number,
): Promise<RehearsalRow> {
  const { reason, ...rest } = ending;
  const next: RehearsalRow = {
    ...row,
    ...rest,
    ...(reason !== undefined ? { reason } : {}),
    endedAt: new Date(now).toISOString(),
  };
  const moved = await casAppend(
    rehearsalsLedger(harnessDir),
    row.id,
    "running",
    next as unknown as LedgerRecord,
  );
  if (!moved.ok || !moved.applied) {
    const why = moved.ok ? "another command settled it first" : moved.reason;
    throw new RehearseError(`the rehearsal's end could not be recorded: ${why}`, "unavailable");
  }
  return next;
}

// ---------------------------------------------------------------------------
// What it showed
// ---------------------------------------------------------------------------

const evidenceDir = (harnessDir: string, rh: string): string =>
  join(harnessDir, controlPaths(harnessDir).rehearsalsDir, rh);

const words = (reason: RehearsalReason | undefined): string =>
  ({
    model: "the model gave no answer",
    credentials: "a credential it needs is missing or was refused",
    budget: "its budget is used up",
    timeout: "it took longer than its limit (its own deadline, else 30 minutes)",
    blocked: "a check stopped it",
    interrupted: "it was stopped part way",
    error: "it stopped on an error",
    "rehearsal-unsupported": "this kind of harness cannot be rehearsed",
  })[reason ?? "error"];

/** Remove what older rehearsals showed: the newest stay, and those a build still rests on. */
function pruneEvidence(harnessDir: string): void {
  const read = readRehearsals(harnessDir);
  const deployments = readDeployments(harnessDir);
  if (read.state !== "present" || deployments.state === "unreadable") return;
  const newest = [...read.rows].reverse();
  const records = deployments.state === "present" ? deployments.records : [];
  const active = deployments.state === "present" ? deployments.active : undefined;
  const builds = [
    ...records.filter((r) => r["state"] === "prepared"),
    active,
    previousDeployment(records, active),
  ];
  const restsOn = builds.flatMap((r) => {
    const digest = r === undefined ? undefined : artifactOf(r)?.digest;
    const by = newest.find((row) => row.state === "completed" && row.artifactDigest === digest);
    return by === undefined ? [] : [by.id];
  });
  const kept = new Set([
    ...newest.slice(0, EVIDENCE_KEPT).map((row) => row.id),
    ...newest.filter((row) => row.state === "running").map((row) => row.id),
    ...restsOn,
  ]);
  const dir = join(harnessDir, controlPaths(harnessDir).rehearsalsDir);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (isId("rh", name) && !kept.has(name))
      rmSync(join(dir, name), { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Running it
// ---------------------------------------------------------------------------

/** This `crewhaus`, as an argv that takes no code or settings from the folder it runs in. */
function selfArgv(scratchRoot: string, given: readonly string[] | undefined): readonly string[] {
  if (given !== undefined) return given;
  const emptyConfig = join(scratchRoot, "empty.toml");
  closeSync(openSync(emptyConfig, "a", 0o600));
  const argv = homeCrewhausArgv({ execPath: process.execPath, main: Bun.main, emptyConfig });
  if (argv === undefined)
    throw new RehearseError("crewhaus cannot start itself here", "unavailable");
  return argv;
}

/**
 * The job's whole environment: what the harness is started with, less the key its people's
 * records are sealed with, however it is written, and every marker of a Home job. The copy
 * holds no git repository, and git looks no further up than the folder of copies. What a
 * tool keeps for Home goes into the copy, and so does every record its environment places.
 */
function childEnv(
  harnessDir: string,
  scratch: string,
  shape: string,
  env: Readonly<Record<string, string | undefined>>,
  stamps: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged = mergedSpawnEnv(env, harnessDir, shape).env;
  const dropped = (name: string): boolean => {
    const upper = name.toUpperCase();
    return (
      upper === HARNESS_KEY_ENV ||
      upper.startsWith("CREWHAUS_HOME_JOB") ||
      upper === "CREWHAUS_LEASE_REF" ||
      upper === "CREWHAUS_INPUT_ORIGIN" ||
      upper === "CREWHAUS_RUN_ID"
    );
  };
  const kept = Object.entries(merged).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !dropped(entry[0]),
  );
  return {
    ...Object.fromEntries(kept),
    PWD: scratch,
    GIT_CEILING_DIRECTORIES: join(harnessDir, REHEARSAL_WORK_DIR),
    CREWHAUS_HANGAR_ROOT: join(scratch, ".crewhaus", "home"),
    CREWHAUS_REGISTRY_ROOT: join(scratch, ".crewhaus", "registry"),
    ...recordVariablesIn(scratch, merged),
    ...stamps,
  };
}

/** Make the item the job is about, accepted by whoever asked, in the copy's own records. */
async function acceptedItem(
  harnessDir: string,
  scratch: string,
  text: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const key = await ensureDigestKey(scratch);
  if (key.state !== "present") throw new Error("the copy's records could not be made");
  const by = await storedActorFor(
    resolveHangarRoot(env),
    harnessDir,
    currentLocalIdentity(),
    key.hmac,
  );
  const [first = "", ...rest] = text.trim().split("\n");
  const title = first.slice(0, 120);
  const goal = [first.slice(120), ...rest].join("\n").trim().slice(0, 4000);
  const made = await openWorkStore(scratch).create(
    { title, kind: "feature", ...(goal !== "" ? { goal } : {}) },
    { by, via: "cli", role: "person" },
  );
  if (!made.ok) throw new Error(made.message);
  return String(made.item.id);
}

type Ran = {
  readonly ending: Ending;
  readonly outcome?: RehearsalOutcome;
  readonly scratch?: Scratch;
  readonly item?: string;
  readonly job?: Result["job"];
  /** What to say in place of an outcome. */
  readonly said?: string;
};

/** A rehearsal whose job never started. */
const NOTHING = {
  effects: { captured: 0, local: 0 },
  asks: 0,
  cost: { usdMicros: 0, unpriced: false },
} as const;

/** One whose process ended without its answer: what it had recorded, and a cost nobody knows. */
function cutOff(harnessDir: string, rh: string): Pick<Ending, "effects" | "asks" | "cost"> {
  const count = (name: string) => jsonLines(evidenceText(harnessDir, rh, name)).length;
  return {
    effects: { captured: count("effects.jsonl"), local: 0 },
    asks: count("asks.jsonl"),
    cost: { usdMicros: null, unpriced: false },
  };
}

/** How long a job may take: a while beyond its own deadline, else {@link DEFAULT_TIMEOUT_MS}. */
const limitOf = (own: number | undefined, deps: RehearseDeps): number =>
  own !== undefined ? own + DEADLINE_GRACE_MS : (deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);

/** Make the copy, run the job in it and read how that ended. The copy is gone afterwards. */
async function runJob(
  harnessDir: string,
  row: RehearsalRow,
  build: Build,
  specText: string,
  ir: IrNode,
  job: Job,
  root: { readonly run: string; readonly execution: string },
  env: Readonly<Record<string, string | undefined>>,
  deps: RehearseDeps,
): Promise<Ran> {
  const rh = row.id;
  const {
    repositories = [],
    memory,
    continuity,
    limits,
    tools,
  } = ir as {
    readonly repositories?: readonly IrRepository[];
    readonly memory?: { readonly enabled?: boolean };
    readonly continuity?: unknown;
    readonly limits?: { readonly deadlineMs?: number };
    readonly tools?: readonly string[];
  };
  const failed = (reason: RehearsalReason, said: string): Ran => ({
    ending: { state: "failed", reason, ...NOTHING },
    said,
  });
  const now = deps.now ?? Date.now;
  for (const { name } of repositories) {
    const lease = readLease(harnessDir, name);
    const problem = lease.state === "absent" ? undefined : leaseProblem(lease, now());
    if (problem !== undefined) {
      const said = `GitHub access for ${name} ${problem.says}. Run: ${refreshVerb(harnessDir)}`;
      return failed("credentials", said);
    }
  }
  const evidence = evidenceDir(harnessDir, rh);
  for (const rel of [rh, join(rh, "session")]) {
    const at = join(controlPaths(harnessDir).rehearsalsDir, rel);
    const made = ensureDirContained(harnessDir, at, { mode: 0o700, symlinks: "refuse" });
    if (!made.ok) return failed("error", made.reason);
  }
  try {
    const records = recordFoldersOf(harnessDir, ir.target, env);
    const scratch = makeScratch({
      records,
      harnessDir,
      rh,
      artifact: build.artifact,
      specText,
      repositories,
      remembers: (memory !== undefined && memory.enabled !== false) || continuity !== undefined,
    });
    const works = repositories.length > 0 && (tools ?? []).includes("workspaceOpen");
    const item = works ? await acceptedItem(harnessDir, scratch.dir, job.text, env) : undefined;
    const input = item === undefined ? job.text : `${job.text.trimEnd()}\n\nWork item: ${item}`;
    const task: RehearsalJob = {
      v: 1,
      rh,
      live: harnessDir,
      input,
      code: row.code,
      specHash: String(build.artifact.specHash),
      settings: settingsRevision(scratch.dir),
      records,
      seal: randomBytes(32).toString("hex"),
    };
    const run = ensureDirContained(scratch.dir, join(".crewhaus", "run"), { mode: 0o700 });
    if (!run.ok) return failed("error", run.reason);
    const self = selfArgv(join(scratch.dir, ".crewhaus", "run"), deps.self);
    const given = childEnv(harnessDir, scratch.dir, ir.target, env, {
      [REHEARSAL_ENV]: rh,
      CREWHAUS_RUN_ID: root.run,
      CREWHAUS_EXECUTION_ID: root.execution,
      CREWHAUS_DEPLOYMENT_ID: build.dep,
      ...(build.artifact.specHash !== undefined
        ? { CREWHAUS_SPEC_HASH: build.artifact.specHash }
        : {}),
      // What a person wrote is checked where it enters the run.
      ...(job.input.kind === "text" ? { CREWHAUS_INPUT_ORIGIN: "api" } : {}),
    });
    const scrub = harnessSecrets(
      harnessDir,
      ir.target,
      env,
      repositories.map((r) => r.name),
    );
    const text = previewOf(job.text, scrub, JOB_KEPT);
    const asked = { text, whole: text === job.text };
    const own = limits?.deadlineMs;
    const ended = await spawnBounded({
      cmd: [...self, "rehearse", "_run", rh],
      cwd: scratch.dir,
      env: given,
      stdin: JSON.stringify(task),
      timeoutMs: limitOf(own, deps),
      maxStdoutBytes: 0,
      maxStderrBytes: ERRORS_MAX_BYTES,
      tailBytes: ERRORS_MAX_BYTES,
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });
    // Whatever it started and left goes with it, however it ended.
    if (ended.pid !== undefined) createProcessOps().forceKill(ended.pid);
    const errors = ended.stderrTail ?? ended.stderr;
    const said = previewOf(errors.trim().split("\n").at(-1) ?? "", scrub, 500);
    keepEvidence(scratch.dir, evidence, scrub);
    const cut = (reason: RehearsalReason): Ran => ({
      ending: { state: "failed", reason, ...cutOff(harnessDir, rh) },
      said,
      scratch,
      job: asked,
    });
    if (ended.aborted) {
      return { ending: { state: "cancelled", ...cutOff(harnessDir, rh) }, scratch, job: asked };
    }
    if (ended.timedOut) return cut("timeout");
    if (ended.signal !== null) return cut("interrupted");
    const file = readRegularFile(join(scratch.dir, OUTCOME_FILE), OUTCOME_MAX_BYTES, {
      followLinks: false,
    });
    if (ended.exitCode !== 0 || file.kind !== "read") return cut("error");
    const answered = file.text.slice(file.text.indexOf("\n") + 1);
    if (signed(answered, task.seal) !== file.text) {
      return { ...cut("error"), said: "What it answered was changed before it was read." };
    }
    const outcome = keptOutcome(JSON.parse(answered) as RehearsalOutcome, scrub);
    return {
      ending: {
        state: outcome.outcome,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        effects: outcome.effects,
        asks: outcome.asks,
        cost: outcome.cost,
      },
      outcome,
      scratch,
      job: asked,
      ...(item !== undefined ? { item } : {}),
    };
  } catch (err) {
    return failed("error", err instanceof Error ? err.message : String(err));
  } finally {
    removeScratch(harnessDir, rh);
  }
}

const NOT_RUN = "Not run: running code needs your OK.";

/** Why a call was recorded instead of done, in words. */
const WHY: Readonly<Record<string, string>> = {
  outside: "it would have written outside the copy",
  asked: "it would have asked you first",
  code: "running code needs your OK",
  external: "it changes something outside the harness",
  unplaced: "it does not say where it writes",
};

/** Whether the harness's settings declare a hook. */
function hasHooks(harnessDir: string): boolean {
  const file = readRegularFile(join(harnessDir, ".crewhaus", "settings.json"), 1 << 20);
  if (file.kind !== "read") return false;
  try {
    const { hooks } = JSON.parse(file.text) as { readonly hooks?: unknown };
    return Array.isArray(hooks) && hooks.length > 0;
  } catch {
    return false;
  }
}

/** What a rehearsal's folder says of it, beside its lines: everything a page shows. */
function resultOf(
  harnessDir: string,
  row: RehearsalRow,
  ran: Ran,
  ir: IrNode,
  jobs: Estimate,
): Result {
  const { outcome, scratch, item } = ran;
  const heldBack = jsonLines(evidenceText(harnessDir, row.id, "effects.jsonl")).some(
    (effect) => effect["why"] === "code",
  );
  const allow = row.code === "sandbox" ? "--allow-code host" : "--allow-code sandbox or host";
  const host = row.code === "host";
  const runs = Object.values((ir as { mcp_servers?: Record<string, object> }).mcp_servers ?? {});
  const stdio = runs.some((server) => (server as { transport?: string }).transport === "stdio");
  const notes = [
    ...(scratch?.memory === false ? ["Rehearsed without its memory."] : []),
    ...(item !== undefined ? ["Rehearsed as if you had accepted this work."] : []),
    ...(heldBack ? [`Its commands did not run: running code needs your OK (${allow}).`] : []),
    ...(scratch !== undefined && scratch.leftOut > 0
      ? [`${scratch.leftOut} of its files did not fit in the copy.`]
      : []),
    ...(host
      ? ["Commands ran on this computer, and could change things outside the copy."]
      : [
          ...(hasHooks(harnessDir) ? ["Its hooks did not run."] : []),
          ...(stdio ? ["Its MCP servers that are commands were not started."] : []),
        ]),
    ...((outcome?.leftOut ?? []).length > 0
      ? [`A rehearsal does not run: ${outcome?.leftOut.join(", ")}.`]
      : []),
  ];
  return {
    v: 1,
    id: row.id,
    state: row.state,
    ...(ran.job !== undefined ? { job: ran.job } : {}),
    ...(row.reason !== undefined ? { reason: row.reason, why: words(row.reason) } : {}),
    answer: outcome?.answer ?? ran.said ?? "",
    sources: outcome?.sources ?? [],
    checks: row.code === "none" ? NOT_RUN : "allowed",
    effects: row.effects,
    asks: row.asks,
    cost: row.cost,
    estimate: jobs,
    notes,
  };
}

type Estimate = {
  readonly jobsPerWeek: number;
  readonly from: "given" | "schedule" | "default";
  readonly usdMicrosPerWeek: number | null;
};

function estimateFor(
  ir: IrNode,
  given: string | undefined,
  row: RehearsalRow,
  now: number,
): Estimate {
  const cadence = jobsPerWeek(ir, now);
  const jobs = given !== undefined ? Number(given) : (cadence ?? DEFAULT_JOBS_PER_WEEK);
  return {
    jobsPerWeek: jobs,
    from: given !== undefined ? "given" : cadence !== undefined ? "schedule" : "default",
    usdMicrosPerWeek: row.cost.usdMicros === null ? null : Math.round(row.cost.usdMicros * jobs),
  };
}

async function run(
  harnessDir: string,
  args: FamilyArgs,
  env: Readonly<Record<string, string | undefined>>,
  deps: RehearseDeps,
  here: FromHere,
): Promise<RehearseOutput> {
  const now = deps.now ?? Date.now;
  if (args.positional.length > 0) throw new RehearseError("run takes no words, only options");
  const given = flag(args, "jobs-per-week");
  if (given !== undefined && !/^[1-9]\d{0,5}$/.test(given)) {
    throw new RehearseError("--jobs-per-week is a whole number");
  }
  const code: RehearsalCode = codeFor(args, env);
  const build = buildFor(harnessDir, flag(args, "deployment"));
  const { artifact, dep } = build;
  const kept = verifyKept(harnessDir, artifact.digest);
  if (kept.state === "damaged")
    throw new RehearseError(`${kept.message} ${BUILD_AGAIN}`, "conflict");
  const specText = keptSpecText(harnessDir, artifact);
  if (kept.state === "absent" || specText === undefined || artifact.compiledWith !== cliVersion()) {
    throw new RehearseError(
      `${dep} was not kept with its spec by this CrewHaus. ${BUILD_AGAIN}`,
      "conflict",
      "crewhaus compile crewhaus.yaml --stage",
    );
  }
  const ir = lower(parseSpec(specText), { specFile: join(harnessDir, "crewhaus.yaml") }) as IrNode;
  const supported = isRehearsable(ir.target);
  const job: Job = supported
    ? jobFor(harnessDir, args, deps.cwd ?? process.cwd(), env)
    : { text: "", input: { kind: "text", inputDigest: sha256("") } };
  const rh = mintId("rh", { now: now() });
  const root = { run: mintRunId({ now: now() }), execution: newExecution() };
  const cmd = env[HOME_JOB_COMMAND_ENV];
  const holder: RehearsalHolder = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date(PROBE().startTimeMs(process.pid) ?? now()).toISOString(),
    head: "cli",
  };
  const row: RehearsalRow = {
    id: rh,
    state: "running",
    deployment: dep,
    artifactDigest: artifact.digest,
    ...(artifact.specHash !== undefined ? { specHash: artifact.specHash } : {}),
    ...(artifact.compiledWith !== undefined ? { compiledWith: artifact.compiledWith } : {}),
    ...(supported ? { run: root.run } : {}),
    input: job.input,
    effects: NOTHING.effects,
    asks: 0,
    code,
    cost: NOTHING.cost,
    ...(isId("cmd", cmd) ? { cmd: cmd as string } : {}),
    holder,
    startedAt: new Date(now()).toISOString(),
  };
  for (const gone of await begin(harnessDir, row, now)) removeScratch(harnessDir, gone);
  if (!supported) {
    const skipped = await settle(
      harnessDir,
      row,
      { state: "skipped", reason: "rehearsal-unsupported", ...NOTHING },
      now(),
    );
    return answer(skipped, undefined, args, here);
  }
  if (!args.booleans.has("json")) {
    const own = (ir as { readonly limits?: { readonly deadlineMs?: number } }).limits?.deadlineMs;
    const minutes = Math.max(1, Math.ceil(limitOf(own, deps) / 60_000));
    const what = job.input.kind === "case" ? `case ${job.input.ref}` : "the job in that file";
    const upTo = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    const say = deps.progress ?? ((line: string) => process.stderr.write(`${line}\n`));
    say(
      terminalSafe(`Rehearsing ${dep} with ${what}. This can take up to ${upTo}; Ctrl-C stops it.`),
    );
  }
  const rows = !runLedgerOff(env);
  if (rows) {
    openRootRun(harnessDir, root.run, root.execution, row.startedAt, {
      trigger: { kind: "rehearsal" },
      deployment: dep,
      artifactDigest: artifact.digest,
    });
  }
  const ran = await runJob(harnessDir, row, build, specText, ir, job, root, env, deps);
  const ended = await settle(harnessDir, row, ran.ending, now());
  if (rows) {
    await closeExecution(harnessDir, {
      execution: root.execution,
      root: {
        id: root.run,
        ending:
          ended.state === "completed"
            ? { state: "succeeded" }
            : ended.state === "cancelled"
              ? { state: "cancelled" }
              : { state: "failed", failureClass: ended.reason ?? "unknown" },
      },
      now,
    });
  }
  const estimate = estimateFor(ir, given, ended, now());
  const result = resultOf(harnessDir, ended, ran, ir, estimate);
  const place = join(controlPaths(harnessDir).rehearsalsDir, rh);
  const options = { overwrite: true, mode: 0o600 } as const;
  writeFileSafe(harnessDir, join(place, "result.json"), `${JSON.stringify(result)}\n`, options);
  writeFileSafe(harnessDir, join(place, "estimate.json"), `${JSON.stringify(estimate)}\n`, options);
  pruneEvidence(harnessDir);
  return answer(ended, result, args, here);
}

const newExecution = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `run_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
};

// ---------------------------------------------------------------------------
// Reading them
// ---------------------------------------------------------------------------

type Result = {
  readonly v: 1;
  /** What it was asked, and whether that is all of it: a secret in it is taken out. */
  readonly job?: { readonly text: string; readonly whole: boolean };
  readonly id: string;
  readonly state: RehearsalRow["state"];
  readonly reason?: RehearsalReason;
  /** Whether it could run code, in words. */
  readonly checks: string;
  readonly effects: RehearsalRow["effects"];
  readonly asks: number;
  readonly cost: RehearsalRow["cost"];
  readonly answer?: string;
  readonly why?: string;
  readonly sources?: readonly { readonly tool: string; readonly what: string }[];
  readonly estimate?: Estimate;
  readonly notes?: readonly string[];
};

const dollars = (micros: number): string =>
  micros > 0 && micros < 10_000 ? `$${(micros / 1e6).toFixed(4)}` : `$${(micros / 1e6).toFixed(2)}`;

function costLine({ cost, state }: RehearsalRow, estimate: Estimate | undefined): string {
  if (cost.usdMicros === null) {
    return cost.unpriced ? "Cost unknown: a model it used has no price here." : "Cost unknown.";
  }
  // One that stopped part way says nothing of what a whole job costs.
  const week = state === "completed" ? estimate?.usdMicrosPerWeek : undefined;
  const jobs = estimate?.jobsPerWeek ?? 0;
  const each = `${jobs} ${jobs === 1 ? "job" : "jobs"} a week`;
  return `Cost ${dollars(cost.usdMicros)}${week != null ? `, about ${dollars(week)} a week at ${each}` : ""}.`;
}

/** What a rehearsal ended with, as `run` answers it: exit 0 only for one that completed. */
function answer(
  row: RehearsalRow,
  result: Result | undefined,
  args: FamilyArgs,
  here: FromHere,
): RehearseOutput {
  const exitCode = row.state === "completed" ? 0 : 1;
  if (args.booleans.has("json")) return { lines: [jsonOut({ rehearsal: row, result })], exitCode };
  const counts = row.effects.captured;
  return {
    lines: [
      `rehearsal ${row.id} ${row.state}${row.reason !== undefined ? `: ${words(row.reason)}` : ""}`,
      ...(result?.answer ? [`  ${result.answer.split("\n")[0]?.slice(0, 300) ?? ""}`] : []),
      ...(counts > 0 ? [`  Recorded instead of done: ${counts}`] : []),
      ...(row.asks > 0 ? [`  Would have asked you: ${row.asks}`] : []),
      ...(row.state === "skipped" ? [] : [`  ${costLine(row, result?.estimate)}`]),
      ...(result?.notes ?? []).map((note) => `  ${note}`),
      `  ${here(`crewhaus rehearse show ${row.id}`)}`,
    ],
    exitCode,
  };
}

function rowsOf(harnessDir: string): readonly RehearsalRow[] {
  const read = readRehearsals(harnessDir);
  if (read.state === "unreadable") {
    throw new RehearseError(`the rehearsals can't be read: ${read.reason}`, "unavailable");
  }
  // One whose process is gone was interrupted, before the next rehearsal records it too.
  return read.state === "present" ? read.rows.map((row) => standingRehearsal(row)).reverse() : [];
}

function list(harnessDir: string, args: FamilyArgs, here: FromHere): RehearseOutput {
  const rows = rowsOf(harnessDir);
  if (args.booleans.has("json")) return { lines: [jsonOut({ rehearsals: rows })], exitCode: 0 };
  if (rows.length === 0) {
    const next = here("crewhaus rehearse run");
    return { lines: [`No build was rehearsed here yet: ${next}`], exitCode: 0 };
  }
  return {
    lines: rows.map(
      (row) =>
        `  ${row.id}  ${row.state.padEnd(9)}  ${row.deployment}  ${row.startedAt}${row.reason !== undefined ? `  ${words(row.reason)}` : ""}`,
    ),
    exitCode: 0,
  };
}

/** A file of a rehearsal's folder, or `undefined`. */
function evidenceText(harnessDir: string, rh: string, name: string): string | undefined {
  const file = readRegularFile(join(evidenceDir(harnessDir, rh), name), 4 * 1024 * 1024, {
    followLinks: false,
  });
  return file.kind === "read" ? file.text : undefined;
}

const jsonLines = (text: string | undefined): Readonly<Record<string, unknown>>[] =>
  (text ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

function show(harnessDir: string, args: FamilyArgs): RehearseOutput {
  const [rh, ...rest] = args.positional;
  if (rh === undefined || rest.length > 0 || !isId("rh", rh)) {
    throw new RehearseError("name one rehearsal: crewhaus rehearse show <rh>");
  }
  const row = rowsOf(harnessDir).find((r) => r.id === rh);
  if (row === undefined) throw new RehearseError(`no rehearsal ${rh} in this harness`, "not_found");
  const text = (name: string) => evidenceText(harnessDir, rh, name);
  const kept = text("result.json");
  const result = kept === undefined ? undefined : (JSON.parse(kept) as Result);
  const effects = jsonLines(text("effects.jsonl"));
  const asks = jsonLines(text("asks.jsonl"));
  const diff = text("diff.patch");
  if (args.booleans.has("json")) {
    const all = { rehearsal: row, result: result ?? null, effects, asks, diff: diff ?? null };
    return { lines: [jsonOut(all)], exitCode: 0 };
  }
  const calls = (title: string, rows: readonly Readonly<Record<string, unknown>>[]) =>
    rows.length === 0
      ? []
      : [
          "",
          title,
          ...rows.flatMap((r) => {
            const why = WHY[String(r["why"])];
            const call = `  ${String(r["tool"])} ${String(r["preview"] ?? "")}`;
            return why === undefined ? [call] : [call, `    Not done: ${why}.`];
          }),
        ];
  return {
    lines: [
      `${row.id}  ${row.state}${row.reason !== undefined ? `: ${words(row.reason)}` : ""}`,
      `  build ${row.deployment} (${row.artifactDigest.slice(0, 19)})`,
      ...(row.run !== undefined ? [`  run ${row.run}`] : []),
      `  ${costLine(row, result?.estimate)}`,
      ...(result?.notes ?? []).map((note) => `  ${note}`),
      ...(result === undefined && row.state !== "skipped" && row.state !== "running"
        ? ["  What it showed is not kept any more."]
        : []),
      ...(result?.job
        ? ["", "It was asked:", ...result.job.text.split("\n").map((l) => `  ${l}`)]
        : []),
      ...(result?.answer
        ? ["", "It answered:", ...result.answer.split("\n").map((l) => `  ${l}`)]
        : []),
      ...calls("Recorded instead of done:", effects),
      ...(diff !== undefined
        ? [
            "",
            "The change its pull request would have held:",
            ...diff
              .trimEnd()
              .split("\n")
              .map((l) => `  ${l}`),
          ]
        : []),
      ...calls("Would have asked you:", asks),
      ...((result?.sources ?? []).length > 0
        ? ["", "It read:", ...(result?.sources ?? []).map((s) => `  ${s.tool} ${s.what}`)]
        : []),
    ],
    exitCode: 0,
  };
}
