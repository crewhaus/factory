/**
 * What Home's assistant says of itself: each state in a member's words, and what refuses a
 * question in every state but `on`, at its start and before each thing it would send.
 */
import type { AssistantState } from "@crewhaus/control-contract";
import { V1Error } from "../v1/errors";
import type { AssistantNow } from "./service";

/** What each state means, as a member reads it. */
export const STATE_NOTES: Readonly<Record<AssistantState, string>> = {
  on: "Ask about what you're looking at. The assistant can read what you can read. It can suggest actions; you decide.",
  off: "The assistant is off. An owner can turn it on in Settings.",
  "no-model": "Connect a model provider to use the assistant.",
  "no-credential": "Home can't find the key for its model provider. An owner can set it up again.",
  "provider-changed":
    "Home's model provider changed. An owner can turn the assistant on again in Settings.",
  unavailable: "Not available in this release.",
};

export const notReleased = (): V1Error =>
  new V1Error({
    status: 501,
    code: "unsupported",
    reason: "not_released",
    message: STATE_NOTES.unavailable,
  });

/** What refuses a question while the assistant does not answer. */
export function notOn({ state }: AssistantNow): V1Error {
  return state === "unavailable"
    ? notReleased()
    : new V1Error({
        status: 409,
        code: "conflict",
        reason: `assistant_${state.replace("-", "_")}`,
        message: STATE_NOTES[state],
      });
}

/** What ends an answer whose agreement ended while it was made: that state, or another model. */
export function agreementEnded(now: AssistantNow): V1Error {
  return now.state === "on"
    ? new V1Error({
        status: 409,
        code: "conflict",
        reason: "assistant_model_changed",
        message: "Home's model changed while this was being answered. Ask again.",
      })
    : notOn(now);
}
