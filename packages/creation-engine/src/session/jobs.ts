/**
 * The workspace jobs a creation session runs: discovery, link reads and reflection. Each
 * runs only the engine's tool-less functions in the session's `work/` folder, and never an
 * agent loop.
 */
import type { CreationStepState } from "@crewhaus/control-contract";
import type { CompletePort } from "../reflect";
import { type DiscoverDeps, discoverSources } from "./sources";
import { reflectStep } from "./steps";
import { SessionError, readSession, transition } from "./store";

/** The job suffixes `crewhaus create _job` takes, by job kind. */
export const CREATION_JOB_SUFFIXES = Object.freeze({
  "creation-discover": "discover",
  "creation-fetch": "fetch",
  "creation-reflect": "reflect",
} as const);
export type CreationJobSuffix = (typeof CREATION_JOB_SUFFIXES)[keyof typeof CREATION_JOB_SUFFIXES];

export function isCreationJobSuffix(value: unknown): value is CreationJobSuffix {
  return (Object.values(CREATION_JOB_SUFFIXES) as readonly unknown[]).includes(value);
}

export type JobDeps = DiscoverDeps & {
  readonly complete?: CompletePort;
  readonly released?: boolean;
  readonly cmd?: string;
  readonly job?: string;
};

export type JobAnswer = {
  readonly step: "discover" | "reflect";
  readonly state: CreationStepState;
  readonly detail?: string;
};

/** Run one job to its step's result, written before it is answered. */
export async function runCreationJob(
  root: string,
  crs: string,
  suffix: CreationJobSuffix,
  deps: JobDeps,
): Promise<JobAnswer> {
  const { head } = readSession(root, crs);
  if (head.state !== "open") throw new SessionError("illegal", "This session is not open.");
  const move = {
    ...(deps.cmd !== undefined ? { cmd: deps.cmd } : {}),
    ...(deps.job !== undefined ? { job: deps.job } : {}),
  };
  if (suffix === "reflect") {
    const answer = await reflectStep(root, crs, {
      ...move,
      ...(deps.complete !== undefined ? { complete: deps.complete } : {}),
      ...(deps.released !== undefined ? { released: deps.released } : {}),
    });
    return {
      step: "reflect",
      state: answer.head.steps["reflect"] ?? "unknown",
      ...(answer.reason !== undefined ? { detail: answer.reason } : {}),
    };
  }
  transition(root, crs, "discover", "working", move);
  try {
    const found = await discoverSources(
      root,
      crs,
      suffix === "fetch" ? { ...deps, only: ["url"] } : deps,
    );
    transition(root, crs, "discover", "succeeded", move);
    return {
      step: "discover",
      state: "succeeded",
      detail: `${found.included} read, ${found.omitted} left out`,
    };
  } catch (err) {
    transition(root, crs, "discover", "failed", move);
    return { step: "discover", state: "failed", detail: (err as Error).message.slice(0, 200) };
  }
}
