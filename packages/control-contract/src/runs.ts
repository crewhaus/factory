/**
 * A run's state as readers see it. Pure: a read only computes what a writer will
 * record later, and bad input answers `failed`, never a throw.
 */
import { type DecisionRecordView, effectiveDecisionState } from "./decisions.js";
import { MACHINES, type RunState } from "./machines.js";
import { deepFreeze } from "./util.js";

export type EffectiveRunState = {
  readonly state: RunState;
  readonly failureClass?: string;
  readonly continuedIn?: string;
  /** `true` when this is computed, not what the run's rows say. */
  readonly computed: boolean;
};

export type EffectiveRunInput = {
  /** The decision a parked run waits on. */
  readonly decision?: DecisionRecordView;
  /** The run that `continues` this one, when one does. */
  readonly continuation?: {
    readonly id: string;
    readonly state: string;
    readonly failureClass?: string;
  };
  readonly now: number;
};

export type RunStateRecord = {
  readonly state: string;
  readonly failureClass?: string;
  readonly continuedIn?: string;
};

function isTerminal(state: string): boolean {
  return (MACHINES.run.terminal as readonly string[]).includes(state);
}

/**
 * - A terminal row stands.
 * - When run B continues parked run A, A takes B's terminal state with
 *   `continuedIn: B`; while B is still going, A reads as it is and names B.
 * - A waiting run whose decision has effectively expired reads
 *   `failed`/`approval_expired`.
 */
export function effectiveRunState(
  run: RunStateRecord,
  input: EffectiveRunInput,
): EffectiveRunState {
  const state = run?.state;
  if (!(MACHINES.run.states as readonly string[]).includes(state)) {
    return { state: "failed", failureClass: "unreadable_run_record", computed: true };
  }
  const stored: EffectiveRunState = {
    state: state as RunState,
    ...(run.failureClass === undefined ? {} : { failureClass: run.failureClass }),
    ...(run.continuedIn === undefined ? {} : { continuedIn: run.continuedIn }),
    computed: false,
  };
  if (state !== "waiting-for-approval") return stored;

  const continuation = input?.continuation;
  if (continuation !== undefined) {
    if (isTerminal(continuation.state)) {
      return {
        state: continuation.state as RunState,
        ...(continuation.failureClass === undefined
          ? {}
          : { failureClass: continuation.failureClass }),
        continuedIn: continuation.id,
        computed: true,
      };
    }
    return { ...stored, continuedIn: continuation.id };
  }

  const decision = input?.decision;
  if (decision !== undefined) {
    const effective = effectiveDecisionState(decision, undefined, input.now);
    if (effective.state === "expired") {
      return { state: "failed", failureClass: "approval_expired", computed: true };
    }
  }
  return stored;
}

// ---------------------------------------------------------------------------
// What a run's rows are served as, and how sensitive they say the run is
// ---------------------------------------------------------------------------

/**
 * The marks a run's rows carry about what the run read, each with the sensitivity it
 * gives the run: `peopleProjection` (person refs whose records the run was given) and
 * `restrictedEvidence` (refs of restricted evidence). A mark is never served: a reader
 * learns only the class, through {@link runSensitivityOf}.
 */
export const RUN_SENSITIVITY_FIELDS = deepFreeze({
  peopleProjection: "people",
  restrictedEvidence: "restricted",
} as const);

export type RunSensitivityField = keyof typeof RUN_SENSITIVITY_FIELDS;

const RUN_SENSITIVITY_RANK = { internal: 0, restricted: 1, people: 2 } as const;

/**
 * The most sensitive class any of a run's rows marks it with, `internal` when none does.
 * It reads a row only through {@link RUN_SENSITIVITY_FIELDS}. Pure.
 */
export function runSensitivityOf(
  rows: readonly Readonly<Record<string, unknown>>[],
): "internal" | "restricted" | "people" {
  let out: "internal" | "restricted" | "people" = "internal";
  for (const row of rows) {
    for (const field of Object.keys(RUN_SENSITIVITY_FIELDS) as RunSensitivityField[]) {
      if (row[field] === undefined) continue;
      const mark = RUN_SENSITIVITY_FIELDS[field];
      if (RUN_SENSITIVITY_RANK[mark] > RUN_SENSITIVITY_RANK[out]) out = mark;
    }
  }
  return out;
}

/**
 * The fields of the `run` schema a run is served with: every declared field but the
 * sensitivity marks. A ledger's own bookkeeping (`claim`, `gen`, `repaired`,
 * `byCredential`, `bySession`) and any field the schema does not declare are never among them.
 */
export const RUN_SERVED_FIELDS: readonly string[] = deepFreeze([
  "id",
  "harness",
  "state",
  "trigger",
  "at",
  "execution",
  "deployment",
  "session",
  "parent",
  "continues",
  "continuedIn",
  "attemptOf",
  "onInterrupt",
  "queuedUntil",
  "resumeScope",
  "mode",
  "subjectRef",
  "decision",
  "failureClass",
  "cost",
  "workItem",
  "sessionAt",
  "cause",
  "by",
  "tenant",
]);

/** The declared fields of the run's open objects, each served with only these. */
export const RUN_SERVED_SUBFIELDS = deepFreeze({
  trigger: ["kind", "lane", "via", "workItem", "synthetic", "source", "catchUp"],
  "trigger.source": ["platform", "conversationRef", "messageRef", "senderRef"],
  "trigger.catchUp": ["missed"],
  cost: ["usdMicros", "unpriced"],
  cause: ["kind", "ref"],
} as const);

/**
 * The fields a run's `running` row sets that its later rows leave out: a run is served
 * with the newest stateful row's value of each, else the newest earlier row's that has one.
 */
export const RUN_START_FIELDS: readonly string[] = deepFreeze([
  "parent",
  "continues",
  "workItem",
  "resumeScope",
  "session",
  "sessionAt",
  "subjectRef",
]);
