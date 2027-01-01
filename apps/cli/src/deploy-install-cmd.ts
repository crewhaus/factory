/**
 * `crewhaus deploy _install`: the command Home runs to install the packages of the build a
 * person just activated, before it starts it. It is the step an automatic start takes: the
 * active build is put in place when another one is there, and its packages are installed by the
 * lockfile it was kept with. A person never types it: `crewhaus deploy activate` says which
 * command installs them.
 */
import { join, resolve } from "node:path";
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import {
  type PrepareDeps,
  activeDeployment,
  artifactOf,
  bundleDirOf,
  createProcessOps,
  formatPrepareRefusal,
  installCommand,
  installPackages,
  mergedSpawnEnv,
  needsInstall,
  restoreActiveBuild,
} from "@crewhaus/harness-supervisor";
import { HOME_JOB_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import { agentToolRefusal } from "./create-job";
import type { DeployActivateResult } from "./deploy-activate-cmd";

export async function deployInstall(
  argv: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly cwd?: string;
    readonly ops?: PrepareDeps["ops"];
    readonly bunBin?: string;
  } = {},
): Promise<DeployActivateResult> {
  const env = options.env ?? process.env;
  const byTool = agentToolRefusal("_install", env, "deploy");
  if (byTool !== undefined) return byTool;
  if (env[HOME_JOB_ENV] !== "1" || argv.length > 0) {
    return {
      lines: ["deploy _install: Home runs this for you; crewhaus deploy activate says what to run"],
      exitCode: 1,
    };
  }
  const harnessDir = resolve(options.cwd ?? process.cwd());
  const active = activeDeployment(harnessDir);
  const artifact = active === undefined ? undefined : artifactOf(active.record);
  if (active === undefined || artifact === undefined) {
    return { lines: ["No build is active here."], exitCode: EXIT_FOR_ERROR.conflict };
  }
  const { shape } = active.record["artifact"] as { readonly shape?: string };
  const deps: PrepareDeps = {
    harnessDir,
    target: shape ?? "cli",
    ops: options.ops ?? createProcessOps(),
    env: mergedSpawnEnv(env, harnessDir, shape).env as Record<string, string>,
    crewhausBin: undefined,
    ...(options.bunBin !== undefined ? { bunBin: options.bunBin } : {}),
  };
  // The last line is what Home shows of a job that failed: what went wrong, and what to run.
  const stopped = (refusal: Parameters<typeof formatPrepareRefusal>[0]): DeployActivateResult => {
    const command = installCommand(harnessDir, { digest: active.digest, entry: artifact.entry });
    const next = command === undefined ? "" : ` In its folder, run: ${command}`;
    return {
      lines: [...formatPrepareRefusal(refusal), `${refusal.message}${next}`],
      exitCode: 1,
    };
  };
  const put = await restoreActiveBuild(deps);
  if (put.state === "refused") return stopped(put.refusal);
  if (put.state === "no-copy") {
    return { lines: ["The active build is not in place, and no copy of it is kept."], exitCode: 1 };
  }
  const bundle = join(harnessDir, bundleDirOf(artifact.entry));
  if (needsInstall(harnessDir, active.digest, bundle)) {
    const done = await installPackages(deps, bundle, active.digest);
    if (!done.ok) return stopped(done.refusal);
  }
  return { lines: ["Its packages are installed."], exitCode: 0 };
}
