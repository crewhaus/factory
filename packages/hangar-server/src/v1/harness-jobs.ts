/**
 * The jobs that make a harness ready to run, queued by the operations that name them: a build,
 * a rehearsal of one, and the packages of the build a person activated. Each command line comes
 * from a closed builder (`job-kinds.ts`). A job a person types for a rehearsal goes through a
 * `0600` file this module names, never through a command line. The command removes it as it reads
 * it; Home removes it when the job ended, and at its next start when neither came to that.
 */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CommandReceipt } from "@crewhaus/control-contract";
import { outcomeOf } from "@crewhaus/control-service";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import type { JobRecord } from "@crewhaus/harness-supervisor";
import {
  INSTALL_JOB_KIND,
  REHEARSAL_INPUT_DIR,
  REHEARSE_JOB_KIND,
  type RehearseJob,
  installJobArgv,
  rehearsalInputFile,
  rehearseJobArgv,
} from "@crewhaus/harness-supervisor/job-kinds";
import { ensureDirContained, resolveContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import type { V1Context } from "./context";
import { V1Error } from "./errors";
import { acceptedAnswer, submitCommand } from "./submit";

/** One job to queue. `needs` is asked again of whoever sent it, right before it starts. */
export type HarnessJobAsk = {
  readonly kind: string;
  readonly argv: readonly string[];
  readonly needs: readonly string[];
};

export type StartedJob = {
  readonly jobId: string;
  readonly state: string;
  /** The job as it ended, once it has; `undefined` when Home does not hold it any more. */
  readonly ended: Promise<JobRecord | undefined>;
};

/** The command a person runs in the harness folder instead, when this Home starts no jobs. */
const typed = (argv: readonly string[]): string => ["crewhaus", ...argv].join(" ");

/**
 * Queue one job under a receipt, which the job moves, and by which whoever sent it is asked for
 * again before it starts. Refused in words when it cannot be queued.
 */
export function startHarnessJob(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  job: HarnessJobAsk,
  receipt: CommandReceipt,
): StartedJob {
  const submit = ctx.deps.submitItemJob;
  if (submit === undefined) {
    throw new V1Error({
      status: 501,
      code: "not_served",
      reason: "no_jobs",
      message: "This Home starts no jobs, so it cannot do this. Run it from the harness folder.",
      ...(job.argv[1]?.startsWith("_") === true ? {} : { verb: typed(job.argv) }),
    });
  }
  let record: JobRecord;
  try {
    record = submit(
      entry,
      { kind: job.kind, argv: job.argv, needs: [...job.needs] },
      { commandId: receipt.id, by: receipt.actor },
    );
  } catch (err) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "job_refused",
      message: `That could not be queued: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  const ended = ctx.deps.jobEnded?.(record.jobId) ?? Promise.resolve(undefined);
  return { jobId: record.jobId, state: record.state, ended };
}

/**
 * Queue one job as a command on a harness: the operation's own, or one of `kind`. What it cannot
 * be queued for is thrown, with the receipt that says so.
 */
async function commandJob(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  start: (receipt: CommandReceipt) => StartedJob,
  kind?: string,
) {
  const submitted = await submitCommand<{ job?: StartedJob; refused?: V1Error }>(ctx, {
    ...(kind !== undefined ? { kind } : {}),
    target: `home/harness/${entry.id}`,
    ledger: { harness: dir },
    effect: async (receipt) => {
      try {
        // No settlement here: the job moves the receipt when it ends.
        return { value: { job: start(receipt) } };
      } catch (err) {
        if (!(err instanceof V1Error)) throw err;
        return {
          settle: { state: "rejected", outcome: outcomeOf("conflict") },
          value: { refused: err },
        };
      }
    },
  });
  const { refused, job } = submitted.value ?? {};
  if (refused !== undefined) {
    throw new V1Error({
      ...refused.input,
      details: { ...(refused.input.details ?? {}), receipt: submitted.receipt },
    });
  }
  return { submitted, job };
}

/** Queue one job as the operation's own command on a harness, and answer its receipt. */
export async function submitHarnessJob(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  start: (receipt: CommandReceipt) => StartedJob,
) {
  const { submitted, job } = await commandJob(ctx, entry, dir, start);
  return acceptedAnswer(submitted, job !== undefined ? { job: job.jobId } : {}, dir);
}

/**
 * Queue the installation of the active build's packages, as a command of its own in the harness's
 * history. It comes before a start, so whoever asked must still be allowed both when it runs.
 */
export async function submitInstall(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
): Promise<{ readonly cmd: string; readonly job: StartedJob }> {
  // The request's key is its own command's: this is another one.
  const { idempotency: _its, ...own } = ctx;
  const ask = {
    kind: INSTALL_JOB_KIND,
    argv: installJobArgv(),
    needs: ["h.deploy", "h.control"],
  };
  const { submitted, job } = await commandJob(
    { ...own, body: {} },
    entry,
    dir,
    (receipt) => startHarnessJob(ctx, entry, ask, receipt),
    "deployments.install",
  );
  if (job === undefined) throw new Error("an installation was not queued");
  return { cmd: submitted.receipt.id, job };
}

/** What a rehearsal is asked for: a case or a typed job, what it may run, and for how many jobs. */
export type RehearseAsk = Omit<RehearseJob, "deployment" | "inputOf"> & { readonly input?: string };

/** A request's rehearsal, checked: one job at most, and a sandbox only where there is one. */
export function rehearseAskOf(ctx: V1Context, dir: string): RehearseAsk {
  const body = ctx.body as RehearseAsk;
  if (body.case !== undefined && body.input !== undefined) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "Give one of the harness's examples or a job in your own words, not both.",
      details: { field: "input" },
    });
  }
  if (body.input !== undefined && body.input.trim() === "") {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "Type what it should do.",
      details: { field: "input" },
    });
  }
  if (body.code === "sandbox" && ctx.deps.sandboxFor?.(dir) !== true) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "no_sandbox",
      message: "No sandbox is set up here, so no code can run in one.",
      details: { field: "code" },
    });
  }
  return body;
}

/** A typed job this old belongs to a command that never ran it. */
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1000;

/** Remove the typed jobs in a folder that `isLeft` says nobody will read. */
function dropInputs(dir: string, isLeft: (path: string, name: string) => boolean): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    if (isLeft(path, name)) rmSync(path, { force: true });
  }
}

const dropOldInputs = (dir: string, now: number): void =>
  dropInputs(dir, (path) => {
    const left = lstatSync(path, { throwIfNoEntry: false });
    return left !== undefined && now - left.mtimeMs > LEFT_BEHIND_MS;
  });

/**
 * Remove every typed job in a harness that no job in `waiting`, by command, is still to read. A
 * folder that is a link, or is reached through one, is somewhere else and is left alone.
 *
 * First consumer: Home's start, once its queue is back.
 */
export function dropLeftInputs(harnessDir: string, waiting: ReadonlySet<string>): void {
  const at = resolveContained(harnessDir, REHEARSAL_INPUT_DIR, { followLeaf: false });
  if (!at.ok || lstatSync(at.real, { throwIfNoEntry: false })?.isDirectory() !== true) return;
  dropInputs(at.real, (_path, name) => !waiting.has(name.replace(/\.txt$/, "")));
}

/** Keep a typed job where the rehearsal's command reads it, and answer how to remove it. */
function keepInput(ctx: V1Context, dir: string, cmd: string, text: string): () => void {
  const file = rehearsalInputFile(cmd);
  const made = ensureDirContained(dir, REHEARSAL_INPUT_DIR, { mode: 0o700, symlinks: "refuse" });
  if (made.ok) dropOldInputs(made.real, ctx.deps.now());
  const wrote = made.ok ? writeFileSafe(dir, file, text, { overwrite: true, mode: 0o600 }) : made;
  if (!wrote.ok) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "not_written",
      message:
        "What you typed could not be kept for the rehearsal. Check the disk, then try again.",
    });
  }
  return () => rmSync(join(dir, file), { force: true });
}

/** Queue one rehearsal of `deployment` under a receipt. */
export function startRehearsal(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  deployment: string,
  ask: RehearseAsk,
  receipt: CommandReceipt,
): StartedJob {
  const { input, ...rest } = ask;
  const forget = input === undefined ? () => {} : keepInput(ctx, dir, receipt.id, input);
  try {
    const job = {
      kind: REHEARSE_JOB_KIND,
      argv: rehearseJobArgv({
        ...(rest.case !== undefined ? { case: rest.case } : {}),
        ...(rest.code !== undefined ? { code: rest.code } : {}),
        ...(rest.jobsPerWeek !== undefined ? { jobsPerWeek: rest.jobsPerWeek } : {}),
        ...(input !== undefined ? { inputOf: receipt.id } : {}),
        deployment,
      }),
      needs: ["h.eval.run"],
    };
    const started = startHarnessJob(ctx, entry, job, receipt);
    void started.ended.then(forget, forget);
    return started;
  } catch (err) {
    forget();
    throw err;
  }
}
