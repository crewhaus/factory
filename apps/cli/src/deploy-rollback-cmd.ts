/**
 * `crewhaus deploy rollback --to previous|<dep>`: run an earlier build of this harness again,
 * from the copy that is kept of it. The saved spec is not touched, and the answer says when
 * it is another one, since the next compile uses it.
 *
 * The other `deploy rollback`, with a name, an environment and a version, re-pins a spec in
 * the registry; the two are never mixed.
 */
import { type ReceiptEffect, isId } from "@crewhaus/control-contract";
import { ensureHarnessIdentity, rollbackDeployment } from "@crewhaus/control-service";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { agentToolRefusal } from "./create-job";
import {
  type DeployActivateOptions,
  type DeployActivateResult,
  localOwner,
  nextToRun,
  refusedAs,
  resolveHarnessDir,
  runDeployCommand,
} from "./deploy-activate-cmd";
import { type FamilyArgs, parseFamilyArgs } from "./family-args";
import { fromHere } from "./from-here";

const FLAGS = { to: "value", from: "value", harness: "value", json: "boolean" } as const;

export const DEPLOY_ROLLBACK_USAGE: readonly string[] = [
  "usage:",
  "  crewhaus deploy rollback --to previous|<dep> [--from <dep>] [--harness <hrn|dir>] [--json]",
  "                                      run an earlier build of this harness again; with",
  "                                      --from, only while that build is the one that runs",
  "  crewhaus deploy rollback <name> <env> <version>",
  "                                      re-pin a spec in the registry",
];

/** Whether these arguments are this rollback, and not the registry's. */
export const isBuildRollback = (argv: readonly string[]): boolean =>
  argv.some((token) => token === "--to" || token.startsWith("--to="));

export async function deployRollback(
  argv: readonly string[],
  options: DeployActivateOptions = {},
): Promise<DeployActivateResult> {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { lines: DEPLOY_ROLLBACK_USAGE, exitCode: 0 };
  }
  const args: FamilyArgs = parseFamilyArgs("deploy rollback", argv, FLAGS);
  const to = args.values.get("to")?.[0] ?? "";
  if (args.positional.length > 0) {
    throw new Error(
      "deploy rollback: --to names a build of this harness; a name, an environment and a version re-pin the registry. Give one or the other",
    );
  }
  if (to !== "previous" && !isId("dep", to)) {
    throw new Error("deploy rollback: --to is previous, or a deployment (crewhaus deploy list)");
  }
  const from = args.values.get("from")?.[0];
  if (from !== undefined && !isId("dep", from)) {
    throw new Error("deploy rollback: --from is a deployment (crewhaus deploy list)");
  }
  const byTool = agentToolRefusal("rollback", options.env ?? process.env, "deploy");
  if (byTool !== undefined) return byTool;
  const { dir, registryId } = resolveHarnessDir(args.values.get("harness")?.[0], options);
  const here = fromHere(dir, args.values.get("harness")?.[0], options.cwd);
  const identity = ensureHarnessIdentity(dir, registryId);
  if (!identity.ok) {
    return { lines: [`harness.json can't be written: ${identity.reason}`], exitCode: 1 };
  }
  const target = `home/harness/${identity.id}`;
  const json = args.booleans.has("json");
  return runDeployCommand(
    options,
    { dir, kind: "deployments.rollback", target, body: { from, to }, json },
    async (receipt) => {
      const answer = await rollbackDeployment({
        harnessDir: dir,
        to,
        ...(from !== undefined ? { from } : {}),
        actor: receipt.actor,
        actorIsOwner: localOwner(dir, options),
        cmd: receipt.id,
        hangarRoot: resolveHangarRoot(options.env ?? process.env),
        ...(registryId !== undefined ? { registryId } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      if (!answer.ok) {
        return {
          settle: refusedAs(answer.code),
          value: {
            lines: [
              `not rolled back: ${answer.message}`,
              ...(answer.verb !== undefined ? [`  ${here(answer.verb)}`] : []),
            ],
            json: {
              ok: false,
              code: answer.code,
              reason: answer.reason ?? null,
              message: answer.message,
              current: answer.current ?? null,
            },
          },
        };
      }
      const dep = String(answer.record["id"]);
      const ref = `${identity.id}/deployment/${dep}`;
      const effects: ReceiptEffect[] = [{ kind: "deployment", status: "done", ref }];
      return {
        settle: { state: "succeeded", effects },
        value: {
          lines: [
            `activated ${dep}, which runs the build of ${answer.restores} again`,
            ...answer.superseded.map((id) => `  superseded ${id}`),
            ...(answer.savedSpecDiffers
              ? [
                  "  crewhaus.yaml is not the spec of this build: the next compile uses the saved one",
                ]
              : []),
            ...nextToRun(dir, answer.record, here),
          ],
          json: {
            ok: true,
            deployment: answer.record,
            superseded: answer.superseded,
            restores: answer.restores,
            savedSpecDiffers: answer.savedSpecDiffers,
          },
        },
      };
    },
  );
}
