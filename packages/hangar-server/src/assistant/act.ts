/**
 * What the assistant may propose to carry out, and the plan Home makes of it (#523). Under an
 * owner's rule for this harness the model is offered one more tool, `act`. It runs nothing:
 * Home checks each operation, words it, and keeps the plan with the conversation; the member
 * confirms exactly that plan, or nothing happens (`../v1/assistant-act.ts`).
 *
 * The tool is there only while all of these hold, asked before every model call and again
 * when it is used:
 *
 * 1. this release lets the assistant act, and a rule for this harness stands;
 * 2. the member has uses left today;
 * 3. no plan waits from this turn, and this is not the conversation's last turn;
 * 4. nothing in the conversation read as instructions.
 *
 * An operation is in a plan only when the rule names it and it is one a rule may name, when
 * it passes the checks every suggestion does (`./suggest.ts`: the conversation's own object
 * or harness, only the fields Home has words for), and when the member may do it now. What
 * the member may not do is said beside the plan; anything else is dropped. No word of the
 * model's is in a plan.
 */
import { createHash } from "node:crypto";
import {
  type AssistantPlan,
  PERMISSION_DECLS,
  type Permission,
  canonicalJson,
} from "@crewhaus/control-contract";
import {
  ASSISTANT_PLAN_OPERATIONS_MAX,
  assistantEligible,
} from "@crewhaus/control-contract/delegation";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import type { ActiveAssistantRule } from "@crewhaus/control-service";
import type { V1Context } from "../v1/context";
import { OPERATION_BY_ID } from "../v1/match";
import { entryOf } from "../v1/resolve";
import { twinVerb } from "../v1/twin-verb";
import {
  type Conversation,
  type HeldPlan,
  type PlannedOperation,
  TURNS_MAX,
} from "./conversations";
import type { AssistantToolSpec } from "./port";
import { type AskScope, freshAccess } from "./scope";
import type { Assistant } from "./service";
import { type SuggestDeps, filterSuggestion } from "./suggest";
import { SUGGESTION_WORDS } from "./words";

/** The tool the model proposes a plan with. */
export const ACT_TOOL = "act";

export const NO_SUCH_TOOL = "There is no such tool.";
const PLAN_WAITS = "The plan is shown to the person and waits for them. Nothing was done.";
const ONE_WAITS = "A plan already waits for the person. Nothing was added to it.";
const NOT_A_PLAN = `Name 1 to ${ASSISTANT_PLAN_OPERATIONS_MAX} operations. Nothing was proposed.`;
const NOTHING_LEFT = "None of that can be proposed here. Nothing was proposed.";
const NOT_THEIRS = "The person may not do that, and is told so. Nothing was proposed.";
const PAST_TODAY = "That is more than the person may have done today. Nothing was proposed.";

/** The tool as the model is told of it: `operations` is what the rule names. */
export function actSpec(operations: readonly string[]): AssistantToolSpec {
  return {
    name: ACT_TOOL,
    description:
      "Propose a plan: 1 to 5 operations on the object the person asks about or on its harness, in the order they would run. Nothing is done: Home shows the plan, and the person confirms it or not. Home fills in what each acts on: leave `params` and `body` out. Only `attention.snooze` takes a value: `body: {until}`, a time within 90 days.",
    inputSchema: {
      type: "object",
      properties: {
        operations: {
          type: "array",
          minItems: 1,
          maxItems: ASSISTANT_PLAN_OPERATIONS_MAX,
          items: {
            type: "object",
            properties: {
              operation: { type: "string", enum: [...operations] },
              params: { type: "object" },
              body: { type: "object" },
            },
            required: ["operation"],
            additionalProperties: false,
          },
        },
      },
      required: ["operations"],
      additionalProperties: false,
    },
  };
}

/** What a conversation is about, as a proposal is checked against it. */
export type ProposalScope = Pick<AskScope, "ref" | "kind"> & {
  readonly harness: { readonly id: string; readonly name: string };
};

/** What the checks of a proposed operation ask of Home, on the access records as they are now. */
export function proposalDeps(ctx: V1Context, scope: ProposalScope): SuggestDeps {
  const access = freshAccess(ctx);
  const { id, name } = scope.harness;
  return {
    harness: { id, name },
    about: { ref: scope.ref, kind: scope.kind },
    now: ctx.deps.now(),
    operations: OPERATION_BY_ID,
    actsOn: ctx.actsOn,
    harnessNamed: (named) => entryOf(ctx.deps, named)?.id,
    bodyFits: (op, body) =>
      (SCHEMAS as Readonly<Record<string, { safeParse(v: unknown): { success: boolean } }>>)[
        op.request
      ]?.safeParse(body).success === true,
    mayRun: (permission) =>
      access.authorize(permission, permission.startsWith("h.") ? { harness: id } : undefined).allow,
    twin: (op, params) => twinVerb(op, params) ?? null,
  };
}

export type CheckedOperation =
  | { readonly ok: true; readonly operation: PlannedOperation; readonly twin: string | null }
  | {
      readonly ok: false;
      /** Set when only the member's own access is in the way: what, and the role that has it. */
      readonly cannot?: { readonly title: string; readonly needs: string };
    };

/** What is so of an operation only when it is carried out from a plan, beside its own words. */
const PLAN_ADDS: Readonly<Record<string, string>> = {
  "quality.evals.run": " What later checks are compared with stays as it is.",
};

/** One operation, checked against the rule, the conversation and the member's own access. */
export function checkedOperation(
  given: unknown,
  rule: Pick<ActiveAssistantRule, "operations">,
  deps: SuggestDeps,
): CheckedOperation {
  const named =
    typeof given === "object" && given !== null ? (given as { operation?: unknown }) : {};
  const id = named.operation;
  const eligible = assistantEligible(id);
  if (typeof id !== "string" || eligible === undefined || !rule.operations.includes(id)) {
    return { ok: false };
  }
  const words = SUGGESTION_WORDS[id];
  if (words === undefined) return { ok: false };
  const { params, body } = given as { params?: unknown; body?: unknown };
  const checked = filterSuggestion(
    { operation: id, params, body },
    { ...deps, words: { [id]: words } },
  );
  if (!checked.ok) return { ok: false };
  const { suggestion } = checked;
  const needs: readonly Permission[] = [eligible.permission, ...(eligible.also ?? [])];
  const missing = needs.find((permission) => !deps.mayRun(permission));
  if (missing !== undefined) {
    const { floor } = PERMISSION_DECLS[missing];
    return { ok: false, cannot: { title: suggestion.title, needs: floor } };
  }
  return {
    ok: true,
    operation: {
      operation: id,
      params: suggestion.params,
      body: suggestion.body,
      title: suggestion.title,
      consequence: `${suggestion.consequence}${PLAN_ADDS[id] ?? ""}`,
      details: suggestion.details,
    },
    twin: suggestion.twin,
  };
}

/** A plan with the digest that names it: over everything it would send and every word shown. */
export function planOf(
  conversation: Pick<Conversation, "id" | "harness">,
  plan: number,
  rule: Pick<ActiveAssistantRule, "rule" | "revision">,
  operations: readonly PlannedOperation[],
): HeldPlan {
  const held = { plan, rule: rule.rule, revision: rule.revision, operations };
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        v: 1,
        conversation: conversation.id,
        harness: conversation.harness,
        ...held,
      }),
      "utf8",
    )
    .digest("hex");
  return { ...held, digest };
}

const sameOperation = (a: PlannedOperation, b: PlannedOperation): boolean =>
  canonicalJson([a.operation, a.params, a.body]) === canonicalJson([b.operation, b.params, b.body]);

type Proposed = {
  readonly held: HeldPlan;
  readonly twins: readonly (string | null)[];
  readonly cannot: AssistantPlan["cannot"];
};

/** One turn's use of the tool. */
export type Acting = {
  /** The rule the tool is offered under for the next model call, or `undefined` for no tool. */
  offered(): Promise<ActiveAssistantRule | undefined>;
  /** What the model proposes; the fixed sentence it is told. */
  propose(given: unknown): Promise<string>;
  /** Proposed operations Home does not offer. */
  dropped(): number;
  /** At the end of a turn that was answered: keep the plan, and what the answer says of it. */
  finish(): Promise<{ readonly plan?: AssistantPlan; readonly actWithheld?: true }>;
};

export function createActing(input: {
  readonly ctx: V1Context;
  readonly assistant: Assistant;
  readonly conversation: Conversation;
  /** This turn's number. */
  readonly turn: number;
  readonly scope: AskScope;
  /** Whether anything in the conversation read as instructions, asked each time. */
  readonly suspicious: () => boolean;
  /** {@link proposalDeps} for this turn, asked at each use. */
  readonly checks: () => SuggestDeps;
}): Acting {
  const { ctx, assistant, conversation, turn, scope, suspicious } = input;
  const rules = ctx.deps.control.assistantRules;
  let proposed: Proposed | undefined;
  let dropped = 0;

  /** The rule and what the member has left today, whatever was read; `undefined` for none. */
  const allowed = async (): Promise<(ActiveAssistantRule & { left: number }) | undefined> => {
    // A conversation's last turn ends it: its plan could not be confirmed.
    if (!assistant.actsReleased || turn >= TURNS_MAX) return undefined;
    const rule = await rules.activeFor(scope.harness.id);
    if (rule === undefined) return undefined;
    const member = rules.memberOf(ctx.actor);
    const used = member === undefined ? undefined : rules.usedToday(member);
    return used === undefined || used >= rule.daily
      ? undefined
      : { ...rule, left: rule.daily - used };
  };

  return {
    offered: async () => (proposed !== undefined || suspicious() ? undefined : await allowed()),
    dropped: () => dropped,
    async propose(given) {
      const rule = suspicious() ? undefined : await allowed();
      if (rule === undefined) return NO_SUCH_TOOL;
      if (proposed !== undefined) return ONE_WAITS;
      const asked = (given as { operations?: unknown } | null | undefined)?.operations;
      if (
        !Array.isArray(asked) ||
        asked.length === 0 ||
        asked.length > ASSISTANT_PLAN_OPERATIONS_MAX
      ) {
        return NOT_A_PLAN;
      }
      const deps = input.checks();
      const operations: PlannedOperation[] = [];
      const twins: (string | null)[] = [];
      const cannot: { title: string; needs: string }[] = [];
      for (const one of asked) {
        const checked = checkedOperation(one, rule, deps);
        if (checked.ok) {
          if (operations.some((kept) => sameOperation(kept, checked.operation))) continue;
          operations.push(checked.operation);
          twins.push(checked.twin);
        } else if (checked.cannot === undefined) dropped += 1;
        else if (!cannot.some((no) => no.title === checked.cannot?.title)) {
          cannot.push(checked.cannot);
        }
      }
      if (operations.length === 0 && cannot.length === 0) return NOTHING_LEFT;
      if (operations.length > rule.left) return PAST_TODAY;
      proposed = { held: planOf(conversation, turn, rule, operations), twins, cannot };
      return operations.length === 0 ? NOT_THEIRS : PLAN_WAITS;
    },
    async finish() {
      // Asked once more: a record read after the plan was proposed takes it away too.
      if (suspicious()) {
        const held = proposed !== undefined || (await allowed()) !== undefined;
        return held ? { actWithheld: true } : {};
      }
      if (proposed === undefined) return {};
      const { held, twins, cannot } = proposed;
      const { plan, digest, rule, revision, operations } = held;
      if (operations.length > 0) assistant.conversations.hold(conversation.id, held);
      return {
        plan: {
          plan,
          planDigest: digest,
          rule,
          revision,
          operations: operations.map(({ operation, title, consequence, details }, i) => ({
            operation,
            title,
            consequence,
            details,
            twin: twins[i] ?? null,
          })),
          cannot,
        },
      };
    },
  };
}
