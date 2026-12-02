/**
 * Every surface that runs a spec's agent reserves on the spec's budget: a call
 * `crewhaus serve --mcp` serves and the turn `crewhaus run <browser spec>` runs
 * each reserve on `budget.usd` and on `budget.period`, in the period ledger under
 * the spec's own directory, and a used-up period refuses the call before any model
 * request. A browser run's FindElement grounding calls reserve there too. A spec
 * without `budget` writes nothing under `budget/`.
 *
 * NO live model calls: the spec's model is `local/<m>@<url>` (the OpenAI-compatible
 * adapter) pointed at an in-test stub that counts its requests. The model carries a
 * declared price, so its calls are priced and reserve on the ledger (an unpriced
 * call holds nothing). The browser run uses a virtual `playwright` module
 * (fake-playwright-preload.ts), so no chromium is needed. Assertions are on exit
 * codes, MCP answers, request counts and on-disk ledger lines.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBudgetLedger } from "@crewhaus/control-records/budget";

const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");
const BUDGET_EXIT = 33;

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-budget-surfaces-"));
  TMP_ROOTS.push(dir);
  return dir;
}

function sseChunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/** One streamed plain-text assistant turn. */
function textSse(text: string): string {
  const base = { id: "chatcmpl-stub", object: "chat.completion.chunk", created: 1, model: "stub" };
  return [
    sseChunk({
      ...base,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    }),
    sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    sseChunk({
      ...base,
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }),
    "data: [DONE]\n\n",
  ].join("");
}

/** One streamed assistant turn that calls FindElement. */
function findElementSse(): string {
  const base = { id: "chatcmpl-stub", object: "chat.completion.chunk", created: 1, model: "stub" };
  return [
    sseChunk({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_find",
                type: "function",
                function: { name: "FindElement", arguments: '{"description":"the Submit button"}' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
    sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
    sseChunk({
      ...base,
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }),
    "data: [DONE]\n\n",
  ].join("");
}

let requests = 0;
/** Requests that were grounding calls (FindElement's vision request). */
let groundingRequests = 0;
/** When set, the agent's first request answers with a FindElement call. */
let callFindElement = false;
beforeEach(() => {
  requests = 0;
  groundingRequests = 0;
  callFindElement = false;
});

const stub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method === "POST" && new URL(req.url).pathname.endsWith("/chat/completions")) {
      requests += 1;
      const body = await req.text();
      const sse = { headers: { "content-type": "text/event-stream" } };
      if (body.includes("vision-grounding assistant")) {
        groundingRequests += 1;
        return new Response(
          textSse('```json\n{"bbox":{"x":1,"y":2,"width":3,"height":4},"confidence":"high"}\n```'),
          sse,
        );
      }
      if (callFindElement) {
        callFindElement = false;
        return new Response(findElementSse(), sse);
      }
      return new Response(textSse("all done"), sse);
    }
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => {
  stub.stop(true);
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

const STUB_MODEL = `local/stub@http://127.0.0.1:${stub.port}/v1`;
/** The spec's period: $1 a month. */
const PERIOD = { every: "month" as const, usdMicros: 1_000_000 };

/** A spec of `target` on the priced stub model, with `budget` lines (none: no budget). */
function seedSpec(root: string, target: "cli" | "browser", budget: readonly string[]): void {
  writeFileSync(
    join(root, "crewhaus.yaml"),
    [
      `name: budget-${target}`,
      `target: ${target}`,
      "models:",
      `  stub: {model: "${STUB_MODEL}", price: {input_per_1m: 1, output_per_1m: 1}}`,
      "agent:",
      "  model: $stub",
      "  instructions: Answer briefly.",
      ...budget,
      "",
    ].join("\n"),
  );
}

const WITH_PERIOD = ["budget:", "  usd: 5", "  period: {every: month, usd: 1}"];

/** The period, already used up by earlier spend. */
async function fillPeriod(root: string): Promise<void> {
  await openBudgetLedger(root, PERIOD).settle({ id: "earlier", usdMicros: PERIOD.usdMicros });
}

const budgetDir = (root: string): string => join(root, ".crewhaus", "run", "control", "budget");

/** Every line of the spec's period ledgers. */
function ledgerLines(root: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (!existsSync(budgetDir(root))) return out;
  for (const period of readdirSync(budgetDir(root)).filter((p) => p.startsWith("month-"))) {
    for (const seg of readdirSync(join(budgetDir(root), period))) {
      for (const line of readFileSync(join(budgetDir(root), period, seg), "utf8").split("\n")) {
        if (line !== "") out.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  }
  return out;
}

/** One stdio MCP session against `serve --mcp`: the first projected tool, called once. */
async function serveCall(root: string): Promise<Record<string, unknown> | undefined> {
  const proc = Bun.spawn([process.execPath, CLI_PATH, "serve", "--mcp", "crewhaus.yaml"], {
    cwd: root,
    env: { PATH: process.env["PATH"] ?? "" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const rpc = (o: unknown): void => {
    proc.stdin?.write(`${JSON.stringify(o)}\n`);
    proc.stdin?.flush?.();
  };
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  /** Read line-delimited JSON until `match` accepts one, or the stream ends. */
  async function until(
    match: (msg: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown> | undefined> {
    for (;;) {
      const idx = buffered.indexOf("\n");
      if (idx !== -1) {
        const line = buffered.slice(0, idx);
        buffered = buffered.slice(idx + 1);
        if (line.trim() !== "") {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (match(msg)) return msg;
          } catch {
            // non-JSON chatter on stdout — skip
          }
        }
        continue;
      }
      const chunk = await reader.read();
      if (chunk.done === true || chunk.value === undefined) return undefined;
      buffered += decoder.decode(chunk.value, { stream: true });
    }
  }
  try {
    rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listMsg = await until((m) => m["id"] === 2);
    const tools = (listMsg?.["result"] as { tools?: Array<{ name: string }> } | undefined)?.tools;
    const toolName = tools?.[0]?.name ?? "";
    rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: toolName, arguments: { message: "say hello" } },
    });
    return await until((m) => m["id"] === 3);
  } finally {
    await reader.cancel().catch(() => {});
    proc.kill();
    await proc.exited;
  }
}

/** `crewhaus run` of the browser spec in `root`, with a faked playwright. */
async function runBrowser(root: string): Promise<number> {
  const proc = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(SRC_DIR, "fake-playwright-preload.ts"),
      CLI_PATH,
      "run",
      "crewhaus.yaml",
      "--prompt",
      "say hello",
    ],
    {
      cwd: root,
      env: { PATH: process.env["PATH"] ?? "" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [, , exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return exitCode;
}

/** The tool answer's text content, joined. */
function answerText(msg: Record<string, unknown> | undefined): string {
  const result = msg?.["result"] as { content?: Array<{ text?: string }> } | undefined;
  return (result?.content ?? []).map((c) => c.text ?? "").join("\n");
}

describe("crewhaus serve --mcp under the spec's budget", () => {
  test("a used-up period refuses a served call before any model request", async () => {
    const root = newTempRoot();
    seedSpec(root, "cli", WITH_PERIOD);
    await fillPeriod(root);
    const answer = await serveCall(root);
    expect(answer).toBeDefined();
    expect((answer?.["result"] as { isError?: boolean } | undefined)?.isError).toBe(true);
    expect(answerText(answer)).toContain("budget for this period is used up");
    expect(requests).toBe(0);
  }, 60_000); // a CLI subprocess that boots the MCP server

  test("with room in the period, a served call answers and reserves and settles there", async () => {
    const root = newTempRoot();
    seedSpec(root, "cli", WITH_PERIOD);
    const answer = await serveCall(root);
    expect((answer?.["result"] as { isError?: boolean } | undefined)?.isError).not.toBe(true);
    expect(answerText(answer)).toContain("all done");
    expect(requests).toBe(1);
    const lines = ledgerLines(root);
    expect(lines.filter((l) => l["op"] === "reserve")).toHaveLength(1);
    expect(lines.filter((l) => l["op"] === "settle")).toHaveLength(1);
  }, 60_000); // a CLI subprocess that boots the MCP server

  test("a spec without budget writes nothing under budget/", async () => {
    const root = newTempRoot();
    seedSpec(root, "cli", []);
    const answer = await serveCall(root);
    expect(answerText(answer)).toContain("all done");
    expect(existsSync(budgetDir(root))).toBe(false);
  }, 60_000); // a CLI subprocess that boots the MCP server
});

describe("crewhaus run <browser spec> under the spec's budget", () => {
  test("a used-up period refuses the turn with exit 33 before any model request", async () => {
    const root = newTempRoot();
    seedSpec(root, "browser", WITH_PERIOD);
    await fillPeriod(root);
    expect(await runBrowser(root)).toBe(BUDGET_EXIT);
    expect(requests).toBe(0);
  }, 60_000); // a CLI subprocess with a faked browser

  test("with room in the period, the turn runs and reserves and settles there", async () => {
    const root = newTempRoot();
    seedSpec(root, "browser", WITH_PERIOD);
    expect(await runBrowser(root)).toBe(0);
    expect(requests).toBe(1);
    const lines = ledgerLines(root);
    expect(lines.filter((l) => l["op"] === "reserve")).toHaveLength(1);
    expect(lines.filter((l) => l["op"] === "settle")).toHaveLength(1);
  }, 60_000); // a CLI subprocess with a faked browser

  test("a FindElement grounding call reserves and settles on the period too", async () => {
    const root = newTempRoot();
    seedSpec(root, "browser", [
      ...WITH_PERIOD,
      "permissions:",
      "  rules:",
      "    - type: alwaysAllow",
      "      pattern: FindElement",
    ]);
    callFindElement = true;
    expect(await runBrowser(root)).toBe(0);
    // The agent's call to FindElement, the grounding call, and the agent's answer.
    expect(groundingRequests).toBe(1);
    expect(requests).toBe(3);
    const lines = ledgerLines(root);
    const reserves = lines.filter((l) => l["op"] === "reserve");
    expect(reserves).toHaveLength(3);
    expect(lines.filter((l) => l["op"] === "settle")).toHaveLength(3);
    expect(reserves.filter((l) => String(l["id"]).startsWith("rsv_grounding_"))).toHaveLength(1);
  }, 60_000); // a CLI subprocess with a faked browser

  test("a spec without budget writes nothing under budget/", async () => {
    const root = newTempRoot();
    seedSpec(root, "browser", []);
    expect(await runBrowser(root)).toBe(0);
    expect(existsSync(budgetDir(root))).toBe(false);
  }, 60_000); // a CLI subprocess with a faked browser
});
