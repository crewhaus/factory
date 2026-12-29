/**
 * What the agreement stamps on a parked call (#517), and its fallback when nobody decided
 * the call in time.
 *
 * A fresh park records the call's class of action, the lowest class of person who may
 * decide it (the highest of what the tool's flags ask, what its class asks, and what the
 * agreement raises its class to), and, from the compiled decision policy, its deadline and
 * fallback, its escalation, the agreement's policy revision and whether the agreement's
 * own allows cover the call. A deadline is stamped only with a fallback that applies at
 * that class's level or above: a deadline with no fallback means it waits. With no policy
 * the park records only the class and the class's default decider: a `ship` tool parks at
 * a maintainer, a `govern` tool at the owner. Every field is optional, so a 0.8.x reader
 * reads the record as before.
 *
 * At the deadline, the first head to touch its own parked call applies the fallback through
 * the store's `applyFallback` as `sys:runtime`: `deny` and `continue-independent` settle it
 * as a deny the agreement made, `defer` puts it off once, and past the moved deadline it
 * ends as expired and the call is asked afresh. A due `pause-lane` stays parked:
 * pausing the harness is an operator act that Home's fallback sweep carries out, and it
 * records the fallback only once the harness is paused.
 */
import { type DecisionClass, classAllows as holds } from "@crewhaus/control-contract";
import {
  type ActionClass,
  CLASS_DEFAULT_DECIDER,
  type DecisionPolicyLiteral,
  type ToolCallContext,
  allowedByRules,
  asksForItsText,
  levelFor,
  resolveActionClass,
  runsCommand,
  shipsByCommand,
  touchesHarnessSetup,
} from "@crewhaus/permission-engine";
import type { FallbackAnswer, PendingApproval } from "@crewhaus/session-store";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { requiredClassFor } from "./decision-binding";

/** The stamps a fresh park records. */
export type ParkStamps = {
  readonly actionClass: ActionClass;
  readonly requiredClass: DecisionClass;
  readonly expiresAt?: string;
  readonly ifUnanswered?: NonNullable<DecisionPolicyLiteral["ifUnanswered"]>;
  readonly escalation?: { readonly at: string; readonly toClass: DecisionClass };
  readonly agreementRevision?: string;
  readonly classAllows?: true;
};

/** The higher of two classes. */
function higher(a: DecisionClass, b: DecisionClass | undefined): DecisionClass {
  if (b === undefined) return a;
  return holds(a, b) ? a : b;
}

/** The class of a call of `tool`, as the agreement places it. */
export function classOfTool(
  tool: Pick<RegisteredTool, "name" | "readOnly" | "scope">,
  policy: DecisionPolicyLiteral | undefined,
): ActionClass {
  return resolveActionClass(
    tool.name,
    {
      readOnly: tool.readOnly === true,
      ...(tool.scope !== undefined ? { scope: tool.scope } : {}),
    },
    policy,
  );
}

/**
 * The lowest class that may decide a call of `tool`: the highest of what its flags ask
 * (`requiredClassFor`), what its class asks (`ship` a maintainer, `govern` the owner) and
 * what the agreement raises its class to.
 */
export function requiredClassOf(
  tool: Pick<
    RegisteredTool,
    "name" | "readOnly" | "scope" | "destructive" | "requireJustification"
  >,
  policy: DecisionPolicyLiteral | undefined,
): DecisionClass {
  const cls = classOfTool(tool, policy);
  return higher(higher(requiredClassFor(tool), CLASS_DEFAULT_DECIDER[cls]), policy?.raises[cls]);
}

/** Whether a tool runs a command line on this computer, by the fields it declares. */
const takesCommand = (tool: Pick<RegisteredTool, "requiresSandbox" | "operativeArgs">): boolean =>
  tool.requiresSandbox !== true && (tool.operativeArgs ?? []).some((arg) => arg.kind === "command");

/**
 * The stamps for a fresh park of `call` on `tool`, made at `createdAt`. Under an
 * agreement, a call that changes the harness's own setup (its spec, `.crewhaus/`, skills,
 * memory files or eval inputs, a file the policy's `setupFiles` carries, or a path outside
 * the workspace, which may be any of them), and a command line that names that setup or
 * may name it, is `govern`, and the owner decides it. Any other command line that names one
 * of the ship commands (`git push`, `gh pr merge`, `npm publish` and the rest of
 * `SHIP_COMMAND_GLOBS` in `@crewhaus/tool-categories`) is `ship`, whichever tool runs it on
 * this computer: the person the agreement names for shipping decides it, under that class's
 * deadline and escalation. A tool whose own class is `govern` keeps it.
 */
export function parkStamps(
  tool: Pick<
    RegisteredTool,
    | "name"
    | "readOnly"
    | "scope"
    | "destructive"
    | "requireJustification"
    | "requiresSandbox"
    | "operativeArgs"
  >,
  call: ToolCallContext & { readonly writtenValues?: ToolCallContext["operativeValues"] },
  policy: DecisionPolicyLiteral | undefined,
  createdAt: string,
): ParkStamps {
  if (policy === undefined) {
    return { actionClass: classOfTool(tool, policy), requiredClass: requiredClassOf(tool, policy) };
  }
  const read = { ...call, ...(tool.requiresSandbox === true ? { requiresSandbox: true } : {}) };
  const own = classOfTool(tool, policy);
  const setup = tool.readOnly !== true && touchesHarnessSetup(read, policy.setupFiles);
  const ships = !setup && tool.readOnly !== true && own !== "govern" && shipsByCommand(read);
  const actionClass: ActionClass = setup ? "govern" : ships ? "ship" : own;
  const least = requiredClassOf(tool, policy);
  const requiredClass: DecisionClass = setup
    ? higher("owner", least)
    : ships
      ? higher(higher(least, CLASS_DEFAULT_DECIDER.ship), policy.raises.ship)
      : least;
  const level = levelFor(policy, actionClass);
  const at = Date.parse(createdAt);
  const iso = (ms: number): string => new Date(at + ms).toISOString();
  const timed = Number.isFinite(at);
  return {
    actionClass,
    requiredClass,
    ...(timed && level.deadlineMs !== undefined && level.ifUnanswered !== undefined
      ? { expiresAt: iso(level.deadlineMs), ifUnanswered: level.ifUnanswered }
      : {}),
    ...(timed && level.escalate !== undefined
      ? { escalation: { at: iso(level.escalate.afterMs), toClass: level.escalate.toClass } }
      : {}),
    agreementRevision: policy.revision,
    // Not the class's to allow: a change to the harness's own setup, which is the owner's, a
    // ship command, a line whose own text made it ask, and a call of a tool that runs a
    // command line which gives none (a directory can have a listed command's name).
    ...(!setup &&
    !ships &&
    !asksForItsText(read) &&
    (runsCommand(read) || !takesCommand(tool)) &&
    allowedByRules(call, policy.allow)
      ? { classAllows: true as const }
      : {}),
  };
}

/**
 * The operative fields a call writes, for a park's reading of whether it changes the
 * harness's own setup: every field but a store the tool keeps through its own layout
 * (`relocates`) and one it only reads from (`source`, `reads`, `readsWhen` when the call
 * names that field). `undefined` when every field counts (none is left out, or the tool
 * declares none); `[]` when the call writes through none.
 */
export function writtenArgsOf<
  A extends {
    readonly relocates?: boolean;
    readonly source?: boolean;
    readonly reads?: boolean;
    readonly readsWhen?: string;
  },
>(args: ReadonlyArray<A> | undefined, input: unknown): ReadonlyArray<A> | undefined {
  if (args === undefined) return undefined;
  const named = (name: string): boolean => {
    if (typeof input !== "object" || input === null) return false;
    const value = (input as Record<string, unknown>)[name];
    return value !== undefined && value !== null && value !== "";
  };
  const written = args.filter(
    (arg) =>
      arg.relocates !== true &&
      arg.source !== true &&
      arg.reads !== true &&
      !(arg.readsWhen !== undefined && named(arg.readsWhen)),
  );
  return written.length === args.length ? undefined : written;
}

/** The stamps for a fresh park, from the call as the gate read it. */
export function stampsAtPark(
  tool: Pick<
    RegisteredTool,
    | "name"
    | "readOnly"
    | "scope"
    | "destructive"
    | "requireJustification"
    | "requiresSandbox"
    | "operativeArgs"
  >,
  subject: {
    readonly input: unknown;
    readonly operativeValues?: ToolCallContext["operativeValues"];
    /** The values of the fields the call writes, when the runtime read them apart. */
    readonly writtenValues?: ToolCallContext["operativeValues"];
  },
  policy: DecisionPolicyLiteral | undefined,
  createdAt: string,
): ParkStamps {
  const call = {
    toolName: tool.name,
    input: subject.input,
    ...(subject.operativeValues !== undefined ? { operativeValues: subject.operativeValues } : {}),
    ...(subject.writtenValues !== undefined ? { writtenValues: subject.writtenValues } : {}),
    readOnly: tool.readOnly === true,
    destructive: tool.destructive === true,
  };
  return parkStamps(tool, call, policy, createdAt);
}

/** What the parked run is told when the agreement's fallback settled its request. */
export function fallbackDenial(record: PendingApproval, toolName: string): string | undefined {
  if (record.decision !== "deny" || record.resolvedBy !== "policy") return undefined;
  return record.ifUnanswered === "continue-independent"
    ? `tool denied: \`${toolName}\` approval ${record.id} was not decided in time; carry on with work that does not need it.`
    : `tool denied: \`${toolName}\` approval ${record.id} was not decided in time, and the agreement refuses it.`;
}

/** The fallbacks the runtime applies itself; `pause-lane` waits for Home's sweep. */
const RUNTIME_FALLBACKS: ReadonlySet<string> = new Set(["deny", "continue-independent", "defer"]);

/**
 * `existing` after its due fallback: a pending request past its deadline with a fallback
 * the runtime applies is settled (or put off) through the store as `sys:runtime`, and the
 * record as it then stands is returned. Anything else, and a store without
 * `applyFallback`, is returned as it is.
 */
export async function dueFallbackApplied(
  existing: PendingApproval | null,
  store: {
    readonly applyFallback?: (
      id: string,
      request: { readonly appliedBy: string },
    ) => Promise<FallbackAnswer>;
  },
  now: number = Date.now(),
): Promise<PendingApproval | null> {
  if (existing === null || existing.decision !== undefined || store.applyFallback === undefined) {
    return existing;
  }
  if (!RUNTIME_FALLBACKS.has(String(existing.ifUnanswered))) return existing;
  const due = Date.parse(existing.expiresAt ?? "");
  const moved = Date.parse(existing.deferredUntil ?? "");
  if (!Number.isFinite(due) || now <= Math.max(due, Number.isFinite(moved) ? moved : due)) {
    return existing;
  }
  const answer = await store.applyFallback(existing.id, { appliedBy: "sys:runtime" });
  // Its one policy deferral ran out: it ended, and the call is asked afresh.
  if (answer.outcome === "expired") return null;
  return answer.record ?? existing;
}
