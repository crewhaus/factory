/**
 * What a member confirms for the assistant to carry out (`assistant.act`, #523): the plan
 * Home holds for them, by its number and its digest, once.
 *
 * Everything the plan was made on is asked again first: the conversation is this member's,
 * through the same credential or session, the owner's rule stands at the same revision, and
 * the plan made again now is the same plan, word for word. Then the uses are taken from the
 * member's daily limit, all of them or none, and each operation runs in the order shown,
 * through the router's own checks and its ordinary handler, as the member. The first that does
 * not go through ends the plan. Before each of them all of this is asked again:
 *
 * - the owner's rule stands, at that revision;
 * - the assistant is on, and Home is not in read-only mode;
 * - the member's credential, or the session they confirmed in, still holds: not signed out,
 *   run out or taken away. That their browser went away ends nothing.
 *
 * The plan has a receipt of its own, and so has each operation. All of them name the member as
 * the actor and the rule as the authority. How each operation ended is on the plan's receipt,
 * so a repeat of the same confirmation says the same and runs nothing. A plan that was
 * interrupted is never run again, and neither is an operation of it.
 */
import {
  ASSISTANT_ACT_STATES,
  type AssistantActState,
  type AssistantActed,
  type CommandReceipt,
  type ReceiptEffect,
  parseRef,
} from "@crewhaus/control-contract";
import {
  type AssistantUseEnd,
  NOT_ENFORCED_NOTE,
  type Settlement,
  outcomeOf,
} from "@crewhaus/control-service";
import { checkedOperation, planOf, proposalDeps } from "../assistant/act";
import type { Conversation, HeldPlan, PlannedOperation } from "../assistant/conversations";
import { freshAccess, requireAsk } from "../assistant/scope";
import { notOn, notReleased } from "../assistant/states";
import { limitReached } from "../assistant/turn";
import { SUGGESTION_WORDS } from "../assistant/words";
import type { CarriedOut, V1BodyAnswer, V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { liveDirOr409 } from "./resolve";
import {
  type Submitted,
  acceptedAnswer,
  notWritten,
  refusedRepeat,
  replayedCommand,
  submitCommand,
} from "./submit";
import { humanOnly } from "./work-shared";

export const conversationGone = (): V1Error =>
  new V1Error({
    status: 404,
    code: "not_found",
    reason: "conversation_gone",
    message: "This conversation has ended. Ask again to start a new one.",
  });

const planChanged = (): V1Error =>
  new V1Error({
    status: 409,
    code: "conflict",
    reason: "plan_changed",
    message: "This plan no longer stands. Ask again.",
  });

/** How an operation ended, from its own receipt, or from the refusal when it wrote none. */
export function actStateOf({ status, receipt }: CarriedOut): AssistantActState {
  if (receipt === undefined) return status >= 400 && status < 500 ? "refused" : "failed";
  switch (receipt.state) {
    case "succeeded":
      return receipt.effects.some(
        (effect) => effect.kind === "daemon" && effect.note === NOT_ENFORCED_NOTE,
      )
        ? "recorded"
        : "done";
    case "accepted":
    case "running":
      return "started";
    case "rejected":
      return "refused";
    case "unknown":
      return "unknown";
    default:
      return "failed";
  }
}

/** An effect has four states and an operation seven: the effect's `note` holds which. */
const EFFECT_STATUS: Readonly<Record<AssistantActState, ReceiptEffect["status"]>> = {
  done: "done",
  recorded: "done",
  started: "unknown",
  unknown: "unknown",
  refused: "failed",
  failed: "failed",
  "not-run": "skipped",
};

/** What a rule's own lines say of it. */
const USE_END: Readonly<Record<Exclude<AssistantActState, "not-run">, AssistantUseEnd>> = {
  done: "acted",
  recorded: "acted",
  started: "acted",
  unknown: "outcome-unknown",
  refused: "effect-failed",
  failed: "effect-failed",
};

const WENT_ON: ReadonlySet<AssistantActState> = new Set(["done", "recorded", "started"]);

const titleOf = (operation: string): string => SUGGESTION_WORDS[operation]?.title ?? operation;

/** Each operation of a confirmed plan and how it ended, as the plan's receipt says. */
function operationsOf(receipt: CommandReceipt): AssistantActed["operations"] {
  return receipt.effects.flatMap((effect) => {
    const state = ASSISTANT_ACT_STATES.find((one) => one === effect.note);
    if (effect.kind !== "operation" || effect.observed === undefined || state === undefined) {
      return [];
    }
    const own = effect.ref === undefined ? undefined : parseRef(effect.ref);
    return [
      {
        operation: effect.observed,
        title: titleOf(effect.observed),
        state,
        ...(own !== undefined && !("error" in own) ? { cmd: own.id } : {}),
      },
    ];
  });
}

const answered = (submitted: Submitted<unknown>, dir: string): V1BodyAnswer =>
  acceptedAnswer(submitted, { operations: operationsOf(submitted.receipt) }, dir);

/** What the next question is answered knowing: that the plan was confirmed, and each end. */
function exchangeOf(receipt: CommandReceipt) {
  const ended = operationsOf(receipt).map(({ title, state }) => `${title}: ${state}.`);
  return {
    question: "I confirmed the plan.",
    answer: `The plan was confirmed, and Home says how each part ended. ${ended.join(" ")}`,
  };
}

/** The plan this confirmation names: the one that waits, or the one it already took. */
const planNamed = (
  { plan, taken }: Conversation,
  number: number,
  digest: string,
): HeldPlan | undefined =>
  [plan, taken].find((one) => one?.plan === number && one.digest === digest) ?? plan ?? taken;

export const act: V1Handler = async (ctx) => {
  const way = ctx.deps.requestStands(ctx.req);
  try {
    return await confirm(ctx, way.stands);
  } finally {
    way.dispose();
  }
};

/** `signedIn`: whether the credential or session this came in through still holds. */
async function confirm(ctx: V1Context, signedIn: () => boolean): Promise<V1BodyAnswer> {
  const { assistant, control } = ctx.deps;
  const { carryOut } = ctx;
  if (assistant?.actsReleased !== true || carryOut === undefined) throw notReleased();
  humanOnly(ctx, "Confirming what the assistant carries out");
  const now = assistant.now();
  if (now.state !== "on") throw notOn(now);
  const { conversations } = assistant;
  const { caller } = ctx.access;
  const conversation = conversations.findOwn(caller, String(ctx.params["cnv"]));
  const entry = conversation && ctx.deps.registry.get(conversation.harness);
  if (conversation === undefined || entry === undefined || entry.archived !== undefined) {
    throw conversationGone();
  }
  const harness = entry.id;
  requireAsk(freshAccess(ctx), harness);
  const dir = liveDirOr409(entry);
  const [number, digest] = [Number(ctx.body["plan"]), String(ctx.body["planDigest"])];
  /** The command as it is stored, and found again by its key. */
  const commandUnder = ({ rule, revision }: Pick<HeldPlan, "rule" | "revision">) =>
    ({
      ledger: "workspace",
      target: `home/harness/${harness}`,
      onHarness: dir,
      authority: { kind: "assistant-rule", rule, revision },
    }) as const;

  const named = planNamed(conversation, number, digest);
  if (named !== undefined) {
    const replay = await replayedCommand(ctx, commandUnder(named));
    if (replay !== undefined) {
      const refused = refusedRepeat(replay.receipt);
      if (refused !== undefined) throw refused;
      return answered(replay, dir);
    }
  }

  const release = conversations.begin(caller);
  if (release === undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "turn_running",
      message: "The assistant is still busy with something else of yours. Try again in a moment.",
    });
  }
  try {
    const rules = control.assistantRules;
    const rule = await rules.activeFor(harness);
    const held = conversation.plan;
    if (rule === undefined || held === undefined) throw planChanged();
    const about = parseRef(conversation.ref);
    const deps = proposalDeps(ctx, {
      ref: conversation.ref,
      kind: "error" in about ? "" : about.kind,
      harness: { id: harness, name: entry.specName },
    });
    const again: PlannedOperation[] = [];
    for (const { operation, params, body } of held.operations) {
      const checked = checkedOperation({ operation, params, body }, rule, deps);
      if (!checked.ok) throw planChanged();
      again.push(checked.operation);
    }
    // Made again from what holds now, it has to be the plan the member read.
    if (planOf(conversation, number, rule, again).digest !== digest) throw planChanged();
    const plan = conversations.take(conversation.id, number, digest);
    if (plan === undefined) throw planChanged();

    const submitted = await submitCommand<"limit" | "unavailable" | undefined>(ctx, {
      ...commandUnder(plan),
      effect: async (receipt, check) => {
        const use = {
          rule: plan.rule,
          revision: plan.revision,
          member: rules.memberOf(ctx.actor) ?? receipt.actor,
          subject: { ref: `home/harness/${harness}`, revision: digest },
        };
        const claimed = await rules.claim({
          ...use,
          count: plan.operations.length,
          daily: rule.daily,
          cmd: receipt.id,
        });
        if (!claimed.ok) {
          const settle: Settlement =
            claimed.why === "limit"
              ? { state: "rejected", outcome: outcomeOf("budget_exceeded") }
              : { state: "failed", outcome: outcomeOf("unavailable") };
          return { settle, value: claimed.why };
        }
        /** One operation, unless the rule, the assistant or the member's way in ended since. */
        const run = async (
          { operation, params, body }: PlannedOperation,
          index: number,
        ): Promise<{ readonly answer: CarriedOut; readonly end?: AssistantUseEnd }> => {
          const still = await rules.activeFor(harness);
          const stands =
            still?.rule === plan.rule &&
            still.revision === plan.revision &&
            still.operations.includes(operation);
          if (!stands) return { answer: { status: 403 }, end: "rule-revoked" };
          // The first asks for the release, the owner's switch and the member's credential.
          if (!check() || !signedIn()) return { answer: { status: 403 } };
          return {
            answer: await carryOut({
              operation,
              params,
              body,
              authority: commandUnder(plan).authority,
              onlyHarness: harness,
              idempotency: `${receipt.id}:${index}`,
            }),
          };
        };
        const effects: ReceiptEffect[] = [
          { kind: "conversation", status: "done", observed: conversation.id },
          { kind: "plan", status: "done", observed: digest },
        ];
        let goesOn = true;
        for (const [index, one] of plan.operations.entries()) {
          let state: AssistantActState = "not-run";
          let cmd: string | undefined;
          if (goesOn) {
            const { answer, end } = await run(one, index);
            state = actStateOf(answer);
            cmd = answer.receipt?.id;
            goesOn = WENT_ON.has(state);
            await rules.settle({
              ...use,
              ...(cmd !== undefined ? { cmd } : {}),
              ended: end ?? USE_END[state as Exclude<AssistantActState, "not-run">],
            });
          }
          effects.push({
            kind: "operation",
            status: EFFECT_STATUS[state],
            observed: one.operation,
            note: state,
            ...(cmd !== undefined ? { ref: `${harness}/cmd/${cmd}` } : {}),
          });
        }
        return { settle: { state: goesOn ? "succeeded" : "failed", effects }, value: undefined };
      },
    });
    if (submitted.value === "limit") throw limitReached();
    if (submitted.value === "unavailable") {
      throw notWritten("Home could not record this, so nothing was done.", submitted.receipt);
    }
    if (!submitted.replayed) {
      const exchange = exchangeOf(submitted.receipt);
      conversations.settle(conversation.id, { exchange, suspicious: false });
    }
    return answered(submitted, dir);
  } finally {
    release();
  }
}
