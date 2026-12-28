/**
 * `crewhaus runs resume <grun_…> --decision <decision> [--checkpoint <ckpt_…>]`: settle a
 * compiled graph run's pause. The run says in its own record that it waits and where; its
 * build is started with the decision through the same supervisor `crewhaus runs create`
 * uses, bound to that pause: the build's own engine resumes the run only at the checkpoint
 * this command saw waiting (or the one `--checkpoint` names), checks the decision before the
 * paused node reads it, and takes the one resume of that pause. The new run names the run that
 * paused (`continues`) and carries its marks from its first row on.
 *
 * Refused before anything starts: a run that is not waiting, or not at the pause named, one
 * that was already decided,
 * a harness with no build or one too old, a harness that takes no new work, a command
 * an agent's tool started, and one Home runs for someone it did not decide is the owner,
 * unless it is the job Home queued for this decision. A refusal writes nothing.
 *
 * As that job, it acts for whoever submitted the command that job carries out: the
 * resume and the run it starts name that person, the credential and the sign-in session they
 * came through, so the start is checked for them and a revocation of theirs reaches the run.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_ROOT_DIR,
  type GraphRunMeta,
  createCheckpointStore,
  resumeClaimName,
} from "@crewhaus/checkpoint-store";
import {
  EXIT_FOR_ERROR,
  type ErrorCode,
  GRAPH_CHECKPOINT_ID_RE,
  isId,
  mintRunId,
  parseActor,
} from "@crewhaus/control-contract";
import { append, runMarkFieldsOf, runsLedger } from "@crewhaus/control-records";
import {
  API_RUN_NOT_ALLOWED_MESSAGE,
  type ControlService,
  type RunHome,
  START_PERMISSION,
  continuedRunOf,
  intakeRefusal,
  outcomeOf,
  runBundleRefusal,
  runRefOf,
  withdrawQueued,
} from "@crewhaus/control-service";
import type { StartResult } from "@crewhaus/harness-supervisor";
import {
  HOME_JOB_COMMAND_ENV,
  HOME_JOB_ENV,
  RUNS_RESUME_JOB_KIND,
} from "@crewhaus/harness-supervisor/job-kinds";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import type { ResolvedHarness } from "./daemon-cmd";
import { homeLeaseOf } from "./mutating-lease";
import { notAPerson } from "./owner-check";
import { printable } from "./printable";

/** A decision's most bytes: it is one argument of the build's command line. */
export const GRAPH_DECISION_MAX_BYTES = 4 * 1024;

/** What a command an agent's tool started is told. */
export const GRAPH_RESUME_AGENT_REFUSAL =
  "This command was started by an agent's tool; a person decides a paused run.";

type Out = { readonly lines: readonly string[]; readonly exitCode: number };

export type GraphResumeDeps = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly resolve: (raw: string | undefined) => ResolvedHarness;
  readonly control: () => ControlService;
  readonly home: (dir: string) => RunHome;
  /** The harness's id, made when it has none. */
  readonly harnessId: (dir: string) => string;
  readonly now: () => number;
};

/** Whether a command was started by an agent's tool, which decides nothing. */
export function fromAgentTool(env: Readonly<Record<string, string | undefined>>): boolean {
  const marker = env[AGENT_TOOL_ENV];
  return marker !== undefined && marker !== "";
}

/**
 * Why a decision is not one, or `undefined`: the build reads it as one argument, so it has
 * some text, starts with no dash and is short.
 */
export function graphDecisionProblem(decision: string | undefined): string | undefined {
  if (decision === undefined || decision.trim() === "") {
    return "name the decision with --decision (approve or reject, or words the next step reads)";
  }
  if (decision.startsWith("-")) return "a decision does not start with a dash";
  if (decision.includes("\u0000") || Buffer.byteLength(decision, "utf8") > GRAPH_DECISION_MAX_BYTES)
    return "a decision is text of at most 4 KiB";
  return undefined;
}

/**
 * Why a command does not decide a paused run in `harnessDir`, or `undefined` when it may: a
 * person decides one, so a command Home runs for someone it did not decide is the owner does
 * not ({@link notAPerson}). The one that does is the job Home queues for a decision a person
 * made ({@link RUNS_RESUME_JOB_KIND}): the lease Home holds for it now ({@link homeLeaseOf})
 * records that kind and the receipt this command carries out.
 */
function notDeciding(env: GraphResumeDeps["env"], harnessDir: string): string | undefined {
  const reason = notAPerson(env);
  if (reason === undefined) return undefined;
  const lease = homeLeaseOf(harnessDir, env);
  const queued =
    lease?.kind === RUNS_RESUME_JOB_KIND &&
    lease.cmd !== undefined &&
    lease.cmd === env[HOME_JOB_COMMAND_ENV];
  return queued ? undefined : reason;
}

/** Who a resume is submitted as, and what they came through. */
type Submitter = {
  readonly actor?: string;
  readonly credentialRef?: string;
  readonly sessionRef?: string;
};

/**
 * Who a resume acts for: nobody but this computer's user from a terminal, and in a job Home
 * queued whoever submitted the command the job carries out, read from its receipt. A receipt
 * that names this computer's user, and no principal, is carried out as that user, as from a
 * terminal: a command is submitted as a principal or a system actor, or as nobody else.
 * `undefined` when the job names a command that is not being carried out in this harness, or
 * whose submitter cannot be told.
 */
function submitterOf(
  env: GraphResumeDeps["env"],
  control: ControlService,
  harnessDir: string,
): Submitter | undefined {
  const cmd = env[HOME_JOB_COMMAND_ENV];
  if (env[HOME_JOB_ENV] !== "1" || cmd === undefined || cmd === "") return {};
  const receipt = isId("cmd", cmd) ? control.commands.get({ harness: harnessDir }, cmd) : undefined;
  if (receipt === undefined || receipt.state !== "running") return undefined;
  const form = parseActor(receipt.actor)?.form;
  if (form === "stored-local") return {};
  if (form !== "principal" && form !== "system") return undefined;
  return {
    actor: receipt.actor,
    ...(receipt.credentialRef !== undefined ? { credentialRef: receipt.credentialRef } : {}),
    ...(receipt.sessionRef !== undefined ? { sessionRef: receipt.sessionRef } : {}),
  };
}

type Waiting =
  | {
      readonly state: "waiting";
      readonly ckpt: string;
      /** The run the pause was written in, and its root, as the record names them. */
      readonly run?: string;
      readonly root?: string;
    }
  | { readonly state: "decided" | "not-waiting" | "unknown" | "unreadable" };

/**
 * Whether a graph run waits for a decision, from its own record. Creates nothing. With
 * `at`, whether it waits at that pause: one already resumed is `decided`, and a run that
 * waits somewhere else is `not-waiting` there.
 */
export async function graphRunWaiting(
  harnessDir: string,
  grun: string,
  at?: string,
): Promise<Waiting> {
  const rootDir = join(harnessDir, DEFAULT_ROOT_DIR);
  // The store makes its folder when it opens: one that is not there holds no run.
  if (!existsSync(join(rootDir, grun, "_meta.json"))) return { state: "unknown" };
  let meta: GraphRunMeta | undefined;
  try {
    meta = await createCheckpointStore({ rootDir }).meta(grun);
  } catch {
    return { state: "unreadable" };
  }
  const taken = (ckpt: string | undefined): boolean => {
    if (ckpt === undefined) return false;
    try {
      return existsSync(join(rootDir, grun, resumeClaimName(ckpt)));
    } catch {
      return false;
    }
  };
  const ckpt = meta?.pendingHitl?.checkpointId;
  if (at !== undefined && at !== ckpt) return { state: taken(at) ? "decided" : "not-waiting" };
  if (ckpt === undefined) return { state: taken(meta?.head) ? "decided" : "not-waiting" };
  if (taken(ckpt)) return { state: "decided" };
  const { run, root } = meta?.pendingHitl ?? {};
  return {
    state: "waiting",
    ckpt,
    ...(run !== undefined ? { run } : {}),
    ...(root !== undefined ? { root } : {}),
  };
}

export type GraphResumeRequest = {
  readonly grun: string;
  readonly decision: string | undefined;
  /** The pause the person decided. Absent: the one the run waits at as this command reads it. */
  readonly checkpoint?: string | undefined;
  readonly harness: string | undefined;
};

export type GraphResumeAnswer =
  | { readonly ok: true; readonly runId: string; readonly receipt: string }
  | {
      readonly ok: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly verb?: string;
      readonly receipt?: string;
    };

/** Start the build that settles one pause, or why it was not started. */
export async function startGraphResume(
  request: GraphResumeRequest,
  deps: GraphResumeDeps,
): Promise<GraphResumeAnswer> {
  const { grun, decision } = request;
  const refuse = (code: ErrorCode, message: string, verb?: string): GraphResumeAnswer => ({
    ok: false,
    code,
    message,
    ...(verb !== undefined ? { verb } : {}),
  });
  if (fromAgentTool(deps.env)) return refuse("forbidden", GRAPH_RESUME_AGENT_REFUSAL);
  const problem = graphDecisionProblem(decision);
  if (decision === undefined || problem !== undefined) {
    return refuse("invalid", problem ?? "name the decision with --decision");
  }
  const at = request.checkpoint;
  if (at !== undefined && !GRAPH_CHECKPOINT_ID_RE.test(at)) {
    return refuse("invalid", "--checkpoint names a pause: ckpt_ and 16 hex");
  }
  const harness = deps.resolve(request.harness);
  const notDecided = notDeciding(deps.env, harness.dir);
  if (notDecided !== undefined) return refuse("forbidden", notDecided);
  if (harness.target !== "graph") {
    return refuse("unsupported", `${harness.dir} is a ${harness.target} harness, not a graph`);
  }
  const refused = intakeRefusal(harness.dir) ?? runBundleRefusal(harness.dir, "graph");
  if (refused !== undefined) return refuse(refused.code, refused.message, refused.verb);
  const waiting = await graphRunWaiting(harness.dir, grun, at);
  switch (waiting.state) {
    case "waiting":
      break;
    case "decided":
      return at !== undefined
        ? refuse("already_decided", `the pause at ${at} in ${grun} was already decided`)
        : refuse("already_decided", `${grun} was already decided; it is resumed once`);
    case "not-waiting":
      return at !== undefined
        ? refuse("conflict", `${grun} is not waiting at ${at}`)
        : refuse("conflict", `${grun} is not waiting for a decision`);
    case "unreadable":
      return refuse("unavailable", `the record of ${grun} could not be read`);
    default:
      return refuse("not_found", `no graph run ${grun} in ${harness.dir}`);
  }
  const startRunJob = deps.home(harness.dir).startRunJob;
  if (startRunJob === undefined) return refuse("unavailable", "nothing here can start it");
  const control = deps.control();
  const submitter = submitterOf(deps.env, control, harness.dir);
  if (submitter === undefined) {
    return refuse("unavailable", "the command Home queued this for could not be read");
  }
  const id = deps.harnessId(harness.dir);
  const runId = mintRunId();
  const answer = await control.commands.submit<{ readonly problem?: string }>(
    {
      kind: "graphs.resume",
      target: `home/harness/${id}`,
      ledger: { harness: harness.dir },
      via: "cli",
      ...submitter,
      body: { grun, ckpt: waiting.ckpt, decision },
    },
    async (receipt, check) => {
      const notStarted = (message: string, code: "unavailable" | "disabled" = "unavailable") => ({
        settle: { state: "failed" as const, outcome: outcomeOf(code) },
        value: { problem: message },
      });
      const mayStart = (): boolean => check(START_PERMISSION);
      const notAllowed = () => {
        withdrawQueued(harness.dir, runId, receipt);
        return {
          settle: { state: "rejected" as const, outcome: outcomeOf("forbidden") },
          value: { problem: API_RUN_NOT_ALLOWED_MESSAGE },
        };
      };
      const { continues, marks } = continuedRunOf(harness.dir, {
        harness: id,
        runId,
        saved: waiting,
        now: deps.now(),
      });
      const marked = marks === undefined ? undefined : runMarkFieldsOf(marks);
      if (marked?.ok === false) return notStarted(`its run could not be marked (${marked.reason})`);
      const queued = append(runsLedger(harness.dir), {
        id: runId,
        state: "queued",
        at: new Date(deps.now()).toISOString(),
        trigger: { kind: "api" },
        by: receipt.actor,
        ...(receipt.credentialRef !== undefined ? { byCredential: receipt.credentialRef } : {}),
        ...(receipt.sessionRef !== undefined ? { bySession: receipt.sessionRef } : {}),
        cmd: receipt.id,
        ...(continues !== undefined ? { continues } : {}),
        ...marked?.fields,
      });
      if (!queued.ok) return notStarted(`its run could not be recorded (${queued.code})`);
      // Asked once the row is on the ledger, and again when the start answers no.
      if (!mayStart()) return notAllowed();
      let started: StartResult;
      try {
        started = await startRunJob(
          harness.dir,
          { runId, graphResume: { grun, ckpt: waiting.ckpt, decision } },
          mayStart,
        );
      } catch (err) {
        started = { ok: false, reason: "plan-failed", stage: "spawn", error: err as Error };
      }
      if (!started.ok && !mayStart()) return notAllowed();
      if (!started.ok) {
        withdrawQueued(harness.dir, runId, receipt);
        return notStarted(
          "error" in started ? started.error.message : started.reason,
          started.reason === "disabled" ? "disabled" : "unavailable",
        );
      }
      return {
        settle: {
          state: "succeeded",
          effects: [{ kind: "run", ref: runRefOf(id, runId), status: "done" }],
        },
        value: {},
      };
    },
  );
  if (!answer.ok) return refuse(answer.refusal.code, answer.refusal.message);
  const receipt = answer.receipt.id;
  if (answer.replayed || answer.value === undefined) {
    return { ok: false, code: "conflict", message: "this was already submitted", receipt };
  }
  const { problem: notStarted } = answer.value;
  return notStarted === undefined
    ? { ok: true, runId, receipt }
    : {
        ok: false,
        code: answer.receipt.state === "rejected" ? "forbidden" : "unavailable",
        message: `${grun} was not resumed: ${notStarted}`,
        receipt,
      };
}

export async function runGraphResume(
  request: GraphResumeRequest,
  deps: GraphResumeDeps,
): Promise<Out> {
  const answer = await startGraphResume(request, deps);
  const lines = answer.ok
    ? [`${request.grun} resumes as run ${answer.runId}`, `  receipt ${answer.receipt}`]
    : [
        `runs resume: ${answer.message}`,
        ...(answer.verb !== undefined ? [`  try: ${answer.verb}`] : []),
        ...(answer.receipt !== undefined ? [`  receipt ${answer.receipt}`] : []),
      ];
  return {
    lines: lines.map(printable),
    exitCode: answer.ok ? 0 : (EXIT_FOR_ERROR[answer.code] ?? 1),
  };
}
