/**
 * Controls through the API: each submits the operation's own command kind. Pause,
 * resume, disable and enable write the operator record inline, then ask a running
 * harness to apply it now and report what it answered, in the CLI's words: confirmed,
 * within a second, when it starts, or recorded but not enforced by an older build;
 * start, stop, restart and drain are carried out by the control service's executors
 * through Home's supervisor. Retire is a dry run by default: it lists the steps and hands
 * back a nonce, bound to this harness and this caller for ten minutes, that the real run
 * needs with the harness's typed name.
 */
import { randomBytes } from "node:crypto";
import {
  AREA_RUNTIMES,
  type OperatorControlKind,
  type Settlement,
  applyOperatorControl,
  outcomeOf,
  retireItems,
  retireRevokers,
  retireSteps,
} from "@crewhaus/control-service";
import { isControlLane } from "@crewhaus/gateway-protocol/control-client";
import { readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import { containedSessionRoot } from "@crewhaus/session-store";
import { requestAllows, systemAccess, visibleToRequest, withRequestAccess } from "../access";
import type { V1Handler } from "./context";
import { V1Error } from "./errors";
import { harnessOf, liveDirOr409 } from "./resolve";
import { acceptedAnswer, submitCommand } from "./submit";

function operatorControl(kind: OperatorControlKind): V1Handler {
  return async (ctx) => {
    const entry = harnessOf(ctx);
    const dir = liveDirOr409(entry);
    const submitted = await submitCommand(ctx, {
      target: `home/harness/${entry.id}`,
      ledger: { harness: dir },
      effect: async (receipt) => {
        // Adopt before acting: a supervisor Home holds records the port it sees in the
        // runfile, and Home asks the port it holds.
        let held: { readonly controlPort?: number | undefined } | undefined;
        try {
          held = await ctx.deps.controlTarget?.(entry);
        } catch {
          held = undefined;
        }
        const client = ctx.deps.controlClient;
        const probe = ctx.deps.processProbe;
        const answer = await applyOperatorControl(
          {
            receipt,
            harnessDir: dir,
            now: ctx.deps.now,
            ...(probe !== undefined ? { probe } : {}),
          },
          {
            kind,
            ...(ctx.body["quiet"] === true ? { quiet: true } : {}),
            ...(client !== undefined
              ? {
                  reload: (target) =>
                    client.reload({
                      ...target,
                      controlPort: held?.controlPort ?? target.controlPort,
                    }),
                }
              : {}),
          },
        );
        return { settle: answer.settle, value: answer.line };
      },
    });
    return acceptedAnswer(
      submitted,
      submitted.value !== undefined ? { line: submitted.value } : {},
      dir,
    );
  };
}

function daemonControl(): V1Handler {
  return async (ctx) => {
    const entry = harnessOf(ctx);
    const dir = liveDirOr409(entry);
    // Carried out by the kind's executor, through Home's supervisor.
    const submitted = await submitCommand(ctx, {
      target: `home/harness/${entry.id}`,
      ledger: { harness: dir },
    });
    return acceptedAnswer(submitted, {}, dir);
  };
}

/**
 * Wake one of a daemon's timer lanes now: `heartbeat`, `schedule` or `schedule:<name>`.
 * The lane is checked against the one lane grammar here as well as by the request schema,
 * so a lane outside it is refused `invalid` before a receipt is written or the daemon's
 * control port is asked. The receipt settles on what the daemon answered: `succeeded`
 * once the tick is started, `rejected` when the daemon armed no such lane or its operator
 * paused or disabled it, `failed` otherwise. Nothing else carries a wake out, so recovery
 * settles one that was interrupted `unknown`.
 */
const wake: V1Handler = async (ctx) => {
  const lane = ctx.body["lane"];
  if (typeof lane !== "string" || !isControlLane(lane)) {
    throw new V1Error({
      status: 422,
      code: "invalid",
      reason: "lane",
      message: "Name a lane: heartbeat, schedule or schedule:<name>.",
    });
  }
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const client = ctx.deps.controlClient;
  const targetOf = ctx.deps.controlTarget;
  if (client === undefined || targetOf === undefined) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "no_control_client",
      message: "This Home cannot reach a harness's daemon.",
    });
  }
  const by = ctx.access.caller.principal;
  const submitted = await submitCommand<undefined>(ctx, {
    target: `home/harness/${entry.id}`,
    ledger: { harness: dir },
    effect: async () => {
      // Adopt before acting: Home asks the port it holds.
      let answer: Parameters<typeof wakeSettlement>[0];
      try {
        answer = await client.wake(await targetOf(entry), { lane, by });
      } catch {
        answer = { ok: false, code: "unreachable" };
      }
      return { settle: wakeSettlement(answer, lane), value: undefined };
    },
  });
  return acceptedAnswer(submitted, {}, dir);
};

/** How a wake ends, by what the daemon answered. */
function wakeSettlement(
  answer: { readonly ok: true } | { readonly ok: false; readonly code: string },
  lane: string,
): Settlement {
  if (answer.ok) {
    return {
      state: "succeeded",
      effects: [{ kind: "run", status: "done", observed: "started", note: `lane ${lane}` }],
    };
  }
  switch (answer.code) {
    case "lane_not_armed":
      return { state: "rejected", outcome: outcomeOf("precondition_failed") };
    case "paused":
      return { state: "rejected", outcome: outcomeOf("paused") };
    case "disabled":
      return { state: "rejected", outcome: outcomeOf("disabled") };
    default:
      return { state: "failed", outcome: outcomeOf("unavailable") };
  }
}

/**
 * The steps a retirement runs from Home, in order. The archive is the CLI's. They stop at
 * the first that fails: nothing is recorded as retired, and its registry row stays, unless
 * every step before has done its part.
 */
const RETIRE_STEPS = [
  "stopAndDisable",
  "cancelQueuedRuns",
  "expireDecisions",
  "revokeStandingRules",
  "revokeConnections",
  "keepDisabled",
  "recordLifecycle",
  "archiveRegistryRow",
] as const;

const NONCE_TTL_MS = 10 * 60_000;
const nonces = new Map<
  string,
  { readonly harness: string; readonly caller: string; readonly exp: number }
>();

function mintNonce(harness: string, caller: string, now: number): string {
  for (const [key, held] of nonces) if (held.exp <= now) nonces.delete(key);
  const nonce = randomBytes(16).toString("hex");
  nonces.set(nonce, { harness, caller, exp: now + NONCE_TTL_MS });
  return nonce;
}

function spendNonce(nonce: string, harness: string, caller: string, now: number): boolean {
  const held = nonces.get(nonce);
  nonces.delete(nonce);
  return held !== undefined && held.harness === harness && held.caller === caller && held.exp > now;
}

type RetireAnswer = {
  readonly steps: readonly Readonly<Record<string, unknown>>[];
  readonly remedy?: string;
};

const retire: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const caller = ctx.access.caller.principal;
  const slug = entry.slug ?? entry.specName;
  const archiveNote = {
    kind: "archive",
    status: "manual",
    note: "Its files stay where they are. Run `crewhaus retire <spec>` on Home's computer to archive them.",
  };
  // The run and its plan ask the same records, for the same caller.
  const asked = {
    harnessDir: dir,
    harnessId: entry.id,
    hangarRoot: ctx.deps.hangarRoot,
    registry: ctx.deps.registry,
    sees: visibleToRequest,
    paths: requestAllows("home.registry.manage"),
    now: ctx.deps.now,
    revokers: retireRevokers(AREA_RUNTIMES),
  };
  if (ctx.body["dryRun"] !== false) {
    const { items } = await retireItems(asked);
    return {
      status: 200,
      body: {
        dryRun: true,
        steps: [
          ...RETIRE_STEPS.map((kind) => ({ kind, status: "planned" })),
          // What the retire leaves standing, as the retire itself says it.
          ...items.filter((item) => item.status === "skipped"),
          archiveNote,
        ],
        nonce: mintNonce(entry.id, caller, ctx.deps.now()),
      },
      scrubDir: dir,
    };
  }
  if (ctx.body["confirmName"] !== slug) {
    throw new V1Error({
      status: 412,
      code: "precondition_failed",
      reason: "confirm_name",
      message: `Type the harness's name, ${slug}, to retire it.`,
      current: { name: slug },
    });
  }
  const nonce = ctx.body["nonce"];
  if (typeof nonce !== "string" || !spendNonce(nonce, entry.id, caller, ctx.deps.now())) {
    throw new V1Error({
      status: 412,
      code: "precondition_failed",
      reason: "nonce",
      message:
        "Ask for the plan again: retiring needs the nonce a dry run handed back, once, within ten minutes.",
    });
  }
  // Settle the harness's unfinished commands first, as the CLI's retire does, so the
  // retire's disable is the latest word on it. Before the daemon check, which then judges
  // the daemon as recovery leaves it. What recovery runs again runs as the actor who asked
  // for it, under Home's own read scope, never this caller's. A courtesy, never a gate.
  try {
    await withRequestAccess(systemAccess("command-recovery"), () =>
      ctx.deps.control.commands.recover({ harness: dir }),
    );
  } catch (err) {
    ctx.deps.onWarn(
      `hangar-server: retire's command recovery failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const stop = ctx.body["stop"] === true;
  const state = await ctx.deps.daemonState(entry);
  if (!stop && (state === "running" || state === "starting" || state === "draining")) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "daemon_live",
      message: "The daemon is running. Stop it first, or retire with stop: true.",
      current: { daemon: state },
    });
  }
  const submitted = await submitCommand<RetireAnswer>(ctx, {
    target: `home/harness/${entry.id}`,
    ledger: "workspace",
    onHarness: dir,
    effect: async (receipt) => {
      const steps = retireSteps({
        ...asked,
        receipt,
        stop,
        stopDaemon: () => ctx.deps.stopDaemon(entry),
        onWarn: ctx.deps.onWarn,
        ...(ctx.deps.github !== undefined
          ? { github: { secrets: ctx.deps.github.secrets, ports: ctx.deps.github.ports } }
          : {}),
        sessionRoot: containedSessionRoot(dir, readHarnessEnvFiles(dir).vars) ?? null,
        holder: { pid: process.pid },
      });
      const outcomes = [];
      for (const step of RETIRE_STEPS) {
        const outcome = await steps[step]();
        outcomes.push(outcome);
        if (!outcome.ok) break;
      }
      const ok = outcomes.length === RETIRE_STEPS.length && outcomes.every((o) => o.ok);
      const ran = outcomes.flatMap((o) => [
        { kind: o.step, status: o.ok ? "done" : "failed", note: o.detail },
        // What names another record is in this answer alone, a line each: the receipt counts it.
        ...(o.told ?? []).map((note) => ({ kind: "github-access", status: "skipped", note })),
      ]);
      const notRun = RETIRE_STEPS.slice(outcomes.length).map((kind) => ({
        kind,
        status: "skipped",
        note: "Not run: an earlier step failed.",
      }));
      const disabled = outcomes.some((o) => o.step === "stopAndDisable" && o.ok);
      return {
        settle: { state: ok ? "succeeded" : "failed", effects: [...steps.effects()] },
        value: ok
          ? { steps: [...ran, archiveNote] }
          : {
              steps: [...ran, ...notRun],
              remedy: disabled
                ? "The harness is not retired and stays disabled. Fix what failed and retire it again, or run `crewhaus daemon enable` to allow starts again."
                : "The harness is not retired. Fix what failed and retire it again.",
            },
      };
    },
  });
  const value = submitted.value;
  return {
    status: 200,
    body: {
      dryRun: false,
      steps: value?.steps ?? [],
      ...(value?.remedy !== undefined ? { remedy: value.remedy } : {}),
      receipt: submitted.receipt,
    },
    scrubDir: dir,
  };
};

export const CONTROL_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "controls.pause": operatorControl("controls.pause"),
  "controls.resume": operatorControl("controls.resume"),
  "controls.disable": operatorControl("controls.disable"),
  "controls.enable": operatorControl("controls.enable"),
  "controls.start": daemonControl(),
  "controls.stop": daemonControl(),
  "controls.restart": daemonControl(),
  "controls.drain": daemonControl(),
  "controls.wake": wake,
  "controls.retire": retire,
};
