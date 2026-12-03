/**
 * The floors read an MCP tool's input strings as paths: a relative path that
 * leads out of the working directory is compared where it lands from there.
 * On a `managed` run that keeps a declared environment file outside the
 * workspace, a read-only tool given that file's relative spelling is refused
 * by the credential check, and a tool that is not read-only by the
 * runtime-state floor, before the server sees the call, in auto mode with no
 * rule.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter, ProviderRequest, StreamEvent } from "@crewhaus/adapter-anthropic";
import { McpError } from "@crewhaus/errors";
import type { McpHost, McpToolDefinition } from "@crewhaus/mcp-host";
import { BUILTIN_DEFAULT_RULES, emptyRuleSet } from "@crewhaus/permission-engine";
import { createRunContext } from "@crewhaus/run-context";
import { runChatLoop } from "@crewhaus/runtime-core";
import { ToolCatalog } from "@crewhaus/tool-catalog";
import { registerMcpServer } from "./index.js";

/** A server with one tool that takes a path, recording each call it receives. */
function fakeHost(called: Array<Record<string, unknown>>): McpHost {
  const tools: McpToolDefinition[] = [
    {
      name: "open_file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
  ];
  const client = {
    name: "files",
    toolFlags: undefined,
    async connect() {},
    async listTools() {
      return tools;
    },
    async refreshTools() {
      return tools;
    },
    async callTool(_name: string, args: Record<string, unknown>) {
      called.push(args);
      return { content: "opened", isError: false };
    },
    getState: () => ({ kind: "connected" }) as const,
  };
  return {
    getClient: (name: string) => {
      if (name !== "files") throw new McpError(`unknown server "${name}"`);
      return client;
    },
    has: (name: string) => name === "files",
  } as unknown as McpHost;
}

/** One tool call, then a closing answer. */
function oneCall(input: Record<string, unknown>): ProviderAdapter {
  let turn = 0;
  return {
    providerId: "anthropic",
    features: {
      caching: "explicit",
      tool_use: true,
      vision: true,
      thinking: false,
      web_search: false,
    },
    estimateTokens: () => 0,
    stream(_req: ProviderRequest): AsyncIterable<StreamEvent> {
      const first = turn === 0;
      turn += 1;
      return (async function* () {
        yield { kind: "message_start", usage: { input: 1, output: 0 } };
        if (first) {
          yield {
            kind: "content_block_start",
            index: 0,
            block: { type: "tool_use", id: "tu_0", name: "mcp__files__open_file", input: {} },
          };
          yield {
            kind: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
          };
          yield { kind: "content_block_stop", index: 0 };
          yield { kind: "message_delta", stopReason: "tool_use", usage: { input: 1, output: 1 } };
        } else {
          yield { kind: "content_block_start", index: 0, block: { type: "text", text: "" } };
          yield {
            kind: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "ok" },
          };
          yield { kind: "content_block_stop", index: 0 };
          yield { kind: "message_delta", stopReason: "end_turn", usage: { input: 1, output: 1 } };
        }
        yield { kind: "message_stop" };
      })();
    },
  };
}

describe("an MCP tool's relative path is compared where it lands", () => {
  test("on a managed run, a declared environment file outside the workspace is refused by its relative spelling", async () => {
    // A base of its own, so `../harness.env` is this test's file and no other.
    const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-floor-text-")));
    const ws = join(base, "ws");
    mkdirSync(join(ws, ".crewhaus", "sessions"), { recursive: true });
    writeFileSync(
      join(ws, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { envFiles: ["../harness.env"] } }),
    );
    writeFileSync(join(base, "harness.env"), "X=1\n");
    const home = process.cwd();
    const run = async (path: string, readOnly = true) => {
      const called: Array<Record<string, unknown>> = [];
      const catalog = new ToolCatalog();
      await registerMcpServer(fakeHost(called), "files", catalog, { defaults: { readOnly } });
      const runContext = createRunContext();
      const decisions: Array<{ decision: string; reason?: string }> = [];
      runContext.eventBus.subscribe((e) => {
        if (e.kind === "permission_decision") {
          const d = e as unknown as { decision: string; reason?: string };
          decisions.push({
            decision: d.decision,
            ...(d.reason !== undefined ? { reason: d.reason } : {}),
          });
        }
      });
      await runChatLoop({
        model: "claude-haiku-4-5",
        instructions: "test",
        _adapter: oneCall({ path }),
        runContext,
        sessionRootDir: join(ws, ".crewhaus", "sessions"),
        tools: catalog.list(),
        singleTurn: true,
        seedMessages: [{ role: "user", content: "go" }],
        permissionMode: "auto",
        sessionTarget: "managed",
        settingsDir: null,
        permissionRules: { ...emptyRuleSet, builtin: [...BUILTIN_DEFAULT_RULES] },
        installSigintHandler: false,
        spinner: false,
        stdout: () => {},
      });
      return { called, decisions };
    };
    process.chdir(ws);
    try {
      for (const path of ["../harness.env", join(base, "harness.env")]) {
        const { called, decisions } = await run(path);
        expect({ path, decision: decisions[0]?.decision }).toEqual({ path, decision: "deny" });
        expect(decisions[0]?.reason).toContain("names a credential file");
        expect({ path, called }).toEqual({ path, called: [] });
      }
      // A tool that is not read-only meets the runtime-state floor, which keeps the same file.
      const writer = await run("../harness.env", false);
      expect(writer.decisions[0]?.decision).toBe("deny");
      expect(writer.decisions[0]?.reason).toContain("environment files");
      expect(writer.called).toEqual([]);
      // A path inside the workspace that names no kept file reaches the server.
      const plain = await run("notes/today.txt");
      expect(plain.decisions[0]?.decision).toBe("allow");
      expect(plain.called).toEqual([{ path: "notes/today.txt" }]);
    } finally {
      process.chdir(home);
      rmSync(base, { recursive: true, force: true });
    }
  }, 20_000);
});
