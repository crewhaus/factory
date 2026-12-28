/**
 * Saved is not deployed. A compile records what it built as a `prepared` deployment; a
 * person activates one, and automatic starts run only the active build. This module is the
 * control plane's half: activation (the activation gates, the two compare-and-sets, the
 * harness's portable identity), the admission a person's start passes through, and the
 * reconciler recovery asks.
 *
 * It never opens a control file directly: the records are control-records', the build's
 * digest is harness-supervisor's, the protected-environment policy is
 * deployment-controller's.
 */
import { createHash, randomBytes } from "node:crypto";
import { relative } from "node:path";
import { loadAccessSnapshot } from "@crewhaus/access-control";
import type { CommandReceipt, DeployQuorumSubject } from "@crewhaus/control-contract";
import { HARNESS_ID_RE, mintId, parseRef } from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  casAppend,
  casAppendForLine,
  deploymentsLedger,
  ensureDigestKey,
  keyedDigest,
  readDeployments,
  readDigestKey,
  readHarnessIdentity,
  writeHarnessIdentity,
  writeOwedMoves,
} from "@crewhaus/control-records";
import type { Acknowledgement } from "@crewhaus/creation-engine/gates";
import { evaluateProtectedEnvGate } from "@crewhaus/deployment-controller/approval-gate";
import { openQuorumDecision, settleQuorumDecision } from "@crewhaus/deployment-controller/quorum";
import {
  type ActiveDeployment,
  type AdmitAnswer,
  BUILD_NOT_ACTIVE_MESSAGE,
  type BuildToKeep,
  NO_ACTIVE_BUILD_ACTIVATE_MESSAGE,
  activeDeployment,
  artifactOf,
  bootInputsOf,
  buildLinkMessage,
  bundleDirOf,
  collectBuildFiles,
  findSpecPath,
  isKept,
  keepLockfile,
  linkEntriesOf,
  loadEnvChain,
  materializeBuild,
  mergedSpawnEnv,
  readBundleStamp,
  readEnvFileText,
  readSpecText,
  resolveBundle,
  resolvedEntryOf,
  retainBuild,
  verifyActiveBuild,
} from "@crewhaus/harness-supervisor";
import { bundleDigest, sameRevision, specRevision } from "@crewhaus/ir/policy";
import { RECORD_MAX_BYTES, readRegularText } from "@crewhaus/tool-safety/regular-file";
import type { ActivationGate, GateLine, Reconciliation } from "./executor";
import type { OutcomeCode } from "./refusal";
import { isSpent } from "./unwritten";

/**
 * Whether a stored actor is a service principal in this Home's access records. A record
 * that cannot be read answers false: activation is then judged by the head that asks.
 */
export function isServiceActor(hangarRoot: string, actor: string): boolean {
  if (!actor.startsWith("prn_")) return false;
  try {
    const snapshot = loadAccessSnapshot(hangarRoot);
    if (snapshot.state !== "present") return false;
    return snapshot.snapshot.principals.some((p) => p.id === actor && p.kind === "service");
  } catch {
    return false;
  }
}

/** The core's protected-environment gate's name. It runs first. */
export const PROTECTED_ENVIRONMENT_GATE = "protected-environment";

/** The managed shape's tenants root when its spawn env names none (the emitted default). */
export const MANAGED_DEFAULT_TENANTS_ROOT = "/tmp/crewhaus-tenants";

/** Where activation gates were not run: a start that recorded and activated what was there. */
export const GATES_NOT_RUN = "not-run";

/** How a deployment's gates stood when it was activated. */
export type GatesWord = "passed" | "acknowledged" | typeof GATES_NOT_RUN;

/** One gate's answer as a deployment keeps it: words only, never what was said. */
export type RecordedGate = Pick<GateLine, "gate" | "result" | "code">;

/**
 * How a deployment's gates stood, or `undefined` for one that never ran. A record from
 * before the gates were one word lists the checks of its day: it never ran these, so it
 * reads as `not-run`.
 *
 * First consumers: Home's deployments, `crewhaus deploy list` and {@link rollbackDeployment}.
 */
export function gatesOf(record: Readonly<Record<string, unknown>>): GatesWord | undefined {
  const gates = record["gates"];
  if (gates === "passed" || gates === "acknowledged") return gates;
  return gates === undefined ? undefined : GATES_NOT_RUN;
}

/** Said when a build is neither kept nor in place. */
export const NOT_KEPT_MESSAGE = "This build isn't kept any more. Build it again.";

/** The spec's `name:`, read from its header, for the approvals file. */
function specNameOf(harnessDir: string): string | undefined {
  const path = findSpecPath(harnessDir);
  if (path === undefined) return undefined;
  return /^name:[ \t]*["']?([^"'\s#]+)/m.exec(readSpecText(path) ?? "")?.[1];
}

/** Why a protected environment refuses a build that names no spec revision. */
export function noSpecRevisionMessage(environment: string): string {
  return `This build names no spec revision, so an approval for "${environment}" can't bind to it. Run crewhaus compile, then crewhaus deploy activate.`;
}

/** Shown when an activation decided from records another activation changed first. */
export const ACTIVATION_RACED_MESSAGE = "another activation landed first; run it again";

/**
 * The core's activation gate: activation into a protected environment takes the same
 * approval quorum every pin move takes, bound to the deployment's spec revision. A build
 * that names no well-formed spec revision is refused there, since no approval can bind to
 * it.
 */
export const protectedEnvironmentGate: ActivationGate = {
  name: PROTECTED_ENVIRONMENT_GATE,
  check: async ({ harnessDir, deployment }) => {
    const environment = deployment["environment"];
    if (typeof environment !== "string" || environment === "") return { ok: true };
    const artifact = deployment["artifact"] as { specHash?: unknown } | undefined;
    const specHash = typeof artifact?.specHash === "string" ? artifact.specHash : "";
    const specName = specNameOf(harnessDir) ?? "";
    let answer: Awaited<ReturnType<typeof evaluateProtectedEnvGate>>;
    try {
      answer = await evaluateProtectedEnvGate({
        harnessRoot: harnessDir,
        specName,
        toEnv: environment,
        toVersion: String(deployment["id"]),
        specHash,
      });
    } catch (err) {
      return {
        ok: false,
        reason: `the protected-environment policy can't be read: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    if (!answer.protected) return { ok: true };
    if (!sameRevision(specHash, specHash)) {
      return { ok: false, reason: noSpecRevisionMessage(environment), verb: "crewhaus compile" };
    }
    if (answer.decision.satisfied) return { ok: true };
    return {
      ok: false,
      reason: `"${environment}" is a protected environment: ${answer.decision.reason}`,
      verb: `crewhaus deploy activate ${String(deployment["id"])} --environment ${environment}`,
      quorum: {
        spec: specName,
        environment,
        version: String(deployment["id"]),
        specHash,
      },
    };
  },
};

/**
 * Open the decision a protected environment's quorum answers, when an activation was
 * refused for want of it. The check itself writes nothing: a read that only asks whether
 * an activation would pass opens nothing. A decision that cannot be opened leaves the
 * refusal as it is.
 */
async function askQuorum(
  harnessDir: string,
  quorum: DeployQuorumSubject | undefined,
  now: number,
): Promise<void> {
  if (quorum === undefined) return;
  await openQuorumDecision(harnessDir, quorum, { now }).catch(() => undefined);
}

/** The env chain as names and a keyed digest of their names and bytes: never a value. */
async function envChainOf(
  harnessDir: string,
  key: CryptoKey,
): Promise<{ readonly files: readonly string[]; readonly digest: string }> {
  const chain = loadEnvChain(harnessDir, { nodeEnv: process.env["NODE_ENV"] });
  const files: string[] = [];
  const parts: string[] = [];
  for (const ref of chain.refs) {
    if (!ref.present) continue;
    const file = readEnvFileText(ref.path);
    if (file.kind !== "read") continue;
    files.push(ref.declaredAs);
    // The file's own bytes, never its decoded text: the digest names what is on disk.
    parts.push(ref.declaredAs, createHash("sha256").update(file.bytes).digest("hex"));
  }
  return { files, digest: await keyedDigest(key, "env-chain", parts) };
}

/** A managed harness's tenants root, absolute: its spawn env's, else the emitted default. */
function tenantsRootOf(harnessDir: string): string {
  const env = mergedSpawnEnv(process.env, harnessDir).env;
  const named = env["CREWHAUS_TENANTS_ROOT"];
  const root = typeof named === "string" && named !== "" ? named : MANAGED_DEFAULT_TENANTS_ROOT;
  return root.startsWith("/") ? root : `${harnessDir}/${root}`;
}

/** The id the harness is known by: its registry row's, else `harness.json`'s, else new. */
function harnessIdFor(harnessDir: string, registryId: string | undefined): string {
  if (registryId !== undefined && HARNESS_ID_RE.test(registryId)) return registryId;
  const identity = readHarnessIdentity(harnessDir);
  if (identity.state === "present") return identity.identity.id;
  return `hrn_${randomBytes(8).toString("hex")}`;
}

/**
 * Write `harness.json` when it is absent: the registry row's id when the directory is
 * registered, else a fresh one. Answers the id the harness is known by.
 *
 * First consumers: activation and `crewhaus deploy activate`, which names the harness in its
 * receipt's target.
 */
export function ensureHarnessIdentity(
  harnessDir: string,
  registryId?: string,
): { readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: string } {
  const existing = readHarnessIdentity(harnessDir);
  if (existing.state === "present") return { ok: true, id: existing.identity.id };
  if (existing.state === "unreadable") return { ok: false, reason: existing.reason };
  const written = writeHarnessIdentity(
    harnessDir,
    { id: harnessIdFor(harnessDir, registryId) },
    { ifAbsent: true },
  );
  return written.ok ? { ok: true, id: written.identity.id } : written;
}

export type ActivationRequest = {
  readonly harnessDir: string;
  /** The `dep_` id to activate. */
  readonly dep: string;
  /** The stored actor ref that activates (a `prn_`, or `local:#<digest>`). */
  readonly actor: string;
  /** True when the actor is a service principal: activation is a person's act. */
  readonly actorIsService?: boolean;
  /** The receipt id of the command that activates. */
  readonly cmd: string;
  /** Whether that is the harness's owner: what only an owner may accept or change. */
  readonly actorIsOwner?: boolean;
  /** What the owner accepts in place of evidence, for this activation. */
  readonly acknowledge?: readonly Acknowledgement[];
  /** The activation gates, in composition order; none when the start path activates. */
  readonly gates: readonly ActivationGate[] | typeof GATES_NOT_RUN;
  /**
   * The gates' answers of an earlier activation of this build, kept in place of what `gates`
   * answers here: a rollback's, whose build a person activated before.
   */
  readonly carried?: { readonly gates: GatesWord; readonly gateResults?: unknown };
  /**
   * Where a person runs it: this computer, or this computer as an installed service. It is
   * kept on the record, and says whether a reboot starts the build unless `autostart` does.
   */
  readonly host?: "here" | "service";
  /** Home's root, for the gates that read its connections. */
  readonly hangarRoot?: string;
  /** This CrewHaus's version, which a build has to be made with. */
  readonly version?: string;
  readonly environment?: string;
  /**
   * What the command that asks decided from: the active deployments it read, by their
   * generations (`readDeployments`). Others than these by now, and nothing is activated.
   */
  readonly decidedOver?: readonly unknown[];
  /** Whether reboot recovery starts this build. Default true. */
  readonly autostart?: boolean;
  /** The registry row's id, when the directory is registered. */
  readonly registryId?: string;
  readonly now?: () => number;
};

export type ActivationAnswer =
  | { readonly ok: true; readonly record: LedgerRecord; readonly superseded: readonly string[] }
  | {
      readonly ok: false;
      readonly code: OutcomeCode;
      readonly message: string;
      /** The deployment as it stands, when the refusal is about it. */
      readonly current?: LedgerRecord;
      /** The verb that does what was refused, when one does. */
      readonly verb?: string;
      /** Every gate's answer, when the gates were asked, so all of it is put right at once. */
      readonly gates?: readonly GateLine[];
    };

/**
 * The first protected-environment refusal activating `prepared` into `environment` makes,
 * read-only: every other environment whose active build it replaces takes its quorum for
 * this build, whatever the activation names and whichever gates it runs; and an activation
 * that runs no gates of its own (a start activating what it found) takes the quorum of the
 * environment it moves. Writes nothing. Undefined when no check refuses.
 *
 * First consumers: {@link activateDeployment} and a decide-only admission, so both decide
 * from the same checks.
 */
async function activationGateRefusal(
  harnessDir: string,
  actives: readonly LedgerRecord[],
  prepared: LedgerRecord,
  environment: string | undefined,
  gatesNotRun: boolean,
  actor: string,
  now: () => number,
): Promise<
  | { readonly reason: string; readonly verb?: string; readonly quorum?: DeployQuorumSubject }
  | undefined
> {
  for (const other of new Set(actives.map(environmentOf))) {
    if (other === undefined || other === environment) continue;
    const verdict = await protectedEnvironmentGate.check({
      harnessDir,
      deployment: { ...prepared, environment: other },
      actor,
      now: now(),
    });
    if (!verdict.ok) return verdict;
  }
  if (gatesNotRun && environment !== undefined) {
    const verdict = await protectedEnvironmentGate.check({
      harnessDir,
      deployment: { ...prepared, environment },
      actor,
      now: now(),
    });
    if (!verdict.ok) return verdict;
  }
  return undefined;
}

type AskedGates = {
  readonly lines: readonly GateLine[];
  /** The first refusal, which the answer is about. */
  readonly refused?: { readonly reason: string; readonly verb?: string };
  readonly quorum?: DeployQuorumSubject;
};

/** Ask every gate about one activation, whatever an earlier one answered. Writes nothing. */
async function askGates(
  gates: readonly ActivationGate[],
  ctx: Parameters<ActivationGate["check"]>[0],
): Promise<AskedGates> {
  const known = new Map<string, Promise<unknown>>();
  const facts = <T>(name: string, collect: () => Promise<T>): Promise<T> => {
    const held = known.get(name) ?? collect();
    known.set(name, held);
    return held as Promise<T>;
  };
  const lines: GateLine[] = [];
  let refused: AskedGates["refused"];
  let quorum: DeployQuorumSubject | undefined;
  for (const gate of gates) {
    const verdict = await gate.check({ ...ctx, facts });
    if (verdict.ok) {
      const code = verdict.code !== undefined ? { code: verdict.code } : {};
      const result = verdict.acknowledged === true ? "acknowledged" : "passed";
      lines.push({ gate: gate.name, result, ...code });
      continue;
    }
    const { reason, verb, code, ack, findings } = verdict;
    refused ??= { reason, ...(verb !== undefined ? { verb } : {}) };
    quorum ??= verdict.quorum;
    lines.push({
      gate: gate.name,
      result: verdict.result ?? "failed",
      say: reason,
      ...(code !== undefined ? { code } : {}),
      ...(verb !== undefined ? { verb } : {}),
      ...(ack !== undefined ? { ack } : {}),
      ...(findings !== undefined ? { findings } : {}),
    });
  }
  return {
    lines,
    ...(refused !== undefined ? { refused } : {}),
    ...(quorum !== undefined ? { quorum } : {}),
  };
}

/**
 * What each gate says of activating a prepared deployment now, read-only: nothing is asked
 * of anybody, and nothing is written.
 *
 * First consumers: `crewhaus deploy gates`, and Home's list of what an activation misses.
 */
export async function activationGateLines(
  request: Pick<
    ActivationRequest,
    | "harnessDir"
    | "dep"
    | "actor"
    | "actorIsOwner"
    | "acknowledge"
    | "environment"
    | "hangarRoot"
    | "version"
  > & { readonly gates: readonly ActivationGate[]; readonly now?: () => number },
): Promise<
  | { readonly ok: true; readonly lines: readonly GateLine[] }
  | { readonly ok: false; readonly code: OutcomeCode; readonly message: string }
> {
  const read = readDeployments(request.harnessDir);
  if (read.state === "unreadable") {
    const message = `the deployment records can't be read: ${read.reason}`;
    return { ok: false, code: "unavailable", message };
  }
  const record =
    read.state === "present" ? read.records.find((r) => r["id"] === request.dep) : undefined;
  if (record === undefined) {
    const message = `no deployment ${request.dep} in this harness`;
    return { ok: false, code: "not_found", message };
  }
  const environment =
    request.environment ?? environmentOf(read.state === "present" ? read.active : undefined);
  const asked = await askGates(request.gates, {
    harnessDir: request.harnessDir,
    deployment: { ...record, ...(environment !== undefined ? { environment } : {}) },
    actor: request.actor,
    now: (request.now ?? (() => Date.now()))(),
    ...gateContextOf(request),
  });
  return { ok: true, lines: asked.lines };
}

/** What a gate is told of who activates, and where Home is. */
const gateContextOf = (
  request: Pick<ActivationRequest, "actorIsOwner" | "acknowledge" | "hangarRoot" | "version">,
) => ({
  ...(request.actorIsOwner !== undefined ? { actorIsOwner: request.actorIsOwner } : {}),
  ...(request.acknowledge !== undefined ? { acknowledge: request.acknowledge } : {}),
  ...(request.hangarRoot !== undefined ? { hangarRoot: request.hangarRoot } : {}),
  ...(request.version !== undefined ? { version: request.version } : {}),
});

/** The word a list of answers comes to, once none refused. */
const gatesWordOf = (lines: readonly GateLine[]): GatesWord =>
  lines.some((line) => line.result === "acknowledged") ? "acknowledged" : "passed";

/**
 * Put a build in the bundle directory before its record says it runs. One that is not kept
 * goes on when the directory holds it already, and is kept then. Answers why it cannot.
 */
async function putInPlace(
  harnessDir: string,
  prepared: LedgerRecord,
  now: () => number,
): Promise<string | undefined> {
  const artifact = artifactOf(prepared);
  if (artifact === undefined) return NOT_KEPT_MESSAGE;
  const placed = await materializeBuild(harnessDir, artifact.digest);
  if (placed.state === "refused") return placed.message;
  if (placed.state !== "not-kept") return undefined;
  const files = collectBuildFiles(harnessDir, artifact);
  if (!Array.isArray(files) || bundleDigest(files) !== artifact.digest) return NOT_KEPT_MESSAGE;
  const [link] = linkEntriesOf(files);
  if (link !== undefined) return buildLinkMessage(link);
  await keepBuild(harnessDir, prepared, now);
  return undefined;
}

/** Keep a copy of the build in place. What cannot be kept runs all the same. */
async function keepBuild(
  harnessDir: string,
  record: LedgerRecord,
  now: () => number,
): Promise<void> {
  const artifact = record["artifact"] as (BuildToKeep & { digest?: string }) | undefined;
  if (artifact === undefined) return;
  const path = findSpecPath(harnessDir);
  const saved = path === undefined ? undefined : readSpecText(path);
  const { digest: _, ...build } = artifact;
  const own = saved !== undefined && sameRevision(specRevision(saved), artifact.specHash);
  await retainBuild(harnessDir, build, { now, ...(own ? { specText: saved } : {}) });
}

/** Put back what the records say runs, after an activation that lost to another one. */
async function putActiveInPlace(harnessDir: string): Promise<void> {
  const active = activeDeployment(harnessDir);
  // What cannot be put back now, the next automatic start puts back.
  if (active !== undefined) await materializeBuild(harnessDir, active.digest);
}

/**
 * Activate a prepared deployment: run every activation gate against it, put its kept build
 * in the bundle directory, move it to `active` with a compare-and-set, then move every other
 * active deployment to `superseded`. A refusal names every gate that is not passed. A build
 * that is no longer kept, and is not the one in place, is refused before anything changes;
 * an activation that loses to another one puts the winner's build back. A start that runs no
 * gates puts nothing in place: it runs what is there. Each row
 * restates the whole record. Writes `harness.json` when it is absent. A digest key that
 * cannot be read refuses before anything is written. The environment and the gates are
 * decided from one read of the records, and the compare-and-set applies only while the
 * active deployments are still the ones that read saw, at the same generations; otherwise
 * it refuses with `conflict` and the activation can be run again.
 *
 * First consumers: `crewhaus deploy activate`, Home's activate route and a person's start.
 */
export async function activateDeployment(request: ActivationRequest): Promise<ActivationAnswer> {
  const now = request.now ?? (() => Date.now());
  if (request.actorIsService === true) {
    return {
      ok: false,
      code: "forbidden",
      message: "activating a deployment is a person's act; a service principal cannot do it",
    };
  }
  if ((request.acknowledge ?? []).length > 0 && request.actorIsOwner !== true) {
    return {
      ok: false,
      code: "forbidden",
      message: "only the harness's owner may accept an activation without its evidence",
    };
  }
  await writeOwedMoves(deploymentsLedger(request.harnessDir));
  const read = readDeployments(request.harnessDir);
  if (read.state === "unreadable") {
    return {
      ok: false,
      code: "unavailable",
      message: `the deployment records can't be read: ${read.reason}`,
    };
  }
  const prepared =
    read.state === "present" ? read.records.find((r) => r["id"] === request.dep) : undefined;
  if (prepared === undefined) {
    return {
      ok: false,
      code: "not_found",
      message: `no deployment ${request.dep} in this harness`,
    };
  }
  // Active, and an earlier one is too: its activation stopped between its two moves. Asked for
  // again, it is finished.
  const active = read.state === "present" ? read : undefined;
  if (active?.active?.["id"] === request.dep && active.activeGens.length > 1) {
    return finishActivation(request.harnessDir, prepared, now());
  }
  if (prepared["state"] !== "prepared") {
    return {
      ok: false,
      code: "conflict",
      message: `${request.dep} is ${String(prepared["state"])}, not prepared`,
      current: prepared,
    };
  }
  const running = read.state === "present" ? read : { active: undefined, activeGens: [] };
  if (
    request.decidedOver !== undefined &&
    JSON.stringify(request.decidedOver) !== JSON.stringify(running.activeGens)
  ) {
    return {
      ok: false,
      code: "conflict",
      message: "Another build was activated meanwhile. Look at it, then try again.",
      ...(running.active !== undefined ? { current: running.active } : {}),
    };
  }
  const key = await ensureDigestKey(request.harnessDir);
  if (key.state !== "present") {
    return {
      ok: false,
      code: "unavailable",
      message: "the harness's digest key cannot be read; nothing was done",
    };
  }

  // The environment the activation moves: the one it names, else the one the active build
  // runs in, so leaving the name out never leaves out that environment's gate.
  const actives =
    read.state === "present" ? read.records.filter((r) => r["state"] === "active") : [];
  const environment =
    request.environment ?? environmentOf(read.state === "present" ? read.active : undefined);
  // How an earlier activation's checks stood is that one's: only `carried`, or the gates asked
  // now, say it of this one.
  const { gateResults: _, ...build } = prepared;
  const candidate: LedgerRecord = {
    ...build,
    ...(environment !== undefined ? { environment } : {}),
  };
  const refused = await activationGateRefusal(
    request.harnessDir,
    actives,
    prepared,
    environment,
    request.gates === GATES_NOT_RUN,
    request.actor,
    now,
  );
  if (refused !== undefined) {
    await askQuorum(request.harnessDir, refused.quorum, now());
    return {
      ok: false,
      code: "conflict",
      message: refused.reason,
      current: prepared,
      ...(refused.verb !== undefined ? { verb: refused.verb } : {}),
    };
  }
  let lines: readonly GateLine[] = [];
  if (request.gates !== GATES_NOT_RUN) {
    const asked = await askGates(request.gates, {
      harnessDir: request.harnessDir,
      deployment: candidate,
      actor: request.actor,
      now: now(),
      ...gateContextOf(request),
    });
    lines = asked.lines;
    if (asked.refused !== undefined) {
      await askQuorum(request.harnessDir, asked.quorum, now());
      return {
        ok: false,
        code: "conflict",
        message: asked.refused.reason,
        current: prepared,
        ...(asked.refused.verb !== undefined ? { verb: asked.refused.verb } : {}),
        gates: lines,
      };
    }
    const missing = await putInPlace(request.harnessDir, prepared, now);
    if (missing !== undefined) {
      return {
        ok: false,
        code: "conflict",
        message: missing,
        current: prepared,
        ...(missing === NOT_KEPT_MESSAGE ? { verb: "crewhaus compile crewhaus.yaml --stage" } : {}),
      };
    }
  } else if (prepared["kept"] !== true) {
    await keepBuild(request.harnessDir, prepared, now);
  }
  // The packages installed for it, by a compile or by hand, are the ones it goes on with.
  await keepLockfile(request.harnessDir, String(artifactOf(prepared)?.digest));

  const identity = ensureHarnessIdentity(request.harnessDir, request.registryId);
  const artifact = prepared["artifact"] as { shape?: unknown } | undefined;
  const envChain = await envChainOf(request.harnessDir, key.hmac);
  const next: LedgerRecord = {
    ...candidate,
    ...(identity.ok ? { harness: identity.id } : {}),
    state: "active",
    activatedBy: request.actor,
    activatedAt: new Date(now()).toISOString(),
    autostart: request.autostart ?? request.host !== "here",
    ...(request.host !== undefined ? { host: request.host } : {}),
    kept: isKept(request.harnessDir, String(artifactOf(prepared)?.digest)),
    ...(request.carried ??
      (request.gates === GATES_NOT_RUN
        ? { gates: GATES_NOT_RUN }
        : {
            gates: gatesWordOf(lines),
            gateResults: lines.map(({ gate, result, code }) => ({
              gate,
              result,
              ...(code !== undefined ? { code } : {}),
            })),
          })),
    ...(artifact?.shape === "managed" ? { tenantsRoot: tenantsRootOf(request.harnessDir) } : {}),
    envChain,
    cmd: request.cmd,
  };
  Reflect.deleteProperty(next, "gen");
  Reflect.deleteProperty(next, "claim");
  const ledger = deploymentsLedger(request.harnessDir);
  const moved = await casAppendForLine(ledger, request.dep, "prepared", next, {
    inState: "active",
    exactly: read.state === "present" ? read.activeGens : [],
  });
  if (request.gates !== GATES_NOT_RUN && !isSpent(moved)) {
    await putActiveInPlace(request.harnessDir).catch(() => undefined);
  }
  if (!moved.ok && moved.claimed !== true) {
    const why = `nothing was activated, since it can't be written down now: ${moved.reason}`;
    return { ok: false, code: "unavailable", message: why };
  }
  if (moved.ok && !moved.applied && moved.precondition === "changed") {
    return {
      ok: false,
      code: "conflict",
      message: ACTIVATION_RACED_MESSAGE,
      ...(moved.current !== null ? { current: moved.current } : {}),
    };
  }
  if (moved.ok && !moved.applied) {
    return {
      ok: false,
      code: "conflict",
      message: `${request.dep} was moved by another command first`,
      ...(moved.current !== null ? { current: moved.current } : {}),
    };
  }
  // One that is claimed is active: every reader sees it, and the next writer adds its line.
  return finishActivation(request.harnessDir, moved.ok ? moved.record : next, now());
}

/** What follows from an activation that is made: the earlier one ends, and its quorum's question. */
async function finishActivation(
  harnessDir: string,
  record: LedgerRecord,
  now: number,
): Promise<ActivationAnswer> {
  const dep = String(record["id"]);
  const superseded = await supersedeEarlier(harnessDir, dep, String(record["activatedAt"]));
  const environment = environmentOf(record);
  const activatedHash = (record["artifact"] as { specHash?: unknown } | undefined)?.specHash;
  if (environment !== undefined && typeof activatedHash === "string") {
    // The quorum's question is answered: it stops waiting. The activation stands either way.
    await settleQuorumDecision(
      harnessDir,
      { spec: specNameOf(harnessDir) ?? "", environment, version: dep, specHash: activatedHash },
      { now },
    ).catch(() => false);
  }
  return { ok: true, record, superseded };
}

/** A record's `environment`, when it names one. */
function environmentOf(record: LedgerRecord | undefined): string | undefined {
  const environment = record?.["environment"];
  return typeof environment === "string" && environment !== "" ? environment : undefined;
}

/** Whether active row `a` was activated before `b`: by `activatedAt`, then by id. */
function activatedBefore(
  a: { readonly at: string; readonly id: string },
  b: { readonly at: string; readonly id: string },
): boolean {
  return a.at < b.at || (a.at === b.at && a.id < b.id);
}

/**
 * Move every active deployment activated before `dep` to `superseded`, each row restating
 * its whole record. One activated after it is left alone, so two activations that land
 * together leave the later one active, whichever finishes first.
 *
 * First consumer: {@link activateDeployment}, after its own compare-and-set.
 */
export async function supersedeEarlier(
  harnessDir: string,
  dep: string,
  activatedAt: string,
): Promise<string[]> {
  const superseded: string[] = [];
  const after = readDeployments(harnessDir);
  if (after.state !== "present") return superseded;
  const ledger = deploymentsLedger(harnessDir);
  const mine = { at: activatedAt, id: dep };
  for (const record of after.records) {
    if (record["state"] !== "active" || record["id"] === dep) continue;
    const id = String(record["id"]);
    const at = typeof record["activatedAt"] === "string" ? record["activatedAt"] : "";
    if (!activatedBefore({ at, id }, mine)) continue;
    const rest: LedgerRecord = { ...record, state: "superseded" };
    const answer = await casAppend(ledger, id, "active", rest);
    if (isSpent(answer)) superseded.push(id);
  }
  return superseded;
}

/** The stamp `crewhaus compile` writes into a bundle's manifest, when there is one. */
function compiledWithOf(bundleDir: string): string | undefined {
  try {
    const manifest = JSON.parse(readRegularText(`${bundleDir}/package.json`, RECORD_MAX_BYTES)) as {
      crewhaus?: { compiledWith?: unknown };
    };
    const value = manifest.crewhaus?.compiledWith;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Shown when a start finds a bundle at the harness root that no compile recorded. */
export const ROOT_BUNDLE_UNRECORDED_MESSAGE =
  "A build at the harness root is recorded only by crewhaus compile. Compile it again (crewhaus compile <spec> -o .), then start it.";

/**
 * The boot inputs the saved spec names (its stdio MCP servers' local files), read the way
 * compile reads them from the lowered spec. Undefined when the spec cannot be read.
 */
function bootInputsOfSpec(harnessDir: string, specPath: string | undefined): string[] | undefined {
  if (specPath === undefined) return [];
  const text = readSpecText(specPath);
  if (text === undefined) return undefined;
  try {
    // Bun reads a byte order mark as part of the first key; compile does not.
    const parsed: unknown = Bun.YAML.parse(text.replace(/^\uFEFF/, ""));
    return bootInputsOf(harnessDir, parsed);
  } catch {
    return undefined;
  }
}

/**
 * The `prepared` record a start would write for the build on disk, read without writing:
 * the bundle, its resolver configuration and the boot inputs the saved spec names. A bundle
 * at the harness root is recorded only by compile, which knows the files it wrote; a build
 * whose files hold a link is refused, naming it. The record names a spec revision only when
 * the bundle's stamped manifest names the saved spec's, so it never claims spec text the
 * build did not come from.
 */
function currentBuildRecord(
  harnessDir: string,
  target: string,
  registryId: string | undefined,
):
  | { readonly record: LedgerRecord; readonly build: BuildToKeep; readonly specText?: string }
  | { readonly message: string } {
  const bundle = resolveBundle(harnessDir, target);
  if (bundle === undefined) return { message: "no compiled bundle found" };
  const entry = relative(harnessDir, bundle.entryPath).split("\\").join("/");
  if (bundleDirOf(entry) === ".") return { message: ROOT_BUNDLE_UNRECORDED_MESSAGE };
  const specPath = findSpecPath(harnessDir);
  const bootInputs = bootInputsOfSpec(harnessDir, specPath);
  if (bootInputs === undefined) {
    return {
      message:
        "The spec can't be read, so the files it starts with can't be recorded. Fix crewhaus.yaml, then start it.",
    };
  }
  const artifactBase = { entry, bootInputs };
  const files = collectBuildFiles(harnessDir, artifactBase);
  if (!Array.isArray(files)) return { message: `the build can't be read: ${files.unreadable}` };
  const [link] = linkEntriesOf(files);
  if (link !== undefined) return { message: buildLinkMessage(link) };
  const specText = specPath === undefined ? undefined : readSpecText(specPath);
  const saved = specText === undefined ? undefined : specRevision(specText);
  const stamped = readBundleStamp(bundle.bundleDir)?.specHash;
  const specHash = sameRevision(stamped, saved) ? saved : undefined;
  const compiledWith = compiledWithOf(bundle.bundleDir);
  const identity = readHarnessIdentity(harnessDir);
  const harness =
    registryId !== undefined
      ? registryId
      : identity.state === "present"
        ? identity.identity.id
        : undefined;
  const build = {
    ...(specHash !== undefined ? { specHash } : {}),
    ...(compiledWith !== undefined ? { compiledWith } : {}),
    shape: target,
    ...artifactBase,
  };
  return {
    record: {
      state: "prepared",
      ...(harness !== undefined ? { harness } : {}),
      artifact: { digest: bundleDigest(files), ...build },
      preparedBy: "start",
    },
    build,
    ...(specHash !== undefined && specText !== undefined ? { specText } : {}),
  };
}

/**
 * Record the build on disk as a `prepared` deployment ({@link currentBuildRecord}), and keep
 * a copy of it. A build that cannot be kept is recorded all the same, and says so.
 */
async function recordCurrentBuild(
  harnessDir: string,
  target: string,
  registryId: string | undefined,
  now: () => number,
): Promise<{ readonly id: string } | { readonly message: string }> {
  const current = currentBuildRecord(harnessDir, target, registryId);
  if ("message" in current) return current;
  const { build, record, specText } = current;
  const kept = await retainBuild(harnessDir, build, {
    now,
    ...(specText !== undefined ? { specText } : {}),
  });
  const id = mintId("dep", { now: now() });
  const answer = await casAppend(deploymentsLedger(harnessDir), id, null, {
    id,
    ...record,
    kept: kept.kept && kept.digest === artifactOf(record)?.digest,
  });
  if (!answer.ok) return { message: answer.reason };
  if (!answer.applied) return { message: "the deployment could not be recorded" };
  return { id };
}

/** The head a person's start comes from. */
export type StartHead = "cli-direct" | "group" | "home" | "server" | "sdk";

export type AdmitOptions = {
  readonly head: StartHead;
  /** The entry the launch runs, posix, relative to the harness; resolved from the target
   *  when absent. */
  readonly entry?: string;
  /** True when the harness had no deployment record when the start began, before any
   *  compile the start ran recorded one. */
  readonly ledgerAbsent?: boolean;
  /** The stored actor ref that starts it. */
  readonly actor: string;
  readonly registryId?: string;
  /** The receipt of the start, when there is one. */
  readonly cmd?: string;
  readonly now?: () => number;
  /** Decide every refusal without writing: answer `{ ok: true }` where the start would
   *  record and activate. The digest key, the deployment records, the build and every
   *  protected-environment check the activation runs are decided from what is on disk now;
   *  nothing is recorded or activated, and no key is created. A record another command
   *  changes in between is still refused by the start itself. A restart asks this before it
   *  stops a running daemon. */
  readonly decideOnly?: boolean;
};

function deploymentOfRecord(record: LedgerRecord): ActiveDeployment | undefined {
  const artifact = record["artifact"] as { digest?: unknown; specHash?: unknown } | undefined;
  if (typeof artifact?.digest !== "string") return undefined;
  return {
    id: String(record["id"]),
    ...(typeof artifact.specHash === "string" ? { specHash: artifact.specHash } : {}),
    digest: artifact.digest,
    record,
  };
}

/** The newest prepared deployment whose build is the one on disk and the one the launch
 *  runs, when there is one. A build whose files hold a link is never one. */
function preparedMatchingBuild(
  harnessDir: string,
  entry: string | undefined,
): { readonly id: string } | undefined {
  const read = readDeployments(harnessDir);
  if (read.state !== "present") return undefined;
  for (let i = read.records.length - 1; i >= 0; i--) {
    const record = read.records[i] as LedgerRecord;
    if (record["state"] !== "prepared") continue;
    const artifact = artifactOf(record);
    if (artifact === undefined) continue;
    if (entry !== undefined && artifact.entry !== entry) continue;
    const files = collectBuildFiles(harnessDir, artifact);
    if (!Array.isArray(files) || linkEntriesOf(files).length > 0) continue;
    if (bundleDigest(files) === artifact.digest) return { id: String(record["id"]) };
  }
  return undefined;
}

/** The id a decide-only admission gives a build no record names yet: never one `mintId`
 *  mints, so no approval naming a deployment matches it, as none matches a fresh id. */
const UNRECORDED_DEPLOYMENT_ID = "dep_unrecorded";

/**
 * {@link recordAndActivate}'s refusals, decided from the records, the digest key and the
 * approvals on disk, writing nothing: a digest key that cannot be read refuses (an absent
 * one is created only by the start itself), deployment records that cannot be read refuse,
 * the build is the prepared record of exactly this build or the record the start would
 * write for it, and every protected-environment check its activation runs is asked.
 */
async function decideRecordAndActivate(
  harnessDir: string,
  target: string,
  options: AdmitOptions,
): Promise<AdmitAnswer> {
  const key = await readDigestKey(harnessDir);
  if (key.state === "unreadable") {
    return { ok: false, message: "the harness's digest key cannot be read; nothing was done" };
  }
  const read = readDeployments(harnessDir);
  if (read.state === "unreadable") {
    return { ok: false, message: `the deployment records can't be read: ${read.reason}` };
  }
  const records = read.state === "present" ? read.records : [];
  const matching = preparedMatchingBuild(
    harnessDir,
    options.entry ?? resolvedEntryOf(harnessDir, target),
  );
  let prepared = matching === undefined ? undefined : records.find((r) => r["id"] === matching.id);
  if (prepared === undefined) {
    const current = currentBuildRecord(harnessDir, target, options.registryId);
    if ("message" in current) return { ok: false, message: current.message };
    prepared = { id: UNRECORDED_DEPLOYMENT_ID, ...current.record };
  }
  const refused = await activationGateRefusal(
    harnessDir,
    records.filter((r) => r["state"] === "active"),
    prepared,
    environmentOf(read.state === "present" ? read.active : undefined),
    true,
    options.actor,
    options.now ?? (() => Date.now()),
  );
  return refused !== undefined ? { ok: false, message: refused.reason } : { ok: true };
}

async function recordAndActivate(
  harnessDir: string,
  target: string,
  options: AdmitOptions,
  autostart: boolean,
): Promise<AdmitAnswer> {
  if (options.decideOnly === true) {
    return decideRecordAndActivate(harnessDir, target, options);
  }
  const now = options.now ?? (() => Date.now());
  // A prepared record of exactly this build (a compile's, with its boot inputs and policy
  // revision) is activated as it is; otherwise the build is recorded first.
  const recorded =
    preparedMatchingBuild(harnessDir, options.entry ?? resolvedEntryOf(harnessDir, target)) ??
    (await recordCurrentBuild(harnessDir, target, options.registryId, now));
  if ("message" in recorded) return { ok: false, message: recorded.message };
  const activated = await activateDeployment({
    harnessDir,
    dep: recorded.id,
    actor: options.actor,
    cmd: options.cmd ?? recorded.id,
    gates: GATES_NOT_RUN,
    autostart,
    ...(options.registryId !== undefined ? { registryId: options.registryId } : {}),
    now,
  });
  if (!activated.ok) return { ok: false, message: activated.message };
  const deployment = deploymentOfRecord(activated.record);
  return deployment !== undefined ? { ok: true, deployment } : { ok: true };
}

/**
 * Whether a person's start may run the build on disk, by head:
 *
 * | Found | Start |
 * |---|---|
 * | no deployment record at all | record the build and activate it, not autostarted, from any head |
 * | the build is the active one | runs |
 * | otherwise, `cli-direct` (`crewhaus daemon start|restart`) | records the build and activates it, never into a protected environment |
 * | otherwise (Home, a group start, the server, the SDK) | refused: the build is not active |
 *
 * A build whose files hold a link is refused, naming it. With `decideOnly`, every refusal
 * the start would make from the records, the digest key and the approvals on disk now is
 * answered, and nothing is written: no record, no activation, no key, no `harness.json`. A
 * record another command changes in between is still refused by the start itself, whose
 * activation applies only while the active deployments are the ones it read.
 *
 * First consumers: the CLI's and Home's supervisor builders, as `SupervisorOptions.admit`.
 */
export async function admitExplicitStart(
  harnessDir: string,
  target: string,
  options: AdmitOptions,
): Promise<AdmitAnswer> {
  const read = readDeployments(harnessDir);
  if (read.state === "unreadable") {
    return { ok: false, message: `The deployment records can't be read (${read.reason}).` };
  }
  if (read.state === "absent") return recordAndActivate(harnessDir, target, options, false);
  // A harness with no record when this start began, whose only records are what this
  // start's own compile prepared, is still a harness from before deployments.
  if (
    options.ledgerAbsent === true &&
    read.active === undefined &&
    read.records.every((r) => r["state"] === "prepared")
  ) {
    return recordAndActivate(harnessDir, target, options, false);
  }
  const check = verifyActiveBuild(harnessDir, target, options.entry);
  if (check.ok) return { ok: true, deployment: check.deployment };
  if (options.head !== "cli-direct") {
    return {
      ok: false,
      message:
        check.reason === "no-active"
          ? NO_ACTIVE_BUILD_ACTIVATE_MESSAGE
          : check.reason === "link"
            ? check.message
            : BUILD_NOT_ACTIVE_MESSAGE,
    };
  }
  const environment = activeDeployment(harnessDir)?.record["environment"];
  if (typeof environment === "string" && environment !== "") {
    // A start never activates into an environment that takes a quorum.
    const protectedEnv = await evaluateProtectedEnvGate({
      harnessRoot: harnessDir,
      specName: specNameOf(harnessDir) ?? "",
      toEnv: environment,
      toVersion: "start",
      specHash: "",
    }).then(
      (answer) => answer.protected,
      () => true,
    );
    if (protectedEnv) {
      return {
        ok: false,
        message: `The active build is in the protected environment "${environment}". Activate this build there with crewhaus deploy activate --environment ${environment}.`,
      };
    }
  }
  return recordAndActivate(harnessDir, target, options, true);
}

/** The `dep_` id a receipt's target names, when it names a deployment. */
export function deploymentIdOf(target: string): string | undefined {
  const parsed = parseRef(target);
  if ("error" in parsed || parsed.kind !== "deployment") return undefined;
  return parsed.id;
}

/**
 * Did an activation happen? A receipt names the deployment it activates (`<hrn>/deployment/
 * <dep_>`), or only the harness (Home's activate route targets `home/harness/<hrn>`):
 *
 * | Target | Deployments | Answer |
 * |---|---|---|
 * | a `dep_` | that one active with this receipt's id as its `cmd` | `done` |
 * | a `dep_` | that one still `prepared` | `not-done` |
 * | a `dep_` | anything else, or unreadable | `unknown` |
 * | the harness | unreadable | `unknown` |
 * | the harness | none recorded | `not-done` |
 * | the harness | a record whose `cmd` is this receipt's id, whatever its later state | `done` |
 * | the harness | no record carries it | `not-done` |
 *
 * The `cmd` is written in the same compare-and-set that activates, so a record carrying it
 * was activated by this command. A harness with no live directory, and any other target,
 * are `unknown`.
 */
export function reconcileActivation(
  receipt: CommandReceipt,
  ctx: { readonly harnessDir: string | undefined },
): Reconciliation {
  if (ctx.harnessDir === undefined) return "unknown";
  const dep = deploymentIdOf(receipt.target);
  if (dep === undefined) {
    const parsed = parseRef(receipt.target);
    if ("error" in parsed || parsed.kind !== "harness") return "unknown";
    const all = readDeployments(ctx.harnessDir);
    if (all.state === "unreadable") return "unknown";
    if (all.state === "absent") return "not-done";
    return all.records.some((r) => r["cmd"] === receipt.id) ? "done" : "not-done";
  }
  const read = readDeployments(ctx.harnessDir);
  if (read.state !== "present") return "unknown";
  const record = read.records.find((r) => r["id"] === dep);
  if (record === undefined) return "unknown";
  if (record["state"] === "active" && record["cmd"] === receipt.id) return "done";
  if (record["state"] === "prepared") return "not-done";
  return "unknown";
}

/**
 * Did a build a command prepared get recorded? Its row carries the receipt as `preparedCmd`,
 * whatever became of the build since; a harness whose records cannot be read is `unknown`.
 *
 * First consumer: the `deployments.prepare` reconciler.
 */
export function reconcilePrepared(
  receipt: CommandReceipt,
  ctx: { readonly harnessDir: string | undefined },
): Reconciliation {
  if (ctx.harnessDir === undefined) return "unknown";
  const read = readDeployments(ctx.harnessDir);
  if (read.state === "unreadable") return "unknown";
  const records = read.state === "present" ? read.records : [];
  return records.some((r) => r["preparedCmd"] === receipt.id) ? "done" : "not-done";
}
