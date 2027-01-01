/**
 * The steps that act on the harness a session made: building it, rehearsing that build and
 * activating it.
 *
 * - The work itself runs in the harness, as a job Home starts or a command in a terminal, and
 *   the harness's own records say how it ended. The session keeps the step, and the receipt it
 *   ran under: a step that lost its process is read back from those records by that receipt.
 * - The session is held from the step's first row to its last, so nothing else changes it
 *   meanwhile, and a stop in between leaves a step the next command, or a resume, puts right.
 * - A session is `ready` once the build it would activate was rehearsed, and `activated` once a
 *   person activated it. Neither is ever taken from what a step says of itself.
 *
 * A failure is a state and a remedy. Its words stay where the work ran.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type CreationBuiltView,
  type CreationRemedy,
  type CreationSessionState,
  type CreationStartEnd,
  type CreationStepState,
  REHEARSABLE_SHAPES,
} from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  type RehearsalRow,
  readDeployments,
  readRehearsals,
  standingRehearsal,
} from "@crewhaus/control-records";
import {
  artifactOf,
  findSpecPath,
  isSupervisedClass,
  readSpecText,
  runClassFor,
} from "@crewhaus/harness-supervisor";
import { sameRevision, specRevision } from "@crewhaus/ir/policy";
import { readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { harnessRemoved } from "./resume";
import {
  type LeaseOptions,
  SessionError,
  type SessionHead,
  moveSession,
  readSession,
  readSteps,
  transition,
  underLease,
} from "./store";

/** The steps that act on the harness a session made. */
export const MADE_STEPS = ["build", "rehearse", "activate"] as const;
export type MadeStep = (typeof MADE_STEPS)[number];

/** The states in which a session's harness can still be built and rehearsed. */
const UNACTIVATED: ReadonlySet<CreationSessionState> = new Set(["generated", "ready"]);

/** The case a setup writes for its harness's first rehearsal. */
export const SETUP_CASE = "rehearsal_01";

const NOT_MADE = "This setup has no harness yet. Create it first.";
const NOT_THERE = "This setup's harness is not there any more.";

export type HarnessMade = { readonly id: string | null; readonly dir: string };

/** The harness a session made, while it is there; refused in words when it is not. */
export function madeHarness(root: string, crs: string): HarnessMade {
  const { head } = readSession(root, crs);
  if (head.harness === undefined || head.state === "open") {
    throw new SessionError("conflict", NOT_MADE);
  }
  if (harnessRemoved(root, crs) || !existsSync(head.harness.dir)) {
    throw new SessionError("conflict", NOT_THERE);
  }
  return head.harness;
}

// ---------------------------------------------------------------------------
// What the harness's own records say
// ---------------------------------------------------------------------------

type Records = {
  readonly deployments: readonly LedgerRecord[];
  readonly rehearsals: readonly RehearsalRow[];
};

/**
 * A harness's builds and rehearsals, oldest first; `undefined` when either cannot be read. A
 * rehearsal whose process is gone is one that was interrupted, also while its row says it runs.
 */
function recordsOf(dir: string): Records | undefined {
  const [built, rehearsed] = [readDeployments(dir), readRehearsals(dir)];
  if (built.state === "unreadable" || rehearsed.state === "unreadable") return undefined;
  return {
    deployments: built.state === "present" ? built.records : [],
    rehearsals:
      rehearsed.state === "present" ? rehearsed.rows.map((row) => standingRehearsal(row)) : [],
  };
}

/**
 * The build an activation would take: the newest one that waits for it, else the active one. A
 * row a rollback prepared and left waiting is that rollback's.
 */
function currentIn(deployments: readonly LedgerRecord[]): LedgerRecord | undefined {
  return deployments.findLast(
    (row) =>
      row["state"] === "active" || (row["state"] === "prepared" && row["restores"] === undefined),
  );
}

/** {@link currentIn} for a harness's folder. First consumers: the session heads' own commands. */
export function currentBuild(dir: string): LedgerRecord | undefined {
  const records = recordsOf(dir);
  if (records === undefined) {
    throw new SessionError("unavailable", "The builds of this harness cannot be read now.");
  }
  return currentIn(records.deployments);
}

/** The rehearsals of exactly this build, oldest first. */
const rehearsalsOf = (records: Records, build: LedgerRecord): readonly RehearsalRow[] =>
  records.rehearsals.filter((row) => sameRevision(row.artifactDigest, artifactOf(build)?.digest));

/** Whether the saved spec is another one than the build's: what is saved was not built. */
function isStale(dir: string, build: LedgerRecord): boolean {
  const path = findSpecPath(dir);
  const saved = path === undefined ? undefined : readSpecText(path);
  const { specHash } = (build["artifact"] ?? {}) as { readonly specHash?: string };
  return saved === undefined || !sameRevision(specRevision(saved), specHash);
}

const shapeOf = (build: LedgerRecord | undefined): string | undefined => {
  const { shape } = (build?.["artifact"] ?? {}) as { readonly shape?: unknown };
  return typeof shape === "string" ? shape : undefined;
};

const isRehearsable = (shape: string): boolean =>
  (REHEARSABLE_SHAPES as readonly string[]).includes(shape);

/** Whether a harness of this shape keeps running once it is started. */
export const keepsRunning = (shape: string): boolean => isSupervisedClass(runClassFor(shape));

/** The largest file of examples a view reads for the one it shows, and how much of it. */
const EXAMPLES_MAX_BYTES = 1024 * 1024;
const EXAMPLE_SHOWN = 2_000;

function setupExample(dir: string): CreationBuiltView["example"] {
  const file = readRegularFile(join(dir, "eval", "dataset.jsonl"), EXAMPLES_MAX_BYTES);
  if (file.kind !== "read") return null;
  for (const line of file.text.split("\n")) {
    try {
      const row = JSON.parse(line) as { readonly id?: unknown; readonly input?: unknown } | null;
      if (row?.id === SETUP_CASE && typeof row.input === "string") {
        return { id: SETUP_CASE, text: row.input.slice(0, EXAMPLE_SHOWN) };
      }
    } catch {
      // Not an example.
    }
  }
  return null;
}

/** Where in the session's rows a step last began, or -1. */
const lastBegun = (root: string, crs: string, step: MadeStep): number =>
  readSteps(root, crs).findLastIndex((row) => row.step === step && row.to === "working");

/** What became of the start the last activation was asked for, or `null` when none was made. */
const lastStart = (root: string, crs: string): CreationStartEnd | null =>
  readSteps(root, crs).findLast((row) => row.step === "activate" && row.to !== "working")?.start ??
  null;

/**
 * What became of the harness a session made, or `null` while it has none, or none that is
 * there. `shape` is the planned one, for a harness nobody built yet. Pure.
 */
export function builtView(
  root: string,
  head: SessionHead,
  opts: { readonly shape?: string; readonly sandbox?: boolean } = {},
): CreationBuiltView | null {
  const { harness } = head;
  if (head.state === "open" || harness === undefined || !existsSync(harness.dir)) return null;
  if (harnessRemoved(root, head.crs)) return null;
  const records = recordsOf(harness.dir) ?? { deployments: [], rehearsals: [] };
  const build = currentIn(records.deployments);
  const last = build === undefined ? undefined : rehearsalsOf(records, build).at(-1);
  const shape = shapeOf(build) ?? opts.shape ?? "";
  const check = build?.["startCheck"];
  const isBy = (step: MadeStep, cmd: unknown): boolean =>
    cmd !== undefined && cmd === lastCommand(root, head.crs, step);
  return {
    build:
      build === undefined
        ? null
        : {
            deployment: String(build["id"]),
            state: build["state"] === "active" ? "active" : "prepared",
            ...(check === "passed" || check === "failed" ? { startCheck: check } : {}),
            stale: isStale(harness.dir, build),
            byLastStep: isBy("build", build["preparedCmd"]),
          },
    rehearsal:
      last === undefined
        ? null
        : {
            id: last.id,
            state: last.state,
            ...(last.reason !== undefined ? { reason: last.reason } : {}),
            byLastStep: isBy("rehearse", last.cmd),
          },
    triedSinceBuild: lastBegun(root, head.crs, "rehearse") > lastBegun(root, head.crs, "build"),
    rehearsable: isRehearsable(shape),
    runsContinuously: keepsRunning(shape),
    sandbox: opts.sandbox === true,
    example: setupExample(harness.dir),
    start: lastStart(root, head.crs),
  };
}

/**
 * The step a made harness is at: the first that is not done for the build as it is now, or
 * `null` once it was activated, or is gone. Pure.
 */
export function nextMade(root: string, head: SessionHead): MadeStep | null {
  const { harness, state } = head;
  if (harness === undefined || state === "open" || state === "cancelled") return null;
  if (!existsSync(harness.dir) || harnessRemoved(root, head.crs)) return null;
  if (state === "activated") return head.steps["activate"] === "succeeded" ? null : "activate";
  const records = recordsOf(harness.dir);
  const build = records === undefined ? undefined : currentIn(records.deployments);
  if (records === undefined || build === undefined || isStale(harness.dir, build)) return "build";
  if (!isRehearsable(shapeOf(build) ?? "")) return "activate";
  return rehearsalsOf(records, build).some((row) => row.state === "completed")
    ? "activate"
    : "rehearse";
}

// ---------------------------------------------------------------------------
// How a step ended
// ---------------------------------------------------------------------------

/**
 * How the harness's records say a step's command ended. `start` is what became of the start an
 * activation was asked for: it is said, and changes nothing about the activation.
 */
export type StepEnd = {
  readonly state: CreationStepState;
  readonly remedy?: CreationRemedy;
  readonly start?: CreationStartEnd;
};

/** What a rehearsal that did not complete needs from a person, when that is known. */
const REHEARSAL_REMEDIES: Readonly<Record<string, CreationRemedy>> = {
  credentials: "set-model-credential",
  "rehearsal-unsupported": "owner-acknowledgement",
};

/**
 * What the harness's records say of the command `cmd` that ran `step`: how it ended, that it
 * still runs, or `undefined` when they name it nowhere.
 */
export function observedStep(dir: string, step: MadeStep, cmd: string): StepEnd | undefined {
  const records = recordsOf(dir);
  if (records === undefined) return undefined;
  if (step === "rehearse") {
    const row = records.rehearsals.find((r) => r.cmd === cmd);
    if (row === undefined) return undefined;
    if (row.state === "running") return { state: "working" };
    if (row.state === "completed") return { state: "succeeded" };
    const remedy = REHEARSAL_REMEDIES[row.reason ?? ""];
    return remedy === undefined ? { state: "failed" } : { state: "needs-user-action", remedy };
  }
  const field = step === "build" ? "preparedCmd" : "cmd";
  const row = records.deployments.find((r) => r[field] === cmd);
  if (row === undefined) return undefined;
  const red = step === "build" && row["startCheck"] === "failed";
  return { state: red ? "failed" : "succeeded" };
}

type Move = { readonly cmd?: string; readonly job?: string; readonly now?: () => Date };

/** The command a step last ran under, from the session's own rows. */
function lastCommand(root: string, crs: string, step: MadeStep): string | undefined {
  return readSteps(root, crs).findLast((row) => row.step === step && row.cmd !== undefined)?.cmd;
}

/**
 * How a step that lost its process ended, by the harness's records; `undefined` for another
 * step, or when they do not say. Pure.
 */
export function seenStep(root: string, head: SessionHead, step: string): StepEnd | undefined {
  const made = MADE_STEPS.find((name) => name === step);
  const dir = head.harness?.dir;
  if (made === undefined || dir === undefined || !existsSync(dir)) return undefined;
  const cmd = lastCommand(root, head.crs, made);
  return cmd === undefined ? undefined : observedStep(dir, made, cmd);
}

/** Move a step that is at work, or lost its process, to how it ended. */
function endStep(root: string, crs: string, step: MadeStep, end: StepEnd, move: Move): void {
  const at = readSession(root, crs).head.steps[step] ?? "pending";
  if (at === end.state) return;
  // A step that lost its process is at work again before it waits for a person.
  if (at === "unknown" && end.state === "needs-user-action") {
    transition(root, crs, step, "working", move);
  }
  transition(root, crs, step, end.state, {
    ...move,
    ...(end.remedy !== undefined ? { remedy: end.remedy } : {}),
    ...(end.start !== undefined ? { start: end.start } : {}),
  });
}

/** Bring the session itself in line with its harness: `ready` once its build was rehearsed. */
function followHarness(root: string, crs: string, dir: string, move: Move): void {
  const { head } = readSession(root, crs);
  const records = recordsOf(dir);
  if (records === undefined || !UNACTIVATED.has(head.state)) return;
  const by =
    head.steps["activate"] === "succeeded" ? lastCommand(root, crs, "activate") : undefined;
  const isActivated = by !== undefined && records.deployments.some((row) => row["cmd"] === by);
  const build = currentIn(records.deployments);
  const isRehearsed =
    build !== undefined && rehearsalsOf(records, build).some((row) => row.state === "completed");
  if (head.state === "generated" && (isRehearsed || isActivated)) {
    moveSession(root, crs, "ready", move);
  }
  if (isActivated) moveSession(root, crs, "activated", move);
}

/**
 * Bring the steps a stop left open in line with what the harness's records say of the command
 * each ran under, then the session itself. A step they say nothing of stays as it is, for the
 * person to try again. The caller holds the session's lease.
 *
 * First consumers: `resume`, and every step below before it starts.
 */
export function followMade(root: string, crs: string, move: Move = {}): void {
  const { head } = readSession(root, crs);
  const dir = head.harness?.dir;
  if (head.state === "open" || head.state === "cancelled" || dir === undefined) return;
  if (!existsSync(dir)) return;
  for (const step of MADE_STEPS) {
    if (head.steps[step] !== "unknown") continue;
    const seen = seenStep(root, head, step);
    if (seen === undefined || seen.state === "working") continue;
    // It ended as the command it ran under left it, not as the one that found out.
    const ran = lastCommand(root, crs, step);
    endStep(root, crs, step, seen, { ...move, ...(ran !== undefined ? { cmd: ran } : {}) });
  }
  followHarness(root, crs, dir, move);
}

// ---------------------------------------------------------------------------
// Running one
// ---------------------------------------------------------------------------

const WHAT: Readonly<Record<MadeStep, string>> = {
  build: "building your harness",
  rehearse: "rehearsing it",
  activate: "activating it",
};

export type MadeStepOptions = Pick<LeaseOptions, "now" | "homeJob"> & { readonly cmd: string };

/** Begin a step of a held setup as the command `cmd`, and answer how it ended. */
export type BeginStep = (
  cmd: string,
  run: (harness: HarnessMade) => Promise<StepEnd | undefined>,
) => Promise<StepEnd>;

/**
 * Hold a setup for one step on the harness it made. `work` runs with the session held and
 * nothing written yet: it may look, refuse, or begin the step under its receipt. The session is
 * let go once `work` and the step it began have ended.
 *
 * First consumers: {@link runMadeStep}, and an activation, which looks first whether the build
 * is still the one a person was shown.
 */
export function holdMade<T>(
  root: string,
  crs: string,
  step: MadeStep,
  opts: Omit<MadeStepOptions, "cmd">,
  work: (begin: BeginStep) => Promise<T>,
): Promise<T> {
  const { now, homeJob } = opts;
  let begun: { readonly cmd: string; readonly ends: Promise<StepEnd> } | undefined;
  let end: StepEnd | undefined;
  const lease = {
    what: WHAT[step],
    state: "live",
    ...(now !== undefined ? { now } : {}),
    ...(homeJob === true ? { homeJob } : {}),
    command: {
      kind: `creation.${step}`,
      get cmd() {
        return begun?.cmd;
      },
      did: () => end?.state === "succeeded",
    },
  } as const;
  const begin: BeginStep = (cmd, run) => {
    const move: Move = { cmd, ...(now !== undefined ? { now } : {}) };
    followMade(root, crs, move);
    const { head } = readSession(root, crs);
    const harness = madeHarness(root, crs);
    if (step !== "activate" && !UNACTIVATED.has(head.state)) {
      throw new SessionError(
        "illegal",
        "This harness was activated. Build and rehearse it on its Deployments page.",
      );
    }
    transition(root, crs, step, "working", move);
    const ended = (said: StepEnd | undefined): StepEnd => {
      const seen = said ?? observedStep(harness.dir, step, cmd);
      // At work with nobody running it any more: it was stopped part way.
      end = seen === undefined || seen.state === "working" ? { state: "failed" } : seen;
      endStep(root, crs, step, end, move);
      followHarness(root, crs, harness.dir, move);
      return end;
    };
    let going: Promise<StepEnd | undefined>;
    try {
      going = run(harness);
    } catch (err) {
      endStep(root, crs, step, { state: "failed" }, move);
      throw err;
    }
    const ends = going.then(ended, (err: unknown) => {
      endStep(root, crs, step, { state: "failed" }, move);
      throw err;
    });
    // Heard below, once `work` has ended too.
    ends.catch(() => {});
    begun = { cmd, ends };
    return ends;
  };
  const over = async (working: Promise<T>): Promise<T> => {
    try {
      return await working;
    } finally {
      await begun?.ends;
    }
  };
  // What `work` throws before it waits for anything is thrown from here, with nothing begun.
  return underLease(root, crs, lease, () => over(work(begin)));
}

/**
 * Run one step on the harness a session made, holding the session until it ended. `run` starts
 * the work and resolves when it is over; the harness's records then say how it ended, unless
 * `run` answers that itself. Everything up to the start is done when this returns: a session
 * that is busy, has no harness, or was activated already is refused at once, and so is a start
 * that `run` throws, which leaves the step to be tried again.
 *
 * First consumers: Home's `creation.build`, `.rehearse` and `.activate`, and the `crewhaus
 * create` verbs of the same names.
 */
export function runMadeStep(
  root: string,
  crs: string,
  step: MadeStep,
  opts: MadeStepOptions,
  run: (harness: HarnessMade) => Promise<StepEnd | undefined>,
): Promise<StepEnd> {
  const { cmd, ...hold } = opts;
  return holdMade(root, crs, step, hold, (begin) => begin(cmd, run));
}

/**
 * A person activated the build: the session follows at once, whatever becomes of the packages
 * and the start that come after it. Called inside `run` of an `activate` step.
 */
export function markActivated(root: string, crs: string, move: Move): void {
  const { head } = readSession(root, crs);
  if (head.state === "generated") moveSession(root, crs, "ready", move);
  if (head.state !== "activated") moveSession(root, crs, "activated", move);
}
