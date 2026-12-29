/**
 * An interactive run for `approval-terminal.test.ts`, started on a pseudo-terminal. The
 * model thinks until the person has typed `typed` characters, then calls `Shell`.
 *
 * argv: the session folder, how many characters to wait for, `declared` or `undeclared`
 * (whether `Shell` says that a rule reads its command), the command, and the scene:
 *
 * - `one`: that call is the whole message.
 * - `text-waits`: the message calls `Shell` with `first`. Once that question is open it
 *   calls `Shell` with the command and then writes a text without a line break.
 * - `two`: the message calls `Shell` with `first` and with the command, side by side.
 * - `allowed-next`: after the call comes one of `Note`, which a rule allows.
 * - `thinks`: the model answers nothing until its request is stopped.
 *
 * `Shell` never ends when its command is `hang`, and with `heed` it works until its signal
 * says stop. Every later request is answered with what the person said last.
 */
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import { createRunContext } from "@crewhaus/run-context";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { z } from "zod";
import { runChatLoop } from "../index";

const [sessionRootDir = "", typed = "0", declared = "", command = "", scene = "one"] =
  process.argv.slice(2);

type Block =
  | { readonly text: string }
  | { readonly id: string; readonly name: string; readonly input: object };

/** What the model answers with. */
async function* reply(blocks: Iterable<Block> | AsyncIterable<Block>) {
  yield { kind: "message_start" } as const;
  let index = 0;
  let stopReason: "tool_use" | "end_turn" = "end_turn";
  for await (const said of blocks) {
    if ("text" in said) {
      const block = { type: "text", text: "" } as const;
      yield { kind: "content_block_start", index, block } as const;
      const delta = { type: "text_delta", text: said.text } as const;
      yield { kind: "content_block_delta", index, delta } as const;
    } else {
      stopReason = "tool_use";
      const { id, name, input } = said;
      const block = { type: "tool_use", id, name, input: {} } as const;
      yield { kind: "content_block_start", index, block } as const;
      const delta = { type: "input_json_delta", partial_json: JSON.stringify(input) } as const;
      yield { kind: "content_block_delta", index, delta } as const;
    }
    yield { kind: "content_block_stop", index: index++ } as const;
  }
  yield { kind: "message_delta", stopReason } as const;
  yield { kind: "message_stop" } as const;
}

/** Settles once a question has been printed. */
const asked = Promise.withResolvers<void>();
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
  if (String(chunk).endsWith("N] > ")) asked.resolve();
  return write(chunk, ...rest);
}) as typeof process.stdout.write;

/** Settles once the `[tool: ...]` line of the call `tu_1` has been written. */
const named = Promise.withResolvers<void>();
const runContext = createRunContext();
runContext.eventBus.subscribe((e) => {
  if (e.kind === "tool_call_start" && e.toolUseId === "tu_1") named.resolve();
});

const call = { id: "tu_1", name: "Shell", input: { command } };
async function* message(): AsyncGenerator<Block> {
  if (scene === "text-waits") {
    yield { id: "tu_0", name: "Shell", input: { command: "first" } };
    await asked.promise;
    yield call;
    await named.promise;
    yield { text: "The last line of the text." };
    return;
  }
  if (scene === "two") yield { id: "tu_0", name: "Shell", input: { command: "first" } };
  yield call;
  if (scene === "allowed-next") yield { id: "tu_2", name: "Note", input: { command: "" } };
}

let calls = 0;
const adapter = {
  providerId: "anthropic",
  features: { caching: "explicit", tool_use: true, vision: true, thinking: true, web_search: true },
  estimateTokens: () => 0,
  stream: async function* (req: Parameters<ProviderAdapter["stream"]>[0]) {
    if (calls++ > 0) {
      const said = req.messages.findLast((m) => m.role === "user")?.content;
      yield* reply([{ text: `answers ${typeof said === "string" ? said : "a result"}\n` }]);
      return;
    }
    const all = Promise.withResolvers<void>();
    let left = Number(typed);
    const count = (chunk: Buffer | string) => {
      left -= chunk.length;
      if (left <= 0) all.resolve();
    };
    process.stdin.on("data", count);
    if (left <= 0) all.resolve();
    process.stdout.write("[thinking]\n");
    if (scene === "thinks") {
      await new Promise((_, stop) => {
        req.signal?.addEventListener("abort", () => stop(req.signal?.reason), { once: true });
      });
    }
    await all.promise;
    process.stdin.off("data", count);
    yield* reply(message());
  },
} as unknown as ProviderAdapter;

type Execute = (command: string, signal: AbortSignal | undefined) => Promise<string>;
const sideBySide = scene === "text-waits" || scene === "two";
const tool = (name: string, execute: Execute): RegisteredTool => ({
  name,
  description: "runs nothing",
  inputSchema: z.object({ command: z.string() }),
  concurrencySafe: sideBySide,
  readOnly: sideBySide,
  destructive: false,
  requiresSandbox: false,
  classifyOutput: false,
  scope: "internal",
  requireJustification: false,
  ...(declared === "declared"
    ? { operativeArgs: [{ field: "command", kind: "command", shell: true }] as const }
    : {}),
  execute: (input, ctx) => execute((input as { command: string }).command, ctx?.signal),
});

/** Works until `signal` says stop, and holds nothing but that signal meanwhile. */
async function heeds(signal: AbortSignal | undefined): Promise<string> {
  for (let looks = 0; signal?.aborted !== true; looks++) {
    await Bun.sleep(5);
    if (looks < 10) Bun.gc(true);
    if (looks === 10) process.stdout.write("[works]\n");
  }
  process.stdout.write("[told to stop]\n");
  return "stopped";
}

const ran =
  (name: string): Execute =>
  async (what, signal) => {
    process.stdout.write(`[${name} ran]\n`);
    if (what === "heed") return heeds(signal);
    return what === "hang" ? new Promise<string>(() => {}) : "ran";
  };

await runChatLoop({
  model: "test-model",
  instructions: "t",
  permissionMode: "default",
  permissionRules: {
    flag: [],
    settings: [],
    yaml: [{ type: "alwaysAllow", pattern: "Note", source: "yaml" }],
    hooks: [],
    builtin: [],
  },
  spinner: true,
  streaming: scene === "text-waits",
  sessionRootDir,
  runContext,
  tools: [tool("Shell", ran("Shell")), tool("Note", ran("Note"))],
  _adapter: adapter,
});
