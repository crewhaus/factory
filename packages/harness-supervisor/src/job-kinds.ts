/**
 * The job vocabulary: which jobs a manager may submit, and the `crewhaus`
 * argv each one runs. A CLOSED vocabulary — an HTTP body names a kind and a
 * few shape-checked options, and this module alone turns them into a command
 * line, so a request can never append a flag (or a second command) to a
 * spawn.
 *
 * It sits beside the job queue that runs these argv vectors. It moved here
 * from `@crewhaus/hangar-server`, which still re-exports every name (the
 * same bindings, so `instanceof JobArgumentError` holds across the two), for
 * one release.
 */
import { isAbsolute } from "node:path";
import { GRAPH_CHECKPOINT_ID_RE, GRAPH_RUN_ID_RE, isId } from "@crewhaus/control-contract";

/** Job kinds the M2 action faces submit. Anything else is a 400. */
export const JOB_KINDS = ["doctor", "compile", "eval", "dream-run"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export function isJobKind(value: string): value is JobKind {
  return (JOB_KINDS as readonly string[]).includes(value);
}

/** Typed job options. Deliberately NOT free-form argv: a job's command line
 *  is built here from a closed vocabulary, so an HTTP body can never append
 *  a flag (or a second command) to a spawn. */
export type JobOptions = {
  /** Registered dataset name or a harness-relative dataset file. */
  readonly dataset?: string;
  /** Harness-relative graders config. */
  readonly graders?: string;
};

/** One path segment, or a harness-relative path of such segments. Keeps a
 *  job argument from becoming `../..`, an absolute path, or a flag. */
const JOB_ARG_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._@:-]{0,127}(?:\/[A-Za-z0-9_][A-Za-z0-9._@:-]{0,127})*$/;

export class JobArgumentError extends Error {}

/**
 * The `crewhaus` argv for one job. Pure, and pinned by a test: this is the
 * boundary where an HTTP body turns into a command line, so it is the one
 * place a mistake becomes an injection.
 */
export function jobArgv(kind: JobKind, options: JobOptions = {}): string[] {
  const checked = (name: string, value: string): string => {
    if (!JOB_ARG_RE.test(value)) {
      throw new JobArgumentError(
        `job ${kind}: "${name}" must be a plain name or harness-relative path (got ${JSON.stringify(value)})`,
      );
    }
    return value;
  };
  switch (kind) {
    case "doctor":
      return ["doctor"];
    case "compile":
      return ["compile", "crewhaus.yaml", "-o", "dist"];
    case "dream-run":
      return ["dream", "run", "crewhaus.yaml"];
    case "eval": {
      const argv = ["eval", "crewhaus.yaml"];
      if (options.dataset !== undefined)
        argv.push("--dataset", checked("dataset", options.dataset));
      if (options.graders !== undefined)
        argv.push("--graders", checked("graders", options.graders));
      return argv;
    }
  }
}

/**
 * Set in the environment of every command Home runs as a job. A command that makes a
 * move only a harness's owner makes (re-anchoring a lineage, pinning over a protected
 * criterion, loosening one) refuses it there, because the person who asked is not the
 * local user the command runs as, unless {@link HOME_JOB_OWNER_ENV} is also set.
 */
export const HOME_JOB_ENV = "CREWHAUS_HOME_JOB";

/**
 * Set beside {@link HOME_JOB_ENV} only for a job whose handler decided the owner's part
 * before queueing it (the job carries the security edit permission, checked again before
 * it starts).
 */
export const HOME_JOB_OWNER_ENV = "CREWHAUS_HOME_JOB_OWNER";

/** The permission a job carries when its handler decided the owner's part. */
export const OWNER_DECIDED_PERMISSION = "h.spec.edit.security";

/**
 * Set beside {@link HOME_JOB_ENV} on every command Home runs as a job: `"maintainer"` or
 * `"owner"` only for a job that carries that class (the class its submit required of the
 * person who asked) and whose start Home allowed after deciding that class again for them;
 * `""` for every other job. A command Home runs acts at a class only when this value is
 * that class, or `"owner"`, which holds both.
 */
export const HOME_JOB_DECIDER_ENV = "CREWHAUS_HOME_JOB_DECIDER";

/**
 * Set beside {@link HOME_JOB_ENV} on every command Home runs as a job: the id (`cmd_…`) of the
 * receipt the job carries out, or `""` when it carries none. A command records its finished
 * work under this id only.
 */
export const HOME_JOB_COMMAND_ENV = "CREWHAUS_HOME_JOB_COMMAND";

/** Set, to anything, on every command an agent's tool starts. */
export const AGENT_TOOL_ENV = "CREWHAUS_AGENT_TOOL";

/** The classes a job can carry for the person who asked. */
export type HomeJobDecider = "maintainer" | "owner";

/**
 * The job that archives a whole harness for its owner: `crewhaus state backup --out <path>`.
 * It is not one of {@link JOB_KINDS}, so the job route that names a kind never starts it;
 * only the export operation does, with a path it chose itself.
 */
export const EXPORT_JOB_KIND = "export-harness";

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** The argv the export job runs, for an absolute archive path with no control character. */
export function exportHarnessArgv(out: string): string[] {
  if (typeof out !== "string" || out === "" || !isAbsolute(out)) {
    throw new JobArgumentError("export: the archive path must be absolute");
  }
  if (CONTROL_CHAR_RE.test(out)) {
    throw new JobArgumentError("export: the archive path holds a control character");
  }
  return ["state", "backup", "--out", out];
}

/**
 * The job that settles a graph run's pause: `crewhaus runs resume <grun> --checkpoint
 * <ckpt> --decision approve|reject`, bound to the pause the person decided. Like the export, it is not one of {@link JOB_KINDS}: only the inbox
 * queues it, for a decision a person made on that pause.
 */
export const RUNS_RESUME_JOB_KIND = "runs-resume";

/** The decisions a job may carry. Free text is the command line's own. */
export const GRAPH_JOB_DECISIONS = ["approve", "reject"] as const;

export type GraphJobDecision = (typeof GRAPH_JOB_DECISIONS)[number];

/** The argv that resumes a paused graph run: a minted run id, its pause and one of two words. */
export function runsResumeArgv(grun: string, ckpt: string, decision: string): string[] {
  if (typeof grun !== "string" || !GRAPH_RUN_ID_RE.test(grun)) {
    throw new JobArgumentError("runs resume: the run must be a graph run id, grun_ and 16 hex");
  }
  if (typeof ckpt !== "string" || !GRAPH_CHECKPOINT_ID_RE.test(ckpt)) {
    throw new JobArgumentError("runs resume: the pause must be a checkpoint id, ckpt_ and 16 hex");
  }
  if (!(GRAPH_JOB_DECISIONS as readonly string[]).includes(decision)) {
    throw new JobArgumentError("runs resume: the decision is approve or reject");
  }
  return ["runs", "resume", grun, "--checkpoint", ckpt, "--decision", decision];
}

/**
 * The job that carries a change record's check, adoption or rollback out for Home's
 * Quality section: `crewhaus changes check <chg> [--live] --yes`, `changes adopt <chg>
 * --expect <rev> [--without-holdout]` or `changes rollback <chg> --expect <rev>`. Like
 * the export, it is not one of {@link JOB_KINDS}: only the quality operations queue it,
 * after deciding who may act, and the command it runs can only refuse further.
 */
export const QUALITY_CHANGE_JOB_KIND = "quality-change";

/** The change verbs a quality job runs. */
export const QUALITY_CHANGE_VERBS = ["check", "adopt", "rollback"] as const;

export type QualityChangeVerb = (typeof QUALITY_CHANGE_VERBS)[number];

const CHANGE_ID_RE = /^chg_[0-9a-hjkmnp-tv-z]{26}$/;
const REVISION_RE = /^sha256:[0-9a-f]{64}$/;

export type QualityChangeJob =
  | { readonly verb: "check"; readonly chg: string; readonly live?: boolean }
  | {
      readonly verb: "adopt";
      readonly chg: string;
      readonly expect: string;
      readonly withoutHoldout?: boolean;
    }
  | { readonly verb: "rollback"; readonly chg: string; readonly expect: string };

/** The argv a quality job runs: a verb from a closed set, a change id and a revision. */
export function qualityChangeArgv(job: QualityChangeJob): string[] {
  const verb = (job as { verb?: unknown }).verb;
  if (!(QUALITY_CHANGE_VERBS as readonly unknown[]).includes(verb)) {
    throw new JobArgumentError("changes: the verb is check, adopt or rollback");
  }
  if (typeof job.chg !== "string" || !CHANGE_ID_RE.test(job.chg)) {
    throw new JobArgumentError("changes: the change must be a change id, chg_ and 26 characters");
  }
  if (job.verb === "check") {
    // `--yes` runs the check; without it the command only prints its plan.
    return ["changes", "check", job.chg, ...(job.live === true ? ["--live"] : []), "--yes"];
  }
  if (typeof job.expect !== "string" || !REVISION_RE.test(job.expect)) {
    throw new JobArgumentError("changes: the revision must be sha256: and 64 hex");
  }
  if (job.verb === "adopt") {
    return [
      "changes",
      "adopt",
      job.chg,
      "--expect",
      job.expect,
      ...(job.withoutHoldout === true ? ["--without-holdout"] : []),
    ];
  }
  return ["changes", "rollback", job.chg, "--expect", job.expect];
}

/**
 * The jobs a creation session runs: reading its sources, its links and what the person
 * gave it. They work under Home's root, not in a harness, and run no agent tools. Like the
 * export, none is one of {@link JOB_KINDS}: only the creation operations queue them.
 */
export const WORKSPACE_JOB_KINDS = [
  "creation-discover",
  "creation-fetch",
  "creation-reflect",
] as const;

export type WorkspaceJobKind = (typeof WORKSPACE_JOB_KINDS)[number];

export function isWorkspaceJobKind(value: string): value is WorkspaceJobKind {
  return (WORKSPACE_JOB_KINDS as readonly string[]).includes(value);
}

/** The argv a creation job runs: one of three words and a creation session id. */
export function workspaceJobArgv(kind: WorkspaceJobKind, crs: string): string[] {
  if (typeof kind !== "string" || !isWorkspaceJobKind(kind)) {
    throw new JobArgumentError("create: the job is creation-discover, -fetch or -reflect");
  }
  if (!isId("crs", crs)) {
    throw new JobArgumentError("create: the session must be a creation session id");
  }
  return ["create", "_job", kind.slice("creation-".length), crs];
}

/**
 * The environment names a model provider's credential is taken from: the model router's
 * `MODEL_CREDENTIAL_VARIABLES`, copied as plain data because this package loads no adapter. A
 * test holds the two equal.
 */
export const MODEL_KEY_VARIABLES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_PROFILE",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AZURE_OPENAI_API_KEY",
  "CEREBRAS_API_KEY",
  "CREWHAUS_LOCAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "TOGETHER_API_KEY",
  "XAI_API_KEY",
] as const;

/**
 * The environment a creation job runs in: Home's own, with Home's job names laid over it
 * ({@link homeJobEnv}) and every model key blank, except the one Home's model connection
 * names for a reflection job. A name is blanked rather than left out, so no file can fill it.
 */
export function workspaceJobEnv(
  job: {
    readonly kind: string;
    readonly needs?: readonly string[];
    readonly commandId?: string;
  },
  env: Readonly<Record<string, string | undefined>>,
  keyVariable?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) out[name] = value;
  for (const name of [
    ...MODEL_KEY_VARIABLES,
    ...(keyVariable !== undefined ? [keyVariable] : []),
  ]) {
    if (job.kind === "creation-reflect" && name === keyVariable) continue;
    out[name] = "";
  }
  return {
    ...out,
    // No creation job carries a class or a harness's lease.
    ...homeJobEnv(
      {
        ...(job.needs !== undefined ? { needs: job.needs } : {}),
        ...(job.commandId !== undefined ? { commandId: job.commandId } : {}),
      },
      undefined,
    ),
  };
}

/** The env name a job's command reads to run under the mutating lease its parent holds. */
export const LEASE_REF_ENV = "CREWHAUS_LEASE_REF";

/**
 * The name that sends a twinned `crewhaus` command to a remote Home (the CLI's
 * `SERVER_ENV`). A command that would use it stops when a `.env` file in the folder it
 * starts in defines it, and a supervised start never takes it from the harness's env files.
 * An agent's tool that hands a program this process's environment hands it an empty one.
 */
export const REMOTE_SERVER_ENV = "CREWHAUS_SERVER";

/**
 * Names CrewHaus sets for the commands it starts and never reads from a harness's env
 * files: Home's job markers, the lease a job runs under, the agent-tool marker, the
 * intake-pause marker, and the remote Home a command is sent to. The `.env` writers refuse
 * each of them in any letter case, and a supervised start takes them only from the
 * manager's own environment (see {@link isReservedEnvName}). Upper case, as the commands
 * read them.
 */
export const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  HOME_JOB_ENV,
  HOME_JOB_OWNER_ENV,
  HOME_JOB_DECIDER_ENV,
  HOME_JOB_COMMAND_ENV,
  AGENT_TOOL_ENV,
  LEASE_REF_ENV,
  "CREWHAUS_INTAKE_PAUSE_IGNORED",
  REMOTE_SERVER_ENV,
]);

/**
 * Whether a spawn treats `name` as one of {@link RESERVED_ENV_NAMES}. On Windows
 * (`platform`, `process.platform` when omitted), where an environment name is one name in
 * any letter case, every spelling matches; elsewhere a name is compared as written, the
 * way the child reads it.
 */
export function isReservedEnvName(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return RESERVED_ENV_NAMES.has(platform === "win32" ? name.toUpperCase() : name);
}

/**
 * The names Home sets on every command it runs for a job, laid over everything else in
 * the job's environment: {@link HOME_JOB_ENV} is `"1"`; {@link HOME_JOB_OWNER_ENV} is `"1"`
 * only for a job that carries {@link OWNER_DECIDED_PERMISSION} and `""` for every other
 * job; {@link HOME_JOB_DECIDER_ENV} is the class the job carries, `"maintainer"` or
 * `"owner"`, and `""` for a job that carries none; {@link HOME_JOB_COMMAND_ENV} is the
 * receipt the job carries out, or `""` when it carries none; {@link LEASE_REF_ENV} is the lease
 * the job holds, or `""` when it holds none. Each name is always present, so a command never
 * takes it from an env file. Only a job whose start Home allowed reaches a command, so the
 * class it carries is one Home decided again for the person who asked.
 */
export function homeJobEnv(
  job: {
    readonly needs?: readonly string[];
    readonly decider?: string;
    readonly commandId?: string;
  },
  leaseRef: string | undefined,
): Record<string, string> {
  return {
    [HOME_JOB_ENV]: "1",
    [HOME_JOB_OWNER_ENV]: job.needs?.includes(OWNER_DECIDED_PERMISSION) === true ? "1" : "",
    [HOME_JOB_DECIDER_ENV]:
      job.decider === "maintainer" || job.decider === "owner" ? job.decider : "",
    [HOME_JOB_COMMAND_ENV]:
      job.commandId !== undefined && isId("cmd", job.commandId) ? job.commandId : "",
    [LEASE_REF_ENV]: leaseRef ?? "",
  };
}
