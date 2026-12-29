/**
 * A model that answers what a test tells it to, and keeps every request it was sent: the
 * port Home's assistant asks, with nothing on a wire. Like the real one, it sends nothing
 * when Home's connection is not the one the request names.
 */
import type {
  AssistantModelAnswer,
  AssistantModelPort,
  AssistantModelReady,
  AssistantModelRequest,
  AssistantToolCall,
} from "../port";

export type Step =
  | string
  | { readonly calls: readonly { readonly name: string; readonly input?: unknown }[] }
  | ((request: AssistantModelRequest) => Step | Promise<Step>);

export type ScriptedModel = AssistantModelPort & {
  /** What the model says next, in order; past the end it says "Done.". */
  script(...steps: Step[]): void;
  readonly requests: AssistantModelRequest[];
  /** Everything it was ever sent, as text. */
  sent(): string;
  /** What `ready` answers now. */
  is: AssistantModelReady;
  /** What every answer says it used; `undefined` for a provider that does not say. */
  usage: { inputTokens: number; outputTokens: number } | undefined;
};

/** A priced model, so a turn has a known cost. */
export const PRICED = { provider: "anthropic", model: "claude-sonnet-5" } as const;

export function scriptedModel(): ScriptedModel {
  let steps: Step[] = [];
  let made = 0;
  const requests: AssistantModelRequest[] = [];
  const resolve = async (
    step: Step,
    request: AssistantModelRequest,
  ): Promise<AssistantModelAnswer["blocks"]> => {
    if (typeof step === "function") return await resolve(await step(request), request);
    if (typeof step === "string") return [{ type: "text", text: step }];
    return step.calls.map(({ name, input }): AssistantToolCall => {
      made += 1;
      return { type: "tool_call", id: `call_${made}`, name, input: input ?? {} };
    });
  };
  const model: ScriptedModel = {
    requests,
    is: { state: "ready", ...PRICED },
    usage: { inputTokens: 1_000, outputTokens: 100 },
    script: (...next) => {
      steps = [...next];
      requests.length = 0;
    },
    sent: () => JSON.stringify(requests.map(({ system, messages }) => ({ system, messages }))),
    ready: () => model.is,
    async complete(request) {
      const { provider, model: named } = request.connection;
      if (model.is.provider !== provider || model.is.model !== named || !request.stillAgreed()) {
        throw new Error("not agreed for");
      }
      requests.push({ ...request, messages: structuredClone(request.messages) as never });
      const blocks = await resolve(steps.shift() ?? "Done.", request);
      return {
        blocks,
        provider: model.is.provider ?? "none",
        model: model.is.model ?? "none",
        ...(model.usage !== undefined ? { usage: model.usage } : {}),
      };
    },
  };
  return model;
}
