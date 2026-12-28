/**
 * `crewhaus create _job <discover|fetch|reflect> <session>`: the command Home runs as a
 * creation job. It reads only what the session names, writes only the session's own records,
 * and runs no agent: nothing here loads a runtime, a harness's tools, its memory or its
 * skills. A person never types it; `crewhaus create discover` does the same work.
 *
 * It runs only as a job Home queued: it refuses unless Home names both the job and the command
 * the job carries out, and first of all when an agent's tool started it.
 */
import { join } from "node:path";
import { EXIT_FOR_ERROR, isId } from "@crewhaus/control-contract";
import {
  type CreationJobSuffix,
  type JobAnswer,
  type JobDeps,
  credentialFrom,
  readSession,
  runCreationJob,
} from "@crewhaus/creation-engine/session";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import {
  AGENT_TOOL_ENV,
  HOME_JOB_COMMAND_ENV,
  HOME_JOB_ENV,
} from "@crewhaus/harness-supervisor/job-kinds";

type Env = Readonly<Record<string, string | undefined>>;

const SUFFIXES: readonly CreationJobSuffix[] = ["discover", "fetch", "reflect"];

/** What reading a session's sources needs, from Home's records and this environment. */
export function creationDeps(hangarRoot: string, crs: string, env: Env): JobDeps {
  const { head } = readSession(join(hangarRoot, "creation"), crs);
  return {
    env,
    by: head.createdBy ?? "sys:executor",
    // Only someone who manages Home's harnesses starts a session or adds a folder to one.
    mayReadFolders: true,
    credentialOf: credentialFrom(hangarRoot),
  };
}

/** How a finished step reads in one line. */
export function jobLine(answer: JobAnswer): string {
  const detail = answer.detail !== undefined ? `: ${answer.detail}` : "";
  return `${answer.step} ${answer.state}${detail}`;
}

export type CreateJobOutput = { readonly lines: readonly string[]; readonly exitCode: number };

/** What a command that changes a session answers when an agent's tool started it. */
export function agentToolRefusal(
  verb: string,
  env: Env,
  family = "create",
): CreateJobOutput | undefined {
  if ((env[AGENT_TOOL_ENV] ?? "") === "") return undefined;
  return {
    lines: [`${family} ${verb}: this command was started by an agent's tool; a person does this`],
    exitCode: EXIT_FOR_ERROR.forbidden,
  };
}

export async function runCreateJob(
  argv: readonly string[],
  deps: { readonly env?: Env } = {},
): Promise<CreateJobOutput> {
  const env = deps.env ?? process.env;
  const byTool = agentToolRefusal("_job", env);
  if (byTool !== undefined) return byTool;
  const cmd = env[HOME_JOB_COMMAND_ENV];
  if (env[HOME_JOB_ENV] !== "1" || cmd === undefined || !isId("cmd", cmd)) {
    return {
      lines: ["create _job: Home runs this for you; use `crewhaus create discover <session>`"],
      exitCode: 1,
    };
  }
  const [suffix, crs, ...rest] = argv;
  const step = SUFFIXES.find((name) => name === suffix);
  if (step === undefined || crs === undefined || !isId("crs", crs) || rest.length > 0) {
    return { lines: ["create _job: the job is not one Home starts"], exitCode: 1 };
  }
  const hangarRoot = resolveHangarRoot(env);
  let answer: JobAnswer;
  try {
    const complete =
      step === "reflect"
        ? await (await import("./create-model")).homeModelPort(hangarRoot, env)
        : undefined;
    answer = await runCreationJob(join(hangarRoot, "creation"), crs, step, {
      ...creationDeps(hangarRoot, crs, env),
      ...(complete !== undefined ? { complete } : {}),
      cmd,
      homeJob: true,
    });
  } catch (err) {
    return { lines: [err instanceof Error ? err.message : String(err)], exitCode: 1 };
  }
  return { lines: [jobLine(answer)], exitCode: answer.state === "failed" ? 1 : 0 };
}
