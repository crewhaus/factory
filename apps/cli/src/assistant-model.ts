/**
 * Home's model connection as the port Home's assistant asks through: text and tool calls,
 * nothing kept. It runs inside Home's own process, which starts every harness, so nothing
 * is ever written to `process.env`: the adapter is handed an environment of its own that
 * holds the provider's key under the name the adapter reads, the provider's base URL when
 * Home's environment sets one, and nothing else.
 *
 * The connection is read at every call, and has to be the one the call names, which is the
 * one an owner agreed to: after a change in a terminal nothing is sent until the next
 * question. A key is never stored, returned or logged.
 */
import {
  MODEL_CONNECTION_PROVIDERS,
  type ModelConnection,
  readModelConnection,
} from "@crewhaus/access-control";
import type { CanonicalContentBlockParam, CanonicalMessage } from "@crewhaus/adapter-anthropic";
import type { AssistantModel } from "./hangar-cmd";

export type { AssistantModel };
type Request = Parameters<AssistantModel["complete"]>[0];
type Answer = Awaited<ReturnType<AssistantModel["complete"]>>;
type Env = Readonly<Record<string, string | undefined>>;

/** Where a provider's adapter reads another address from; `null` for one that reads none. */
const BASE_URL_OF: Readonly<Record<ModelConnection["provider"], string | null>> = {
  anthropic: "ANTHROPIC_BASE_URL",
  openai: "OPENAI_BASE_URL",
  gemini: "GOOGLE_GEMINI_BASE_URL",
  groq: null,
  mistral: null,
  openrouter: null,
};

/** The environment one call's adapter is built from: the key, the base URL, nothing else. */
export function adapterEnvOf(connection: ModelConnection, env: Env): Record<string, string> {
  const held = env[connection.keyVariable];
  const urlName = BASE_URL_OF[connection.provider];
  const url = urlName === null ? undefined : env[urlName];
  return {
    ...(held !== undefined && held !== ""
      ? { [MODEL_CONNECTION_PROVIDERS[connection.provider]]: held }
      : {}),
    ...(urlName !== null && url !== undefined && url !== "" ? { [urlName]: url } : {}),
  };
}

/** The assistant's port for this Home. `env` is Home's own environment, only ever read. */
export function assistantModel(hangarRoot: string, env: Env = process.env): AssistantModel {
  /** What the adapters kept by the router were built from. */
  let builtFrom: string | undefined;
  const connectionNow = (): ModelConnection | undefined => {
    const read = readModelConnection(hangarRoot);
    return read.state === "set" ? read.connection : undefined;
  };
  const holdsKey = ({ keyVariable }: ModelConnection): boolean => (env[keyVariable] ?? "") !== "";
  return {
    ready() {
      const connection = connectionNow();
      if (connection === undefined) return { state: "no-model" };
      const { provider, model } = connection;
      return { state: holdsKey(connection) ? "ready" : "no-credential", provider, model };
    },
    async complete(request) {
      const { clearAdapterCache, resolveModel } = await import("@crewhaus/model-router");
      const { collectFinalMessage } = await import("@crewhaus/adapter-anthropic");
      const agreed = (): ModelConnection => {
        const connection = connectionNow();
        if (connection === undefined || !holdsKey(connection)) {
          throw new Error("Home's model connection names no key it can read");
        }
        const { provider, model } = request.connection;
        if (connection.provider !== provider || connection.model !== model) {
          throw new Error("Home's model connection is not the one this was agreed for");
        }
        return connection;
      };
      const connection = agreed();
      const own = adapterEnvOf(connection, env);
      // The router keeps an adapter by provider and host, whatever key or address it holds.
      const from = JSON.stringify([connection.provider, own]);
      if (from !== builtFrom) clearAdapterCache();
      builtFrom = from;
      const name =
        connection.provider === "anthropic"
          ? connection.model
          : `${connection.provider}/${connection.model}`;
      const { adapter, modelId } = await resolveModel(name, own);
      // Loading an adapter takes a moment: asked again right before anything is sent.
      agreed();
      if (!request.stillAgreed()) throw new Error("Home's assistant may no longer send this");
      const reply = await collectFinalMessage(
        adapter.stream({
          model: modelId,
          system: [{ type: "text", text: request.system }],
          messages: request.messages.map(messageOf),
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map(({ name, description, inputSchema }) => ({
                  name,
                  description,
                  input_schema: { ...inputSchema },
                })),
              }
            : {}),
          maxTokens: request.maxTokens,
          signal: request.signal,
        }),
      );
      return {
        blocks: reply.content.flatMap((block): Answer["blocks"][number][] =>
          block.type === "text"
            ? [{ type: "text", text: block.text }]
            : block.type === "tool_use"
              ? [{ type: "tool_call", id: block.id, name: block.name, input: block.input }]
              : [],
        ),
        provider: connection.provider,
        model: modelId,
        usage: { inputTokens: reply.usage.input, outputTokens: reply.usage.output },
      };
    },
  };
}

/** One of the port's messages as an adapter takes it. No provider takes an empty text. */
function messageOf(message: Request["messages"][number]): CanonicalMessage {
  if (message.role === "user") {
    return {
      role: "user",
      content: message.content.map(
        (block): CanonicalContentBlockParam =>
          block.type === "tool_result"
            ? { type: "tool_result", tool_use_id: block.id, content: block.text }
            : { type: "text", text: block.text },
      ),
    };
  }
  return {
    role: "assistant",
    content: message.content.flatMap((block): CanonicalContentBlockParam[] => {
      if (block.type === "tool_call") {
        return [{ type: "tool_use", id: block.id, name: block.name, input: block.input }];
      }
      return block.text.trim() === "" ? [] : [{ type: "text", text: block.text }];
    }),
  };
}
