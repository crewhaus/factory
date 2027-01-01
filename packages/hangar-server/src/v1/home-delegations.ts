/**
 * An owner's rules for Home's assistant through the API (#523, #517): Home's own, over the
 * harnesses each one names. Whoever may read Home may read them, and is shown only the
 * harnesses they may read; whoever manages Home's settings turns one on, from the page that
 * says what it means, and off.
 *
 * No rule can be turned on while this release does not let the assistant act. One that is on
 * record can always be read and turned off.
 */
import type { DelegationList, DelegationTermsRequest } from "@crewhaus/control-contract";
import { DELEGATION_MAX_DAYS, ruleLabelOf } from "@crewhaus/control-contract/delegation";
import type {
  AssistantHarnessOf,
  AssistantRuleWrite,
  DelegationRefusal,
} from "@crewhaus/control-service";
import { slugOf } from "@crewhaus/harness-registry";
import { notReleased } from "../assistant/states";
import type { V1Context, V1Handler } from "./context";
import { SETTLE, refusalError } from "./delegation-refusals";
import { V1Error } from "./errors";
import { fleetSnapshot } from "./lists";
import { liveDirOf } from "./resolve";
import { acceptedAnswer, repeatedAnswer, replayedCommand, submitCommand } from "./submit";
import { humanOnly } from "./work-shared";

/** Said on every read of the list. */
export const ASSISTANT_RULES_NOTE =
  "Without a rule, the assistant only suggests. With one, it may carry out these actions, and only what a member confirms.";

const HIDDEN = "It also covers harnesses you can't see.";

const mayRead = (ctx: V1Context) => (harness: string) => ctx.access.canRead(harness);

/** A registered harness by its id, with the name the page shows, and its folder while live. */
const harnessOf =
  (ctx: V1Context): AssistantHarnessOf =>
  (id) => {
    const entry = ctx.deps.registry.get(id);
    if (entry === undefined) return undefined;
    const dir = entry.archived !== undefined ? undefined : liveDirOf(entry);
    return {
      id: entry.id,
      name: entry.slug ?? slugOf(entry.specName),
      ...(dir !== undefined ? { dir } : {}),
    };
  };

function released(ctx: V1Context): void {
  if (ctx.deps.assistant?.actsReleased !== true) throw notReleased();
}

/** Turning a rule on and off is a person's act, in Home. */
function personHere(ctx: V1Context): void {
  if (ctx.via === "slack") {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "human_only",
      message: "Rules for the assistant are managed in Home, not from a chat.",
    });
  }
  humanOnly(ctx, "Managing a rule for the assistant");
}

const list: V1Handler = async (ctx) => {
  const { items, unreadable } = await ctx.deps.control.assistantRules.list({
    mayRead: mayRead(ctx),
  });
  const manage = ctx.access.authorize("home.settings.manage").allow;
  const [cut] = unreadable;
  const body: DelegationList = {
    items,
    snapshotAt: fleetSnapshot(0),
    ...(items.length === 0
      ? {
          empty:
            unreadable.length > 0
              ? { reason: "unreadable" as const }
              : {
                  reason: "no-data" as const,
                  remedy: "Whoever manages Home's settings can turn a rule on.",
                },
        }
      : {}),
    ...(unreadable.length > 0 ? { unreadable } : {}),
    ...(cut !== undefined ? { truncated: { reason: cut } } : {}),
    ceiling: { present: true, maxDays: DELEGATION_MAX_DAYS },
    offers:
      manage && ctx.deps.assistant?.actsReleased === true
        ? [
            {
              action: "assistant",
              label: ruleLabelOf("assistant"),
              verb: "crewhaus api home.delegations.preview --body-file terms.json",
            },
          ]
        : [],
    proposals: [],
    note: ASSISTANT_RULES_NOTE,
    you: { manage, propose: false, suspend: false },
  };
  return { status: 200, body };
};

const get: V1Handler = async (ctx) => {
  const answer = await ctx.deps.control.assistantRules.get(String(ctx.params["rule"]), {
    mayRead: mayRead(ctx),
  });
  if (!answer.ok) throw refusalError(answer);
  const { partial, capped, unread, ...detail } = answer.detail;
  const cut = [
    ...(partial ? [HIDDEN] : []),
    ...(unread ? ["Part of what it did can't be read."] : []),
    ...(capped ? ["Older lines are not shown."] : []),
  ].join(" ");
  return {
    status: 200,
    body: {
      ...detail,
      ...(cut !== "" ? { truncated: { reason: cut } } : {}),
      ...(partial ? { hidesHarnesses: true as const } : {}),
    },
  };
};

const termsOf = (ctx: V1Context) => ctx.body["terms"] as DelegationTermsRequest;

const preview: V1Handler = async (ctx) => {
  released(ctx);
  const answer = await ctx.deps.control.assistantRules.preview({
    terms: termsOf(ctx),
    harnessOf: harnessOf(ctx),
  });
  if (!answer.ok) throw refusalError(answer);
  return { status: 200, body: answer.page };
};

/** Run one change as its own receipted command on Home's ledger, and answer the rule. */
async function changed(
  ctx: V1Context,
  write: (receipt: { readonly id: string; readonly actor: string }) => Promise<
    AssistantRuleWrite | DelegationRefusal
  >,
) {
  const replay = await replayedCommand(ctx, { ledger: "workspace" });
  if (replay !== undefined) return repeatedAnswer(replay);
  const submitted = await submitCommand<AssistantRuleWrite | DelegationRefusal>(ctx, {
    ledger: "workspace",
    effect: async (receipt) => {
      const answer = await write(receipt);
      return { settle: answer.ok ? { state: "succeeded" } : SETTLE[answer.code], value: answer };
    },
  });
  const answer = submitted.value;
  if (answer?.ok === false) throw refusalError(answer, { receipt: submitted.receipt });
  return acceptedAnswer(submitted, answer === undefined ? {} : { rule: answer.view });
}

const enable: V1Handler = async (ctx) => {
  released(ctx);
  personHere(ctx);
  return changed(ctx, ({ id, actor }) =>
    ctx.deps.control.assistantRules.enable({
      terms: termsOf(ctx),
      consequencesDigest: String(ctx.body["consequencesDigest"]),
      confirm: String(ctx.body["confirm"]),
      harnessOf: harnessOf(ctx),
      owner: actor,
      cmd: id,
    }),
  );
};

const revoke: V1Handler = async (ctx) => {
  personHere(ctx);
  const expect = ctx.body["expect"];
  const answer = await changed(ctx, ({ id, actor }) =>
    ctx.deps.control.assistantRules.revoke({
      rule: String(ctx.params["rule"]),
      ...(typeof expect === "number" ? { expect } : {}),
      by: actor,
      cmd: id,
    }),
  );
  // What waits under it ends with it: a daemon that starts it asks nothing.
  await ctx.deps.endRefusedRuns?.();
  return answer;
};

export const HOME_DELEGATION_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "home.delegations.list": list,
  "home.delegations.get": get,
  "home.delegations.preview": preview,
  "home.delegations.enable": enable,
  "home.delegations.revoke": revoke,
};
