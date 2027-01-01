/**
 * Home's assistant while Home runs: its switch, the model it asks, the owner's setting, its
 * conversations and its use. Made once where Home starts and handed to the API as one part;
 * `../v1/assistant.ts` answers from it.
 */
import type { AssistantState } from "@crewhaus/control-contract";
import type { AssistantSettings } from "../settings";
import { type Conversations, createConversations } from "./conversations";
import type { AgreedConnection, AssistantModelPort } from "./port";
import { ASSISTANT_ACT_RELEASED, ASSISTANT_RELEASED } from "./release";
import { type UsageLedger, openUsageLedger } from "./usage";

/** What the one who starts Home hands it: a way to reach a model, and in a test the switch. */
export type AssistantOptions = {
  readonly model?: AssistantModelPort;
  /** Only a test passes it: see {@link ASSISTANT_RELEASED}. */
  readonly released?: boolean;
  /** Only a test passes it: see {@link ASSISTANT_ACT_RELEASED}. */
  readonly actReleased?: boolean;
};

/** The owner's setting, as Home's settings file holds it: read there each time, never remembered. */
export type AssistantSettingsPort = {
  get(): AssistantSettings | undefined;
  /** Store it, or with `undefined` turn the assistant off. `false`: the file does not say so. */
  set(next: AssistantSettings | undefined): boolean;
};

export type AssistantNow = {
  readonly state: AssistantState;
  /** The provider and the model Home's connection names now. */
  readonly provider?: string;
  readonly model?: string;
  readonly settings?: AssistantSettings;
};

export type Assistant = {
  /** What it can do now, read at every use: the switch, the setting and the connection. */
  now(): AssistantNow;
  /**
   * Whether a question may still be sent to this connection: the assistant is on, and Home's
   * connection is the one the question was asked under. Asked before every model call.
   */
  stillAgreed(to: AgreedConnection): boolean;
  /** Whether this release lets it carry out what a member confirms: both switches are on. */
  readonly actsReleased: boolean;
  readonly model: AssistantModelPort | undefined;
  readonly settings: AssistantSettingsPort;
  readonly conversations: Conversations;
  readonly usage: UsageLedger;
};

export function createAssistant(deps: {
  readonly hangarRoot: string;
  readonly now: () => number;
  readonly onWarn: (message: string) => void;
  readonly settings: AssistantSettingsPort;
  readonly options?: AssistantOptions;
}): Assistant {
  const { options, settings } = deps;
  const released = options?.released ?? ASSISTANT_RELEASED;
  const model = options?.model;
  const assistant: Assistant = {
    actsReleased: released && (options?.actReleased ?? ASSISTANT_ACT_RELEASED),
    model,
    settings,
    conversations: createConversations(deps.now),
    usage: openUsageLedger(deps.hangarRoot, deps),
    now() {
      if (!released) return { state: "unavailable" };
      const ready = model?.ready() ?? { state: "no-model" as const };
      const stored = settings.get();
      const known = {
        ...(ready.provider !== undefined ? { provider: ready.provider } : {}),
        ...(ready.model !== undefined ? { model: ready.model } : {}),
        ...(stored !== undefined ? { settings: stored } : {}),
      };
      if (ready.state === "no-model") return { ...known, state: "no-model" };
      if (stored === undefined) return { ...known, state: "off" };
      // An owner agreed to one provider: another one is asked nothing until they do again.
      if (stored.connection !== ready.provider) return { ...known, state: "provider-changed" };
      return { ...known, state: ready.state === "ready" ? "on" : "no-credential" };
    },
    stillAgreed(to) {
      const { state, provider, model: named } = assistant.now();
      return state === "on" && provider === to.provider && named === to.model;
    },
  };
  return assistant;
}
