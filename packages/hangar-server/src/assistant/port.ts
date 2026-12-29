/**
 * The one way Home's assistant reaches a model: a port the command that starts Home hands
 * it (`HangarServerOptions.assistant.model`), so this package loads no provider's adapter.
 * Its blocks are its own, and hold text, a tool call or a tool's result, and nothing else.
 */

export type AssistantText = { readonly type: "text"; readonly text: string };

export type AssistantToolCall = {
  readonly type: "tool_call";
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
};

export type AssistantToolResult = {
  readonly type: "tool_result";
  readonly id: string;
  readonly text: string;
};

export type AssistantMessage =
  | { readonly role: "user"; readonly content: readonly (AssistantText | AssistantToolResult)[] }
  | {
      readonly role: "assistant";
      readonly content: readonly (AssistantText | AssistantToolCall)[];
    };

/** A tool as the model is told of it. `inputSchema` is a JSON schema. */
export type AssistantToolSpec = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
};

/** The connection an owner agreed to, as it was when the question came: who is asked, and which model. */
export type AgreedConnection = { readonly provider: string; readonly model: string };

export type AssistantModelRequest = {
  /**
   * The only connection this may be sent to. A port reads Home's connection as it sends, and
   * throws, with nothing sent, when that is another one.
   */
  readonly connection: AgreedConnection;
  /** Whether it may still be sent, the assistant's switch included: asked right before it is. */
  readonly stillAgreed: () => boolean;
  readonly system: string;
  readonly messages: readonly AssistantMessage[];
  /** Empty for a call that must end in words. */
  readonly tools: readonly AssistantToolSpec[];
  readonly maxTokens: number;
  readonly signal: AbortSignal;
};

export type AssistantModelAnswer = {
  readonly blocks: readonly (AssistantText | AssistantToolCall)[];
  readonly provider: string;
  readonly model: string;
  /** Absent when the provider did not say: the cost is then unknown. */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
};

/** Whether Home has a model to ask, and which. Never where its key is. */
export type AssistantModelReady = {
  readonly state: "ready" | "no-model" | "no-credential";
  readonly provider?: string;
  readonly model?: string;
};

export type AssistantModelPort = {
  /** Read at every question: an owner can change the connection while Home runs. */
  ready(): AssistantModelReady;
  complete(request: AssistantModelRequest): Promise<AssistantModelAnswer>;
};
