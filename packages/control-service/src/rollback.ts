/**
 * Going back to an earlier build. A deployment that was superseded never becomes active
 * again: a rollback prepares a new one from it, which names it in `restores`, and activates
 * that. The build is the kept copy, so what runs is what ran; the saved spec is not touched.
 *
 * The new row carries every field its build gave the old one (the build itself, its policy
 * and intent, its delegation and decision policy) and how that one's gates stood: a person
 * activated this build before, so its gates are not asked again. What may have been
 * tightened since is: only the owner goes back to a build whose permissions or owner-only
 * settings are not the active one's. A protected environment asks as for any activation.
 */
import { type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  casAppend,
  deploymentsLedger,
  readDeployments,
} from "@crewhaus/control-records";
import {
  artifactOf,
  findSpecPath,
  keptSpecText,
  previousDeployment,
  readSpecText,
  verifyKept,
} from "@crewhaus/harness-supervisor";
import { sameRevision, specRevision } from "@crewhaus/ir/policy";
import { ownersChanges } from "./agreement-view";
import {
  type ActivationAnswer,
  type ActivationRequest,
  activateDeployment,
  gatesOf,
  protectedEnvironmentGate,
  reconcileActivation,
} from "./deployments";
import type { Reconciliation } from "./executor";
import { UNREAD_SETTINGS } from "./gates";

export type RollbackRequest = Pick<
  ActivationRequest,
  | "harnessDir"
  | "actor"
  | "actorIsService"
  | "actorIsOwner"
  | "cmd"
  | "registryId"
  | "hangarRoot"
  | "now"
> & {
  /** `previous`, or the deployment whose build to go back to. */
  readonly to: "previous" | string;
  /**
   * The deployment that runs now, as the person was shown it: over another one nothing is done.
   * Absent for a head that decides from the records themselves.
   */
  readonly from?: string;
};

/**
 * Why a rollback asked for over `from` is not made: another build runs by now. `undefined` when
 * it is the one that runs, or none was named.
 *
 * First consumers: {@link rollbackDeployment}, and Home before it writes a receipt.
 */
export function otherBuildRuns(
  active: LedgerRecord | undefined,
  from: string | undefined,
):
  | (Extract<ActivationAnswer, { readonly ok: false }> & { readonly reason: "build_changed" })
  | undefined {
  if (from === undefined || active === undefined || active["id"] === from) return undefined;
  return {
    ok: false,
    code: "conflict",
    reason: "build_changed",
    message: `Another build runs now: ${String(active["id"])}. Look at it, then go back again.`,
    current: active,
  };
}

export type RollbackAnswer =
  | (Extract<ActivationAnswer, { readonly ok: true }> & {
      /** The deployment whose build runs again. */
      readonly restores: string;
      /** Whether the saved spec is another one than this build's: the next compile uses it. */
      readonly savedSpecDiffers: boolean;
    })
  | (Extract<ActivationAnswer, { readonly ok: false }> & {
      readonly reason?: "rollback_unavailable" | "build_changed";
      /** The settings only an owner may change that are not the active build's. */
      readonly differs?: readonly string[];
    });

/** What a deployment is, beside the build it runs: none of it goes to the next one. */
const ITS_OWN: ReadonlySet<string> = new Set([
  "id",
  "state",
  "gen",
  "claim",
  "cmd",
  "preparedCmd",
  "preparedBy",
  "preparedAt",
  "activatedBy",
  "activatedAt",
  "autostart",
  "environment",
  "host",
  "tenantsRoot",
  "envChain",
  "gates",
  "restores",
]);

const unavailable = (message: string, current?: LedgerRecord): RollbackAnswer => ({
  ok: false,
  code: "conflict",
  reason: "rollback_unavailable",
  message,
  ...(current !== undefined ? { current } : {}),
});

/** The kept spec text of a deployment's build. */
function textOf(harnessDir: string, record: LedgerRecord): string | undefined {
  const artifact = artifactOf(record);
  return artifact === undefined ? undefined : keptSpecText(harnessDir, artifact);
}

/** What only an owner may change that differs between two builds; one unread is a difference. */
function differsFor(harnessDir: string, from: LedgerRecord, to: LedgerRecord): readonly string[] {
  const [before, after] = [textOf(harnessDir, from), textOf(harnessDir, to)];
  if (before === undefined || after === undefined) return [UNREAD_SETTINGS];
  try {
    return ownersChanges(before, after);
  } catch {
    return [UNREAD_SETTINGS];
  }
}

/**
 * Go back to an earlier build ({@link RollbackRequest.to}). Nothing changes unless its kept
 * copy is whole. A second try after an approval activates the row the first one prepared, so
 * an approval given for it counts. Who else may ask is each head's to decide first.
 *
 * First consumers: `crewhaus deploy rollback`, and an owner's rollout rule.
 */
export async function rollbackDeployment(request: RollbackRequest): Promise<RollbackAnswer> {
  const now = request.now ?? (() => Date.now());
  const { harnessDir, to } = request;
  if (request.actorIsService === true) {
    return {
      ok: false,
      code: "forbidden",
      message: "going back to a build is a person's act; a service principal cannot do it",
    };
  }
  const read = readDeployments(harnessDir);
  if (read.state === "unreadable") {
    return {
      ok: false,
      code: "unavailable",
      message: `the deployment records can't be read: ${read.reason}`,
    };
  }
  const records = read.state === "present" ? read.records : [];
  const active = read.state === "present" ? read.active : undefined;
  if (active === undefined)
    return unavailable("No build is active here, so there is none to go back from.");
  const changed = otherBuildRuns(active, request.from);
  if (changed !== undefined) return changed;
  const target =
    to === "previous" ? previousDeployment(records, active) : records.find((r) => r["id"] === to);
  if (target === undefined) {
    return to === "previous"
      ? unavailable("There is no earlier build to go back to.")
      : { ok: false, code: "not_found", message: `no deployment ${to} in this harness` };
  }
  const id = String(target["id"]);
  const artifact = artifactOf(target);
  if (target["state"] === "prepared") {
    return unavailable(`${id} never ran: activate it instead.`, target);
  }
  if (artifact === undefined) return unavailable(`${id} names no build.`, target);
  if (sameRevision(artifact.digest, artifactOf(active)?.digest)) {
    return unavailable("That build is the one that runs now.", active);
  }
  const kept = verifyKept(harnessDir, artifact.digest);
  if (kept.state !== "kept") {
    return unavailable(
      kept.state === "damaged" ? kept.message : "This build isn't kept any more. Build it again.",
      target,
    );
  }
  if (request.actorIsOwner !== true) {
    const differs = differsFor(harnessDir, active, target);
    if (differs.length > 0) {
      return {
        ok: false,
        code: "forbidden",
        message: `Only the owner may go back to this build: it differs in ${differs.join(", ")}.`,
        current: target,
        differs,
      };
    }
  }

  const waiting = records.find(
    (r) =>
      r["state"] === "prepared" &&
      r["restores"] === id &&
      sameRevision(artifactOf(r)?.digest, artifact.digest),
  );
  let dep = waiting === undefined ? undefined : String(waiting["id"]);
  const carried = {
    gates: gatesOf(target) ?? ("not-run" as const),
    ...(target["gateResults"] !== undefined ? { gateResults: target["gateResults"] } : {}),
  };
  if (dep === undefined) {
    dep = mintId("dep", { now: now() });
    const own = Object.entries(target).filter(([name]) => !ITS_OWN.has(name));
    const row: LedgerRecord = {
      ...Object.fromEntries(own),
      id: dep,
      state: "prepared",
      ...carried,
      kept: true,
      restores: id,
      preparedCmd: request.cmd,
    };
    const added = await casAppend(deploymentsLedger(harnessDir), dep, null, row);
    if (!added.ok) return { ok: false, code: "unavailable", message: added.reason };
  }
  const answer = await activateDeployment({
    harnessDir,
    dep,
    actor: request.actor,
    cmd: request.cmd,
    gates: [protectedEnvironmentGate],
    carried,
    // Who may go back, to what and where it runs was decided over these: over others, not at all.
    decidedOver: read.state === "present" ? read.activeGens : [],
    autostart: active["autostart"] !== false,
    ...(active["host"] === "here" || active["host"] === "service" ? { host: active["host"] } : {}),
    ...(request.registryId !== undefined ? { registryId: request.registryId } : {}),
    now,
  });
  if (!answer.ok) {
    // The row is this rollback's: another try, not an activation of it by name, goes on with it.
    const { verb, ...rest } = answer;
    return {
      ...rest,
      ...(verb !== undefined ? { verb: `crewhaus deploy rollback --to ${id}` } : {}),
    };
  }
  const path = findSpecPath(harnessDir);
  const saved = path === undefined ? undefined : readSpecText(path);
  return {
    ...answer,
    restores: id,
    savedSpecDiffers: saved === undefined || !sameRevision(specRevision(saved), artifact.specHash),
  };
}

/**
 * Did a rollback happen? By the record its activation writes: a build that was prepared for
 * one and never activated is a rollback that did not happen.
 *
 * First consumer: the `deployments.rollback` reconciler.
 */
export const reconcileRollback = (
  receipt: CommandReceipt,
  ctx: { readonly harnessDir: string | undefined },
): Reconciliation => reconcileActivation(receipt, ctx);
