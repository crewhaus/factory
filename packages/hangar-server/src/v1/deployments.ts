/**
 * Deployments through the API: the builds a harness has, one build, making one, what activating
 * it still needs, activating it, and going back to an earlier one.
 * A prepared build recorded by a compile in a directory Home had not registered yet names
 * no harness; the list fills it from the harness the request names, so every row says
 * whose it is. A build with no spec hash or compiler stamp is served without one: a
 * guessed value would be wrong.
 */
import type {
  ActivationAcknowledgement,
  ActivationHost,
  CommandReceipt,
  DeploymentActivateRequest,
  DeploymentGatesAnswer,
  DeploymentPrepareRequest,
  DeploymentRollbackRequest,
} from "@crewhaus/control-contract";
import { deploymentsLedger, readDeployments } from "@crewhaus/control-records";
import {
  AREA_RUNTIMES,
  type ActivationAnswer,
  activateDeployment,
  activationGateLines,
  activationGates,
  gatesOf,
  isHarnessOwner,
  isServiceActor,
  otherBuildRuns,
  outcomeOf,
  pageObjects,
  rollbackDeployment,
} from "@crewhaus/control-service";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { BUILD_JOB_KIND, buildJobArgv } from "@crewhaus/harness-supervisor/job-kinds";
import type { V1Context, V1Handler } from "./context";
import { actorOf } from "./decisions";
import { V1Error } from "./errors";
import { startHarnessJob, submitHarnessJob } from "./harness-jobs";
import { emptyOf, nextCursor, pagingOf, snapshotCursor } from "./lists";
import { harnessOf, liveDirOf, liveDirOr409 } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";

/** A deployment row as served: the ledger's own fields left out, and its harness named. */
export function servedDeployment(
  record: Readonly<Record<string, unknown>>,
  entry: HangarHarnessEntry,
): Record<string, unknown> {
  const { claim: _claim, gen: _gen, ...row } = record as Record<string, unknown>;
  const gates = gatesOf(row);
  const served = gates !== undefined ? { ...row, gates } : row;
  return typeof row["harness"] === "string" ? served : { ...served, harness: entry.id };
}

const list: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOf(entry);
  const paging = pagingOf(ctx.query, "deployments");
  if (dir === undefined) {
    return {
      status: 200,
      body: {
        items: [],
        snapshotAt: snapshotCursor("deployments", []),
        empty: { reason: "unreachable", remedy: "The harness folder is missing." },
      },
    };
  }
  const page = pageObjects(deploymentsLedger(dir), {
    limit: paging.limit,
    ...(paging.before !== undefined ? { before: paging.before } : {}),
    entry: ["prepared"],
    view: (record) => servedDeployment(record, entry),
  });
  return {
    status: 200,
    body: {
      items: page.items,
      ...(page.next !== undefined ? { next: nextCursor("deployments", page.next) } : {}),
      snapshotAt: snapshotCursor("deployments", page.snapshotAt),
      ...(page.gaps.length > 0
        ? {
            truncated: {
              reason: "unreadable_lines",
              verb: `crewhaus deploy list --harness ${entry.id}`,
            },
          }
        : {}),
      ...emptyOf(
        page.items,
        "no-data",
        "Compile the harness to record a build: `crewhaus compile`.",
      ),
    },
    scrubDir: dir,
  };
};

const get: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const dep = ctx.params["dep"];
  const page = pageObjects(deploymentsLedger(dir), {
    limit: 500,
    entry: ["prepared"],
    view: (record) => servedDeployment(record, entry),
  });
  const found = page.items.find((row) => row["id"] === dep);
  if (found === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "deployment_unknown",
      message: "This harness has no build by that id.",
      verb: `crewhaus deploy list --harness ${entry.id}`,
    });
  }
  return { status: 200, body: found, scrubDir: dir };
};

/** Building, activating and going back are a person's acts, whatever a token may do. */
export function refuseServices(ctx: V1Context, what: string): void {
  if (ctx.actor === undefined || !isServiceActor(ctx.deps.hangarRoot, ctx.actor)) return;
  throw new V1Error({
    status: 403,
    code: "forbidden",
    reason: "human_only",
    message: `${what} is a person's act; a service cannot do it.`,
  });
}

/** Whether the caller is the owner of the harness in this folder. */
export const ownsHarness = (ctx: V1Context, dir: string): boolean =>
  isHarnessOwner(dir, actorOf(ctx), { hangarRoot: ctx.deps.hangarRoot, now: ctx.deps.now });

/** What an activation is asked for beside its build. */
export type ActivateAsk = {
  readonly acknowledge?: readonly ActivationAcknowledgement[];
  readonly host?: ActivationHost;
};

/**
 * Refuse, before anything is written, an activation this caller or this computer cannot make:
 * only a harness's owner accepts what cannot be shown, and a build runs as an installed service
 * only where Home is one.
 */
export function checkActivation(ctx: V1Context, dir: string, ask: ActivateAsk): void {
  if ((ask.acknowledge ?? []).length > 0 && !ownsHarness(ctx, dir)) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "owner_only",
      message: "Only the harness's owner can confirm this.",
      details: { field: "acknowledge" },
    });
  }
  if (ask.host === "service" && (ctx.deps.residentState?.() ?? "absent") === "absent") {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "service_absent",
      message: "Home is not installed as a service on this computer yet.",
      verb: "crewhaus hangar install",
      details: { field: "host" },
    });
  }
}

/** Activate one build as `receipt`'s command, with every check an activation has. */
export const activateBuild = (
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  dep: string,
  ask: ActivateAsk,
  receipt: CommandReceipt,
): Promise<ActivationAnswer> =>
  activateDeployment({
    harnessDir: dir,
    dep,
    actor: receipt.actor,
    actorIsService: isServiceActor(ctx.deps.hangarRoot, receipt.actor),
    actorIsOwner: ownsHarness(ctx, dir),
    ...(ask.acknowledge !== undefined ? { acknowledge: ask.acknowledge } : {}),
    ...(ask.host !== undefined ? { host: ask.host } : {}),
    hangarRoot: ctx.deps.hangarRoot,
    cmd: receipt.id,
    gates: activationGates(AREA_RUNTIMES),
    registryId: entry.id,
    now: ctx.deps.now,
  });

type NotDone = Extract<ActivationAnswer, { readonly ok: false }>;

const REFUSED_STATUS: Readonly<Record<string, number>> = {
  not_found: 404,
  unavailable: 503,
  forbidden: 403,
};

/** An activation or a rollback that was refused, in its own words, with every check's answer. */
export function activationRefusal(
  answer: NotDone & { readonly reason?: string },
  entry: HangarHarnessEntry,
): V1Error {
  const { code, message, current, verb, gates, reason } = answer;
  return new V1Error({
    status: REFUSED_STATUS[code] ?? 409,
    code,
    reason: reason ?? code,
    message,
    ...(current !== undefined ? { current: servedDeployment(current, entry) } : {}),
    ...(verb !== undefined ? { verb } : {}),
    ...(gates !== undefined ? { details: { gates } } : {}),
  });
}

/**
 * Carry out one command that changes which build runs, and answer it or its refusal, each with
 * its receipt.
 */
async function deploying(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  target: string,
  run: (receipt: CommandReceipt) => Promise<Readonly<Record<string, unknown>> | V1Error>,
) {
  const submitted = await submitCommand<Readonly<Record<string, unknown>> | V1Error>(ctx, {
    target,
    ledger: { harness: dir },
    effect: async (receipt) => {
      const value = await run(receipt);
      return value instanceof V1Error
        ? { settle: { state: "rejected", outcome: outcomeOf(value.input.code as never) }, value }
        : { settle: { state: "succeeded" }, value };
    },
  });
  const { value } = submitted;
  if (value instanceof V1Error) {
    throw new V1Error({
      ...value.input,
      details: { ...(value.input.details ?? {}), receipt: submitted.receipt },
    });
  }
  return acceptedAnswer(submitted, value ?? {}, dir);
}

const activate: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const { deployment: dep, ...ask } = ctx.body as DeploymentActivateRequest;
  refuseServices(ctx, "Activating a build");
  checkActivation(ctx, dir, ask);
  return deploying(ctx, entry, dir, `${entry.id}/deployment/${dep}`, async (receipt) => {
    const answer = await activateBuild(ctx, entry, dir, dep, ask, receipt);
    return answer.ok
      ? { deployment: servedDeployment(answer.record, entry) }
      : activationRefusal(answer, entry);
  });
};

/** What activating a build still needs, for the caller. Reads only. */
export async function gatesAnswer(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  dep: string,
): Promise<DeploymentGatesAnswer> {
  const owner = ownsHarness(ctx, dir);
  const asked = await activationGateLines({
    harnessDir: dir,
    dep,
    actor: "sys:reader",
    actorIsOwner: owner,
    gates: activationGates(AREA_RUNTIMES),
    hangarRoot: ctx.deps.hangarRoot,
    now: ctx.deps.now,
  });
  if (!asked.ok) {
    throw new V1Error({
      status: REFUSED_STATUS[asked.code] ?? 409,
      code: asked.code,
      reason: asked.code === "not_found" ? "deployment_unknown" : asked.code,
      message: asked.code === "not_found" ? "This harness has no build by that id." : asked.message,
      verb: `crewhaus deploy list --harness ${entry.id}`,
    });
  }
  return { harness: entry.id, deployment: dep, owner, gates: asked.lines };
}

const gates: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const body = await gatesAnswer(ctx, entry, dir, ctx.params["dep"] ?? "");
  return { status: 200, body, scrubDir: dir };
};

const prepare: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const { check } = ctx.body as DeploymentPrepareRequest;
  const job = {
    kind: BUILD_JOB_KIND,
    argv: buildJobArgv({ check: check === true }),
    needs: ["h.deploy"],
  };
  return submitHarnessJob(ctx, entry, dir, (receipt) => startHarnessJob(ctx, entry, job, receipt));
};

const rollback: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const { from, to } = ctx.body as DeploymentRollbackRequest;
  refuseServices(ctx, "Going back to a build");
  const command = { target: `home/harness/${entry.id}`, ledger: { harness: dir } };
  if ((await replayedCommand(ctx, command)) === undefined) {
    // Before a receipt is written: what the person was shown has to be what runs.
    const read = readDeployments(dir);
    const changed = otherBuildRuns(read.state === "present" ? read.active : undefined, from);
    if (changed !== undefined) throw activationRefusal(changed, entry);
  }
  return deploying(ctx, entry, dir, `home/harness/${entry.id}`, async (receipt) => {
    const answer = await rollbackDeployment({
      harnessDir: dir,
      from,
      to,
      actor: receipt.actor,
      actorIsService: isServiceActor(ctx.deps.hangarRoot, receipt.actor),
      actorIsOwner: ownsHarness(ctx, dir),
      hangarRoot: ctx.deps.hangarRoot,
      cmd: receipt.id,
      registryId: entry.id,
      now: ctx.deps.now,
    });
    return answer.ok
      ? {
          deployment: servedDeployment(answer.record, entry),
          restores: answer.restores,
          savedSpecDiffers: answer.savedSpecDiffers,
        }
      : activationRefusal(answer, entry);
  });
};

export const DEPLOYMENT_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "deployments.list": list,
  "deployments.get": get,
  "deployments.activate": activate,
  "deployments.gates": gates,
  "deployments.prepare": prepare,
  "deployments.rollback": rollback,
};
