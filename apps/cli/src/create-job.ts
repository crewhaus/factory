/**
 * `crewhaus create _job <discover|fetch|reflect> <session>`: the command Home runs as a
 * creation job. It reads only what the session names, writes only the session's own records,
 * and runs no agent: nothing here loads a runtime, a harness's tools, its memory or its
 * skills. A person never types it; `crewhaus create discover` does the same work.
 *
 * Only Home's job runner starts it, so it refuses without the marker Home sets.
 */
import { join } from "node:path";
import { isId } from "@crewhaus/control-contract";
import {
  type CreationJobSuffix,
  type JobAnswer,
  type JobDeps,
  credentialFrom,
  readSession,
  runCreationJob,
} from "@crewhaus/creation-engine/session";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { HOME_JOB_ENV } from "@crewhaus/harness-supervisor/job-kinds";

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

export async function runCreateJob(
  argv: readonly string[],
  deps: { readonly env?: Env } = {},
): Promise<CreateJobOutput> {
  const env = deps.env ?? process.env;
  if (env[HOME_JOB_ENV] !== "1") {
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
    });
  } catch (err) {
    return { lines: [err instanceof Error ? err.message : String(err)], exitCode: 1 };
  }
  return { lines: [jobLine(answer)], exitCode: answer.state === "failed" ? 1 : 0 };
}
