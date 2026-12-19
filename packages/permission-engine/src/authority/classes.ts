/**
 * Every tool's action class, and the agreement's decision policy as a compiled bundle and
 * `crewhaus run` carry it (#514, #517). Small and data-free, so the runtime reads it in
 * every bundle: the tables that turn an agreement into rules are in `./index.ts`.
 */
import { ACTION_CLASSES, type ActionClass, BUILTIN_TOOLS } from "@crewhaus/tool-categories";

export { ACTION_CLASSES, type ActionClass };

/** What decides a tool's class when nothing names it: the flags every tool declares. */
export type ClassFlags = {
  readonly readOnly: boolean;
  readonly scope?: string;
  /** A class the tool's builtin row declares, which wins. */
  readonly actionClass?: ActionClass;
};

/**
 * A tool's class from its flags: an explicit class wins; else a read-only tool researches,
 * a tool that changes something inside the run drafts, and one that changes something
 * outside it publishes. `ship` and `govern` are never derived: a tool is in them only
 * when its row or the agreement says so.
 */
export function actionClassOf(flags: ClassFlags): ActionClass {
  if (flags.actionClass !== undefined) return flags.actionClass;
  if (flags.readOnly) return "research";
  return flags.scope === "external" ? "publish" : "draft";
}

/** The class a builtin's row declares, found by the tool's registered name. */
export function builtinClassOf(name: string): ActionClass | undefined {
  for (const row of Object.values(BUILTIN_TOOLS)) {
    if (row.name === name) return row.actionClass;
  }
  return undefined;
}

/** Who decides a class's asks at least, when nothing raises it further. */
export const CLASS_DEFAULT_DECIDER: Readonly<Partial<Record<ActionClass, "maintainer" | "owner">>> =
  Object.freeze({ ship: "maintainer", govern: "owner" });

/** What a decision nobody answered in time becomes. */
export type DecisionFallback = "continue-independent" | "defer" | "pause-lane" | "deny";

/** A deadline, its fallback and its escalation, at one level. */
export type DecisionLevel = {
  readonly deadlineMs?: number;
  readonly ifUnanswered?: DecisionFallback;
  readonly escalate?: { readonly afterMs: number; readonly toClass: "maintainer" | "owner" };
};

/**
 * The agreement's decision policy as the runtime receives it: from the compiled bundle's
 * `approvals.policy` literal, and from `crewhaus run`, built the same way from one spec.
 * `revision` is the build's policy revision, as the deployment record holds it.
 */
export type DecisionPolicyLiteral = DecisionLevel & {
  readonly revision: string;
  /** A tool's class by name, or by an MCP server's pattern (`mcp__<server>__*`). */
  readonly classOf: Readonly<Record<string, ActionClass>>;
  readonly raises: Readonly<Partial<Record<ActionClass, "maintainer" | "owner">>>;
  /** The `alwaysAllow` patterns the agreement's classes generated. */
  readonly allow: readonly string[];
  readonly perClass?: Readonly<Partial<Record<ActionClass, DecisionLevel>>>;
  /**
   * The files the spec names for itself that are the owner's to change (the IR's
   * `decisionPolicy.setupFiles`): a park of a call that writes one is the owner's.
   */
  readonly setupFiles?: readonly string[];
};

/**
 * The class the agreement gives tool `name`: a builtin row's `ship` or `govern` first, which
 * no placement moves; else placed by name, else by its MCP server's pattern, else the
 * builtin row's, else from its flags.
 */
export function resolveActionClass(
  name: string,
  flags: Omit<ClassFlags, "actionClass">,
  policy?: Pick<DecisionPolicyLiteral, "classOf">,
): ActionClass {
  const own = builtinClassOf(name);
  if (own === "ship" || own === "govern") return own;
  const placed = policy?.classOf[name];
  if (placed !== undefined) return placed;
  for (const [pattern, cls] of Object.entries(policy?.classOf ?? {})) {
    if (pattern.endsWith("*") && name.startsWith(pattern.slice(0, -1))) return cls;
  }
  if (own !== undefined) return own;
  // An MCP tool publishes unless the agreement places it.
  if (name.startsWith("mcp__")) return "publish";
  return actionClassOf(flags);
}

/** The deadline level that applies to `cls`: its own, over the agreement's, field by field. */
export function levelFor(
  policy: Pick<DecisionPolicyLiteral, "deadlineMs" | "ifUnanswered" | "escalate" | "perClass">,
  cls: ActionClass,
): DecisionLevel {
  const own = policy.perClass?.[cls] ?? {};
  const deadlineMs = own.deadlineMs ?? policy.deadlineMs;
  const ifUnanswered = own.ifUnanswered ?? policy.ifUnanswered;
  const escalate = own.escalate ?? policy.escalate;
  return {
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    ...(ifUnanswered !== undefined ? { ifUnanswered } : {}),
    ...(escalate !== undefined ? { escalate } : {}),
  };
}
