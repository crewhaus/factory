/**
 * The workspace jobs a creation session runs: discovery, link reads and reflection. Each
 * runs only the engine's tool-less functions in the session's `work/` folder, under the
 * session's lease, and never an agent loop.
 */
import type { CreationStepState } from "@crewhaus/control-contract";
import type { CompletePort } from "../reflect";
import { type DiscoverDeps, discoverSources } from "./sources";
import { reflectStep } from "./steps";
import { transition, underLease } from "./store";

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
  /** Home runs it, and stops it when the session is cancelled there. */
  readonly homeJob?: boolean;
};

export type JobAnswer = {
  readonly step: "discover" | "reflect";
  readonly state: CreationStepState;
  readonly detail?: string;
};

const WHAT: Readonly<Record<CreationJobSuffix, string>> = Object.freeze({
  discover: "reading your sources",
  fetch: "reading your links",
  reflect: "reading what you gave it",
});

/** Links that are read while other sources wait are all a link read was asked for. */
const FINISHED: ReadonlySet<CreationStepState> = new Set(["succeeded", "pending"]);

/**
 * Run one job to its step's result, written before it is answered. Discovery succeeds once
 * every included source has been tried; a run that read only some kinds leaves the step
 * `pending` while others wait.
 */
export async function runCreationJob(
  root: string,
  crs: string,
  suffix: CreationJobSuffix,
  deps: JobDeps,
): Promise<JobAnswer> {
  const move = {
    ...(deps.cmd !== undefined ? { cmd: deps.cmd } : {}),
    ...(deps.job !== undefined ? { job: deps.job } : {}),
  };
  const command = {
    kind: suffix === "reflect" ? "creation.reflect" : "creation.discover",
    cmd: deps.cmd,
    did: (answer: JobAnswer) => FINISHED.has(answer.state),
  } as const;
  const homeJob = deps.homeJob === true;
  const run = async (): Promise<JobAnswer> => {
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
      const detail = `${found.read} read, ${found.omitted} left out`;
      if (found.remedy !== undefined) {
        const remedy = { ...move, remedy: found.remedy };
        transition(root, crs, "discover", "needs-user-action", remedy);
        return { step: "discover", state: "needs-user-action", detail };
      }
      const state = found.untried === 0 ? "succeeded" : "pending";
      transition(root, crs, "discover", state, move);
      return { step: "discover", state, detail };
    } catch {
      // The reason may name a path or a link, so it stays out of what is answered.
      transition(root, crs, "discover", "failed", move);
      return { step: "discover", state: "failed", detail: "Reading the sources stopped early." };
    }
  };
  return underLease(root, crs, { what: WHAT[suffix], homeJob, command }, run);
}
