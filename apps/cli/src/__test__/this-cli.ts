/** This package's own `crewhaus`, as a test starts it in a folder, and a model that answers it. */
import { join } from "node:path";
import type { RunSelf } from "../create-made";

const CLI = join(import.meta.dir, "..", "index.ts");

/** `crewhaus` from these sources. A start may ask for a package of a harness: none is fetched. */
export const THIS_CLI: readonly string[] = [process.execPath, "--no-install", "--no-env-file", CLI];

/** Runs `crewhaus` in a folder with exactly the environment it is given. */
export const runThisCli: RunSelf = async (argv, { cwd, env }) => {
  const child = Bun.spawn([...THIS_CLI, ...argv], {
    cwd,
    env: { PATH: process.env["PATH"] ?? "", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const said = await new Response(child.stdout).text();
  return { exitCode: await child.exited, lines: said.trimEnd().split("\n").filter(Boolean) };
};

/** A model on loopback that gives every request the same answer, and counts them. */
export function sayingModel(text: string) {
  const asked: string[] = [];
  const usage = { input_tokens: 100, output_tokens: 10 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    fetch: async (req) => {
      asked.push(await req.text());
      const message = { id: `msg_${asked.length}`, type: "message", role: "assistant", model: "m" };
      const events = [
        { type: "message_start", message: { ...message, content: [], usage } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
        { type: "message_stop" },
      ];
      return new Response(
        events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return {
    asked,
    env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      // Made here, and taken by nobody but this server.
      ANTHROPIC_API_KEY: ["test", "model", "4711"].join("-"),
    },
    stop: () => server.stop(true),
  };
}
