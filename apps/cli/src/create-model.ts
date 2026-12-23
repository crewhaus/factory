/**
 * Home's model connection as the one call a creation session may make: a system prompt, a
 * message, and no tools. The key is read from the environment at the call, and is never
 * stored, returned or logged.
 */
import {
  MODEL_CONNECTION_PROVIDERS,
  type ModelConnection,
  readModelConnection,
} from "@crewhaus/access-control";
import type { CompletePort } from "@crewhaus/creation-engine";

type Env = Readonly<Record<string, string | undefined>>;

/** The port for Home's model connection, or none while the owner has set no connection. */
export async function homeModelPort(
  hangarRoot: string,
  env: Env = process.env,
): Promise<CompletePort | undefined> {
  const read = readModelConnection(hangarRoot);
  return read.state === "set" ? portOf(read.connection, env) : undefined;
}

function portOf(connection: ModelConnection, env: Env): CompletePort {
  return async (request) => {
    const held = env[connection.keyVariable];
    if (held === undefined || held === "") {
      throw new Error(
        `Home's model connection reads its key from ${connection.keyVariable}, which is not set`,
      );
    }
    // The adapters read their provider's own name; this process is the only one that sees it.
    process.env[MODEL_CONNECTION_PROVIDERS[connection.provider]] = held;
    const { resolveModel } = await import("@crewhaus/model-router");
    const { collectFinalMessage, extractFirstText } = await import("@crewhaus/adapter-anthropic");
    const name =
      connection.provider === "anthropic"
        ? connection.model
        : `${connection.provider}/${connection.model}`;
    const resolution = await resolveModel(name);
    const reply = await collectFinalMessage(
      resolution.adapter.stream({
        model: resolution.modelId,
        system: [{ type: "text", text: request.system }],
        messages: [{ role: "user", content: request.user }],
        maxTokens: request.maxTokens,
      }),
    );
    const usage = reply.usage;
    return {
      text: extractFirstText(reply) ?? "",
      model: resolution.modelId,
      provider: connection.provider,
      ...(usage !== undefined
        ? { usage: { inputTokens: usage.input, outputTokens: usage.output } }
        : {}),
    };
  };
}
