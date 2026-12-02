/**
 * What a control record is as a stream event (#507, #513): one content-free envelope per
 * line, through the closed state tables control-service keeps (`MACHINE_STATE_EVENTS`,
 * `APPROVAL_LOG_EVENTS`). A line that maps to no event advances the cursor and sends
 * nothing.
 *
 * - An envelope names ids, a state and reason codes, never a row's free text, an argv or
 *   a log path. A trace kind, a failure class and a command kind are kept only when they
 *   are tokens (`EVENT_TOKEN_RE`); a trace line with no such kind sends nothing.
 * - Its sensitivity is control-contract's `sensitivityOf` (per type, and per trace kind
 *   for `run.trace`), raised by the run's own marks (`runSensitivityOf`).
 * - `at` is the line's own time and `ingestedAt` when the pump wrote it (else the line's
 *   own time, else now), each re-written as `toISOString()`: a value that is not a time
 *   is not one.
 *
 * The harness stream's sources are registered here as the core's `streamSources`: an
 * area that brings its own lines adds a source with its own mapping.
 */
import {
  type CursorSource,
  EVENT_TOKEN_RE,
  type EventEnvelope,
  type EventType,
  moreSensitive,
  runSensitivityOf,
  sensitivityOf,
} from "@crewhaus/control-contract";
import {
  type RecordSource,
  decisionsLedger,
  deploymentsLedger,
  runsLedger,
} from "@crewhaus/control-records";
import {
  APPROVAL_LOG_EVENTS,
  commandsLedgerOf,
  harnessApprovalsSource,
  stateEventOf,
} from "@crewhaus/control-service";

/** An envelope without its cursor: the stream gives each one its `id`. */
export type EnvelopeFields = Omit<EventEnvelope, "v" | "id">;

/** One source of a harness's stream: its records in a harness, and what a line is. */
export type StreamSourceDecl = {
  readonly name: CursorSource;
  source(harnessDir: string): RecordSource;
  /**
   * `harnessDir` is the folder the stream reads and `source` the records this source
   * opened there, for a source that judges a line by its neighbours.
   */
  eventOf(
    record: Readonly<Record<string, unknown>>,
    harness: string,
    harnessDir?: string,
    source?: RecordSource,
  ): EnvelopeFields | undefined;
};

/** The run states a run ends in. */
export const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set([
  "interrupted",
  "succeeded",
  "failed",
  "cancelled",
]);

/** A time, as `toISOString()` writes it; `undefined` for a value that is not a time. */
export function timeOf(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const when = new Date(value);
  const ms = when.getTime();
  if (Number.isNaN(ms)) return undefined;
  try {
    return when.toISOString();
  } catch {
    return undefined;
  }
}

/** The line's own time, from the field names the ledgers use. */
function lineTime(record: Readonly<Record<string, unknown>>): string | undefined {
  for (const key of ["at", "ts", "timestamp", "endedAt", "startedAt", "acceptedAt"]) {
    const value = record[key];
    // A bare number is no ledger's time: only a time string is read.
    const at = typeof value === "string" ? timeOf(value) : undefined;
    if (at !== undefined) return at;
  }
  return undefined;
}

/** A token an envelope may carry (a kind, a class), or `undefined`. */
export function tokenOf(value: unknown): string | undefined {
  return typeof value === "string" && EVENT_TOKEN_RE.test(value) ? value : undefined;
}

/** The envelope fields every event carries, from its line. */
function base(
  type: EventType,
  record: Readonly<Record<string, unknown>>,
  harness: string,
  traceKind?: string,
): EnvelopeFields {
  const at = lineTime(record) ?? new Date().toISOString();
  const ingested =
    typeof record["ingestedAt"] === "string" ? timeOf(record["ingestedAt"]) : undefined;
  return {
    type,
    at,
    ingestedAt: ingested ?? at,
    harness,
    sensitivity: moreSensitive(sensitivityOf(type, traceKind), runSensitivityOf([record])),
  };
}

const text = (value: unknown): value is string => typeof value === "string" && value !== "";

/** A run ledger row, as its state's event. `trace: false` says the run has no trace. */
export function runRowEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
  options: { readonly trace?: false } = {},
): EnvelopeFields | undefined {
  const id = record["id"];
  const state = record["state"];
  const type = stateEventOf("run", state);
  if (!text(id) || type === undefined) return undefined;
  const failureClass = tokenOf(record["failureClass"]);
  return {
    ...base(type, record, harness),
    run: id,
    payload: {
      state,
      ...(failureClass !== undefined ? { failureClass } : {}),
      ...(options.trace === false ? { trace: false } : {}),
    },
  };
}

/**
 * A supervisor's run ledger line for one execution: its opening line is `run.started`, a
 * line that ends it `run.succeeded` on exit 0 and `run.failed` otherwise (the ledger does
 * not say who stopped a run, so no cancel is guessed), and a patch that only names its
 * session is no event.
 */
export function executionLineEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
): EnvelopeFields | undefined {
  const runId = record["runId"];
  if (!text(runId)) return undefined;
  const ended = typeof record["endedAt"] === "string" ? timeOf(record["endedAt"]) : undefined;
  const started = typeof record["startedAt"] === "string" ? timeOf(record["startedAt"]) : undefined;
  let type: EventType;
  if (ended !== undefined) type = record["exitCode"] === 0 ? "run.succeeded" : "run.failed";
  else if (started !== undefined) type = "run.started";
  else return undefined;
  const payload: Record<string, unknown> = {};
  if (typeof record["exitCode"] === "number") payload["exitCode"] = record["exitCode"];
  const failureClass = tokenOf(record["failureClass"]);
  if (failureClass !== undefined) payload["failureClass"] = failureClass;
  if (record["forced"] === true) payload["forced"] = true;
  return { ...base(type, record, harness), run: runId, payload };
}

/** Whether a supervisor ledger line ends its execution. */
export function executionLineEnds(record: Readonly<Record<string, unknown>>): boolean {
  return typeof record["endedAt"] === "string" && timeOf(record["endedAt"]) !== undefined;
}

/** A trace line as `run.trace`, naming only its kind. */
export function traceLineEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
  run: string,
): EnvelopeFields | undefined {
  const kind = tokenOf(record["kind"]);
  if (kind === undefined) return undefined;
  return { ...base("run.trace", record, harness, kind), run, payload: { traceKind: kind } };
}

/** A receipt row as its state's event. */
export function commandRowEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
): EnvelopeFields | undefined {
  const id = record["id"];
  const type = stateEventOf("command", record["state"]);
  if (!text(id) || type === undefined) return undefined;
  return {
    ...base(type, record, harness),
    command: id,
    payload: {
      state: record["state"],
      ...(tokenOf(record["kind"]) !== undefined ? { kind: record["kind"] } : {}),
    },
  };
}

/** A deployment row as its state's event. */
export function deploymentRowEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
): EnvelopeFields | undefined {
  const id = record["id"];
  const type = stateEventOf("deployment", record["state"]);
  if (!text(id) || type === undefined) return undefined;
  return { ...base(type, record, harness), deployment: id, payload: { state: record["state"] } };
}

/** A `dec_` decision row as its state's event. */
export function decisionRowEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
): EnvelopeFields | undefined {
  const id = record["id"];
  const type = stateEventOf("decision", record["state"]);
  if (!text(id) || type === undefined) return undefined;
  return { ...base(type, record, harness), decision: id, payload: { state: record["state"] } };
}

/** A tool approval's decision-log line as its event, naming the `appr_` id only. */
export function approvalLineEvent(
  record: Readonly<Record<string, unknown>>,
  harness: string,
): EnvelopeFields | undefined {
  const id = record["decision"];
  const event = record["event"];
  if (!text(id) || !text(event) || !Object.hasOwn(APPROVAL_LOG_EVENTS, event)) return undefined;
  const type = APPROVAL_LOG_EVENTS[event as keyof typeof APPROVAL_LOG_EVENTS];
  if (type === null) return undefined;
  return { ...base(type, record, harness), decision: id };
}

/** The core's five sources of a harness's stream, each contained in the harness. */
export const CORE_STREAM_SOURCES: readonly StreamSourceDecl[] = [
  { name: "runs", source: runsLedger, eventOf: (record, h) => runRowEvent(record, h) },
  { name: "commands", source: commandsLedgerOf, eventOf: commandRowEvent },
  { name: "deployments", source: deploymentsLedger, eventOf: deploymentRowEvent },
  { name: "decisions", source: decisionsLedger, eventOf: decisionRowEvent },
  { name: "approvals", source: harnessApprovalsSource, eventOf: approvalLineEvent },
];
