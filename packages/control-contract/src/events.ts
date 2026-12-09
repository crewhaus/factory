/** The control-plane event envelope and its versioned taxonomy, closed per build. */
import { MODULES, type ModuleField } from "./areas/index.js";
import type { EventFamilyDecl, EventSensitivity, RunStreamViewDecl } from "./areas/types.js";
import { deepFreeze } from "./util.js";

export type { EventSensitivity, RunStreamViewDecl } from "./areas/types.js";

export const EVENT_TAXONOMY_VERSION = 1;

type EventFamilyRow = ModuleField<"eventFamilies"> extends readonly (infer Row)[] ? Row : never;

export type EventType = EventFamilyRow extends { readonly types: readonly (infer Row)[] }
  ? Row extends { readonly type: infer T }
    ? T
    : never
  : never;

const FAMILIES: readonly EventFamilyDecl[] = MODULES.flatMap((module) => module.eventFamilies);

/** Every event type, with its family and its sensitivity. */
export const EVENT_TAXONOMY: Readonly<
  Record<EventType, { readonly family: string; readonly sensitivity: EventSensitivity }>
> = deepFreeze(
  Object.fromEntries(
    FAMILIES.flatMap((family) =>
      family.types.map((row) => [
        row.type,
        { family: family.family, sensitivity: row.sensitivity },
      ]),
    ),
  ) as Record<EventType, { family: string; sensitivity: EventSensitivity }>,
);

export const EVENT_TYPES: readonly EventType[] = deepFreeze(
  Object.keys(EVENT_TAXONOMY) as EventType[],
);

export function isEventType(value: unknown): value is EventType {
  return typeof value === "string" && Object.hasOwn(EVENT_TAXONOMY, value);
}

export type EventEnvelope = {
  readonly v: 1;
  /** The cursor this event can be resumed after. */
  readonly id: string;
  /**
   * The event's own id (`evt_…`), the same in every stream that sends it and after the read
   * models are rebuilt. A frame a stream makes about itself carries none.
   */
  readonly eid?: string;
  readonly type: EventType;
  readonly at: string;
  readonly ingestedAt: string;
  readonly harness?: string;
  readonly run?: string;
  readonly work?: string;
  /** An attention item's ref, `home/attention/att_…`. */
  readonly attention?: string;
  readonly decision?: string;
  readonly command?: string;
  readonly deployment?: string;
  readonly parent?: string;
  readonly actor?: string;
  readonly revision?: {
    readonly object: string;
    readonly rev: number;
  };
  readonly sensitivity: EventSensitivity;
  /** Small and already masked. */
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly payloadRef?: {
    readonly href: string;
    readonly bytes: number;
    readonly truncated: boolean;
  };
};

/** One SSE frame: `id:`, `event:`, `data:`. */
export type EventFrame = {
  readonly id: string;
  readonly event: EventType;
  readonly data: EventEnvelope;
};

/**
 * Why a stream says something about itself, by its frame, closed. Each is the `reason` of
 * that frame's payload:
 *
 * - `stream.gap`: lines were `evicted` (retention dropped them), a line or a file was
 *   `unreadable` (reported and read past), or frames were `withheld`. A withheld frame is
 *   about people and the caller may not see it: it is replaced by the gap, whose payload
 *   adds `hidden: ["people"]`. A run stream opened with a view that reads a class past
 *   says so once, as its first frame: `hidden` names the classes (`["restricted"]` for
 *   the `lifecycle` view), with no count, the stream's start cursor as its `id`, and no
 *   `eid`; a client that knows only the gap marker reads it as frames it was not sent. A
 *   gap's `id` is a cursor past what it stands for.
 * - `stream.reset`: the cursor no longer fits its records (`diverged`: a replaced or
 *   compacted file, a restored copy; the payload names `earliest` when there is one), or
 *   the fleet's change log was started again (`epoch`). The stream goes on from the start
 *   of what is retained.
 * - `stream.pause`: the stream ends at a cap of frames (`frame-cap`) or of time
 *   (`time-cap`), or because the run it follows moved to another execution
 *   (`execution`). It is never a terminal event: its payload's `resumeFrom` is the cursor
 *   to reconnect with, and the next frame after it is the one not yet sent.
 */
export const STREAM_REASONS = deepFreeze({
  "stream.gap": ["evicted", "unreadable", "withheld"],
  "stream.reset": ["diverged", "epoch"],
  "stream.pause": ["frame-cap", "time-cap", "execution"],
} as const);

export type StreamFrameType = keyof typeof STREAM_REASONS;

export type StreamReason<T extends StreamFrameType = StreamFrameType> =
  (typeof STREAM_REASONS)[T][number];

/** Whether `reason` is one a frame of this type gives. */
export function isStreamReason(type: string, reason: unknown): boolean {
  if (!Object.hasOwn(STREAM_REASONS, type)) return false;
  return (STREAM_REASONS[type as StreamFrameType] as readonly unknown[]).includes(reason);
}

// ---------------------------------------------------------------------------
// Sensitivity per event type, and per trace kind
// ---------------------------------------------------------------------------

/**
 * Every trace event kind, by its sensitivity on a `run.trace` frame. `restricted`: a kind
 * with any free-text field (a message, a reason, a rationale, a detail, a comment, a
 * summary, a path); `internal`: a kind whose fields are ids, names, counts, sizes,
 * durations, usage and codes. A `run.trace` frame names only its kind either way; the
 * class decides which readers are sent it at all.
 */
export const TRACE_KIND_SENSITIVITY: Readonly<Record<string, "internal" | "restricted">> =
  deepFreeze({
    turn_start: "internal",
    turn_end: "internal",
    model_request: "internal",
    model_response: "internal",
    model_stream_token: "internal",
    tool_call_start: "internal",
    tool_call_end: "internal",
    tool_stream_chunk: "internal",
    mcp_call_start: "internal",
    mcp_call_end: "internal",
    hook_fired: "restricted",
    compaction_fired: "internal",
    curate: "internal",
    // Ids and counts only, but the grant id ties a person to the run: kept from the
    // readers of internal kinds.
    people_context: "restricted",
    cache_rotation: "internal",
    permission_decision: "restricted",
    error_recovered: "internal",
    run_failed: "restricted",
    sub_agent_start: "internal",
    sub_agent_end: "internal",
    role_start: "internal",
    role_end: "internal",
    handoff: "restricted",
    a2a_message: "internal",
    crew_done: "internal",
    cost_accrual: "internal",
    circuit_state_changed: "restricted",
    model_failover: "internal",
    model_tier_route: "restricted",
    model_route: "restricted",
    model_stage: "restricted",
    model_directive: "restricted",
    janitor_action: "restricted",
    response_rated: "restricted",
    approval_requested: "internal",
    approval_resolved: "restricted",
    test_verdict: "restricted",
    program_output: "internal",
    coverage_report: "internal",
    sanitizer_report: "restricted",
    alert_raised: "restricted",
    eval_graded: "internal",
    eval_unmeasured: "internal",
    judge_verdict: "restricted",
    provability_graded: "restricted",
    proof_checked: "restricted",
    context_assembled: "internal",
    budget_unpriced: "internal",
  });

/** The closed grammar of a token an envelope carries (a trace kind, a failure class, a kind). */
export const EVENT_TOKEN_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

/**
 * An event's sensitivity: its type's, and for `run.trace` its trace kind's row, so a kind
 * not listed, or one that is not a token, is `restricted`. Pure.
 */
export function sensitivityOf(type: EventType, traceKind?: unknown): EventSensitivity {
  if (type === "run.trace") {
    if (typeof traceKind !== "string" || !EVENT_TOKEN_RE.test(traceKind)) return "restricted";
    return Object.hasOwn(TRACE_KIND_SENSITIVITY, traceKind)
      ? (TRACE_KIND_SENSITIVITY[traceKind] as "internal" | "restricted")
      : "restricted";
  }
  return EVENT_TAXONOMY[type].sensitivity;
}

const RANK: Readonly<Record<EventSensitivity, number>> = { internal: 0, restricted: 1, people: 2 };

/** The more sensitive of two classes. Pure. */
export function moreSensitive(a: EventSensitivity, b: EventSensitivity): EventSensitivity {
  return RANK[b] > RANK[a] ? b : a;
}

/**
 * The home permission a subscriber of Home's stream holds to be sent an event type's
 * frames, from its family's `audience`; `undefined` when the stream's own is enough.
 */
export function audienceOf(type: EventType): string | undefined {
  const family = EVENT_TAXONOMY[type].family;
  return FAMILIES.find((row) => row.family === family)?.audience;
}

/** The views a run's stream can be opened with, from every area. */
export const RUN_STREAM_VIEWS: readonly RunStreamViewDecl[] = deepFreeze(
  MODULES.flatMap((module) => module.runStreamViews ?? []),
);
