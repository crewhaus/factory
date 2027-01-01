/**
 * The assistant through the API (#523): whether it answers (`assistant.status`), one
 * question about one object (`assistant.ask`), the plan a member confirms (`assistant.act`,
 * `./assistant-act.ts`), and the owner's switch (`assistant.settings.set`). A member's
 * question is answered from what that member may read on the one harness it is about. The
 * assistant may suggest an action, and under an owner's rule propose a plan; asking runs none.
 *
 * It ships turned off (`../assistant/release.ts`): until a release turns it on, the status
 * says so, and a question or a setting answers 501. Carrying out a plan is a switch of its own.
 *
 * An answer comes whole, so the masker reads all of it before any of it is sent.
 */
import type {
  AssistantCaps,
  AssistantSettingsRequest,
  AssistantStatus,
} from "@crewhaus/control-contract";
import { withLedgerLock } from "@crewhaus/control-records";
import { outcomeOf, workspaceCommandsLedger } from "@crewhaus/control-service";
import { ASK_PERMISSION, freshAccess, scopeOf } from "../assistant/scope";
import type { Assistant, AssistantNow } from "../assistant/service";
import { STATE_NOTES, notOn, notReleased } from "../assistant/states";
import { checkedQuestion, limitReached, runTurn, usageUnrecorded } from "../assistant/turn";
import { DEFAULT_CAPS, capReached, usagePrincipal } from "../assistant/usage";
import type { AssistantSettings } from "../settings";
import { act, conversationGone } from "./assistant-act";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { visibleHarnesses } from "./resolve";
import {
  acceptedAnswer,
  notWritten,
  repeatedAnswer,
  replayedCommand,
  submitCommand,
} from "./submit";
import { humanOnly } from "./work-shared";

const CONNECT_VERB = "crewhaus create model set <model>";

const mayAskSomewhere = (ctx: V1Context): boolean =>
  visibleHarnesses(ctx.deps).some(
    ({ id }) => ctx.access.authorize(ASK_PERMISSION, { harness: id }).allow,
  );

const status: V1Handler = async (ctx) => {
  const { assistant } = ctx.deps;
  const now: AssistantNow = assistant?.now() ?? { state: "unavailable" };
  const mayAsk = mayAskSomewhere(ctx);
  const manages = ctx.access.authorize("home.settings.manage").allow;
  const tells = now.state !== "unavailable" && (mayAsk || manages);
  const caps = now.settings ?? DEFAULT_CAPS;
  const used =
    tells && mayAsk ? assistant?.usage.usedToday(usagePrincipal(ctx.access.caller)) : undefined;
  const body: AssistantStatus = {
    state: now.state,
    ...(tells && now.provider !== undefined ? { provider: now.provider } : {}),
    ...(tells && now.model !== undefined ? { model: now.model } : {}),
    ...(tells
      ? { caps: { dailyCapUsd: caps.dailyCapUsd, dailyCapAnswers: caps.dailyCapAnswers } }
      : {}),
    ...(used !== undefined ? { usedToday: used } : {}),
    mayAsk,
    actsReleased: assistant?.actsReleased ?? false,
    note: STATE_NOTES[now.state],
  };
  return { status: 200, body };
};

/** The assistant and what it asks, or the refusal that says why it answers no one now. */
function readyFor(assistant: Assistant | undefined) {
  if (assistant === undefined) throw notReleased();
  const now = assistant.now();
  const { model } = assistant;
  const { settings, provider, model: named } = now;
  if (now.state !== "on") throw notOn(now);
  if (
    model === undefined ||
    settings === undefined ||
    provider === undefined ||
    named === undefined
  ) {
    throw notOn({ state: "no-model" });
  }
  return { assistant, model, settings, asked: { provider, model: named } };
}

const ask: V1Handler = async (ctx) => {
  const ready = readyFor(ctx.deps.assistant);
  const { assistant, settings } = ready;
  const { caller } = ctx.access;
  const about = String(ctx.body["about"]);
  const lent = ctx.deps.streamSignal?.(ctx.req);
  const signal = lent?.signal ?? ctx.req.signal;
  try {
    const scope = await scopeOf(ctx, about, signal);
    const release = assistant.conversations.begin(caller);
    if (release === undefined) {
      throw new V1Error({
        status: 409,
        code: "conflict",
        reason: "turn_running",
        message: "Your last question is still being answered.",
      });
    }
    try {
      const named = ctx.body["conversation"];
      const known =
        typeof named === "string" ? assistant.conversations.find(caller, named, about) : undefined;
      if (named !== undefined && known === undefined) throw conversationGone();
      const used = assistant.usage.usedToday(usagePrincipal(caller));
      if (used === undefined) throw usageUnrecorded();
      if (capReached(used, settings)) throw limitReached();
      const question = await checkedQuestion(ctx, scope);
      const conversation =
        known ?? assistant.conversations.open(caller, { ref: about, harness: scope.harness.id });
      const body = await runTurn({
        ctx,
        ...ready,
        scope,
        question,
        conversation,
        usedToday: used,
        signal,
        stillAllowed: () =>
          lent?.check?.() === undefined &&
          freshAccess(ctx).authorize(ASK_PERMISSION, { harness: scope.harness.id }).allow,
      });
      return { status: 200, body, scrubDir: scope.harness.dir };
    } finally {
      release();
    }
  } finally {
    lent?.dispose();
  }
};

/** What an owner's request changes: off, or on for a provider, or the daily limits alone. */
type Change =
  | { readonly to: "off" }
  | { readonly to: "on"; readonly provider: string; readonly caps: Partial<AssistantCaps> }
  | { readonly to: "limits"; readonly caps: Partial<AssistantCaps> };

/** The change a request asks for; refused when it cannot be meant. */
function changeOf(body: AssistantSettingsRequest): Change {
  const { enabled, provider, dailyCapUsd, dailyCapAnswers } = body;
  const caps = {
    ...(dailyCapUsd !== undefined ? { dailyCapUsd } : {}),
    ...(dailyCapAnswers !== undefined ? { dailyCapAnswers } : {}),
  };
  const capped = Object.keys(caps).length > 0;
  const invalid = (reason: string, message: string): V1Error =>
    new V1Error({ status: 422, code: "invalid", reason, message });
  if (enabled === false) {
    if (provider !== undefined || capped) {
      throw invalid("off_alone", "Turning the assistant off takes nothing else.");
    }
    return { to: "off" };
  }
  if (enabled === undefined) {
    if (!capped || provider !== undefined) {
      throw invalid(
        "nothing_named",
        "Say what to change: turn it on or off, or set a daily limit.",
      );
    }
    return { to: "limits", caps };
  }
  if (provider === undefined) {
    throw invalid("provider_needed", "Name the provider questions will be sent to.");
  }
  return { to: "on", provider, caps };
}

/**
 * The setting a change makes of what is stored now, or the refusal when what is stored, or
 * Home's connection, no longer allows it. Limits change nothing but the limits.
 */
function settingAfter(change: Change, assistant: Assistant): AssistantSettings | undefined {
  if (change.to === "off") return undefined;
  const conflict = (reason: string, message: string, more = {}): V1Error =>
    new V1Error({ status: 409, code: "conflict", reason, message, ...more });
  const stored = assistant.settings.get();
  if (change.to === "limits") {
    if (stored === undefined) throw conflict("assistant_off", "Turn the assistant on first.");
    return { ...stored, ...change.caps };
  }
  const { provider } = assistant.now();
  if (provider === undefined) {
    throw conflict("assistant_no_model", STATE_NOTES["no-model"], {
      remedy: `Run \`${CONNECT_VERB}\` on Home's computer.`,
    });
  }
  if (provider !== change.provider) {
    throw conflict(
      "provider_changed",
      "Home's model provider is another one now. Read the page again before you turn it on.",
      { current: { provider } },
    );
  }
  const { dailyCapUsd, dailyCapAnswers } = stored ?? DEFAULT_CAPS;
  return { enabled: true, connection: provider, dailyCapUsd, dailyCapAnswers, ...change.caps };
}

const setSettings: V1Handler = async (ctx) => {
  const { assistant } = ctx.deps;
  if (assistant === undefined || assistant.now().state === "unavailable") throw notReleased();
  humanOnly(ctx, "Setting up the assistant");
  const replay = await replayedCommand(ctx, { ledger: "workspace" });
  if (replay !== undefined) return repeatedAnswer(replay);
  const change = changeOf(ctx.body);
  // Said at once when it can't be done; what counts is decided again below.
  settingAfter(change, assistant);
  const submitted = await submitCommand<V1Error | undefined>(ctx, {
    ledger: "workspace",
    effect: async () => {
      // Read, decided and written under Home's lock: of two changes at once, the second is
      // made to what the first one left.
      const done = await withLedgerLock(
        workspaceCommandsLedger(ctx.deps.hangarRoot),
        (): V1Error | boolean => {
          try {
            return assistant.settings.set(settingAfter(change, assistant));
          } catch (err) {
            if (err instanceof V1Error) return err;
            throw err;
          }
        },
      ).catch(() => false as const);
      if (done === true) {
        const effects = [{ kind: "setting", status: "done" as const }];
        return { settle: { state: "succeeded", effects }, value: undefined };
      }
      return done instanceof V1Error
        ? { settle: { state: "rejected", outcome: outcomeOf("conflict") }, value: done }
        : { settle: { state: "failed", outcome: outcomeOf("unavailable") }, value: undefined };
    },
  });
  if (submitted.value !== undefined) throw submitted.value;
  if (submitted.receipt.state === "failed") {
    throw notWritten("Home could not write its settings.", submitted.receipt);
  }
  // What a member confirmed and still waits ends with it: a daemon that starts it asks nothing.
  if (change.to === "off") await ctx.deps.endRefusedRuns?.();
  return acceptedAnswer(submitted);
};

export const ASSISTANT_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "assistant.status": status,
  "assistant.ask": ask,
  "assistant.act": act,
  "assistant.settings.set": setSettings,
};
