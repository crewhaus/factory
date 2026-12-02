/**
 * The runtime area's recovery half (#516, #514, #513): interrupted and missed work, and
 * where a harness runs. Static data, like every area module: `runs.retry` (one re-run
 * primitive with `runs.create`'s `from`), the two reads of where a harness runs
 * (`harnesses.availability`, `host.get`), the reasons a queued run or a retry gives, the
 * capability keys a client asks before it sends `onInterrupt`, `queueFor` or a retry, and
 * the `host` event family (`host.resumed`: the computer woke after a gap).
 */
import type { RunState } from "../machines.js";
import { HARNESS_COMMAND, READ, TWINS } from "../operations/shared.js";
import type { AreaModule } from "./types.js";

/** `runs.retry`'s request: optionally the state the caller saw the run in. */
export type RunRetryRequest = {
  /** The run's newest state as the caller saw it: another state answers 412. */
  readonly expect?: RunState;
};

/** One sentence about where a harness runs: its id, its words and the verb that changes it. */
export type AvailabilityStatement = {
  readonly id: string;
  readonly text: string;
  /** A real CLI command that does what it suggests, shown and never run; or `null`. */
  readonly verb: string | null;
  readonly tone: "ok" | "warn" | "unsupported";
};

/** What Home last learned about this computer: platform facts only, never its name. */
export type HostFactsView = {
  readonly platform: string;
  /** Whether the computer may sleep on its own; absent when it could not be told. */
  readonly sleeps?: boolean;
  /** Linux: whether `systemd` may suspend it; absent when it could not be told. */
  readonly suspendEnabled?: boolean;
  /** Linux: whether the user's services keep running after they sign out. */
  readonly lingering?: boolean;
  /** Times this week Home's tick ran late enough to mean the computer slept. */
  readonly resumeGaps: number;
  readonly checkedAt: string;
};

/** `harnesses.availability`: the statements, or why there are none. */
export type HarnessAvailability = {
  readonly present: boolean;
  readonly note: string;
  readonly verb: string;
  readonly statements: readonly AvailabilityStatement[];
  readonly host?: HostFactsView;
};

/** `host.get`: what Home last learned about this computer, or why it has nothing. */
export type HostRead = {
  readonly present: boolean;
  readonly note: string;
  readonly verb: string;
  readonly host?: HostFactsView;
};

const RETRY_TWIN = TWINS.runsRetry;

export const RECOVERY_OPERATIONS = [
  {
    ...HARNESS_COMMAND,
    id: "runs.retry",
    method: "POST",
    path: "/api/v1/runs/{run}/retry",
    permission: "h.run.submit",
    idempotency: "required-for-services",
    request: "runRetryRequest",
    response: "runCreated",
    cliTwin: RETRY_TWIN,
    qualifiers: ["creating-service"],
  },
  {
    ...READ,
    id: "harnesses.availability",
    method: "GET",
    path: "/api/v1/harnesses/{h}/availability",
    permission: "h.read",
    request: "noBody",
    response: "harnessAvailability",
    cliTwin: { argv: ["daemon", "status", "{hrn}"] },
    qualifiers: [],
  },
  {
    ...READ,
    id: "host.get",
    method: "GET",
    path: "/api/v1/host",
    permission: "home.read",
    request: "noBody",
    response: "hostRead",
    cliTwin: { argv: ["hangar", "status"] },
    qualifiers: [],
  },
] as const satisfies AreaModule["operations"];

export const RECOVERY_COMMAND_KINDS = [
  {
    id: "runs.retry",
    permission: "h.run.submit",
    // The claim on `retry/<run>` decides; a second retry starts nothing.
    idempotent: false,
    effect: "local",
    cliTwin: RETRY_TWIN,
  },
] as const satisfies AreaModule["commandKinds"];

export const RECOVERY_EVENT_FAMILIES = [
  { family: "host", types: [{ type: "host.resumed", sensitivity: "internal" }] },
] as const satisfies AreaModule["eventFamilies"];

/** Why a queued run was cancelled, or a retry refused. */
export const RECOVERY_REASON_CODES = { recovery: ["queue_expired", "retry_claimed"] } as const;

/** What a client asks before it sends a retry, `onInterrupt`, `queueFor` or `catch_up`. */
export const RECOVERY_CAPABILITY_KEYS = [
  "runs.retry",
  "runs.onInterrupt",
  "runs.queueFor",
  "schedule.catchUp",
  "runs.dedupeAcrossRestart",
] as const;
