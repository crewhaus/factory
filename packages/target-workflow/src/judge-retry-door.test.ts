/**
 * A judge-gated step, compiled and RUN: the emitted `agent.ts` beside a
 * `node_modules/@crewhaus/*` link farm, driven in a subprocess against a
 * loopback fake of the Messages API, as a job's process runs it (the input on
 * stdin, `CREWHAUS_INPUT_ORIGIN=api`). The judge fails the first attempt and
 * passes the retry. The first attempt's seed is the job's input, as the
 * runtime took it at the door (`source: "api"`); the retry's seed, which
 * carries the judge's feedback, is the workflow's (`source: "workflow"`).
 */
import { afterAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { IrWorkflowV0 } from "@crewhaus/ir";
import { emitWorkflow } from "./index";

// A compiled bundle boots the whole runtime in a subprocess: far slower than bun's 5 s default.
const RUN_TIMEOUT_MS = 90_000;
const REPO_ROOT = dirname(dirname(dirname(import.meta.dir)));

const IR: IrWorkflowV0 = {
  version: 0,
  name: "gated-report",
  target: "workflow",
  steps: [
    {
      name: "draft",
      instructions: "Write the report.",
      model: "claude-sonnet-4-6",
      tools: [],
      toolConfigs: {},
    },
    {
      name: "gate",
      kind: "judge",
      instructions: "cites at least two sources",
      model: "claude-haiku-4-5",
      tools: [],
      toolConfigs: {},
      judge: {
        criteria: "cites at least two sources",
        threshold: 0.7,
        onFail: "retry_previous",
        maxRetries: 1,
      },
    },
  ],
  mcp_servers: {},
  permissions: { rules: [] },
  compaction: {},
};

const INPUT = "Please write up the quarterly vendor review for the finance team.";
const RATIONALE = "The report should cite the vendor survey and the audit findings.";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const dirs: string[] = [];
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Block =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    };

/** One assistant message as the Messages API streams it. */
function sse(block: Block): string {
  const start =
    block.type === "text"
      ? { type: "text", text: "" }
      : { type: "tool_use", id: block.id, name: block.name, input: {} };
  const delta =
    block.type === "text"
      ? { type: "text_delta", text: block.text }
      : { type: "input_json_delta", partial_json: JSON.stringify(block.input) };
  const events: Array<[string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_fake",
          type: "message",
          role: "assistant",
          model: "fake",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: start }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: {
          stop_reason: block.type === "text" ? "end_turn" : "tool_use",
          stop_sequence: null,
        },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
}

/** The same message, whole, for a call that does not stream. */
function whole(block: Block): string {
  return JSON.stringify({
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "fake",
    content: [block],
    stop_reason: block.type === "text" ? "end_turn" : "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

/** A fake model: a step gets text; the judge scores 1 the first time, then 5. */
function startModel(): { port: number; judged: () => number } {
  let judged = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/messages")) {
        return new Response("", { status: 404 });
      }
      const body = (await req.json()) as {
        readonly stream?: boolean;
        readonly tool_choice?: { readonly name?: string };
      };
      let block: Block;
      if (body.tool_choice?.name === "submit_score") {
        judged += 1;
        const score = judged === 1 ? 1 : 5;
        block = {
          type: "tool_use",
          id: `toolu_${judged}`,
          name: "submit_score",
          input: { score, rationale: RATIONALE, criterion_scores: { criteria: score } },
        };
      } else {
        block = { type: "text", text: "The quarterly vendor review is attached." };
      }
      return body.stream === true
        ? new Response(sse(block), { headers: { "content-type": "text/event-stream" } })
        : new Response(whole(block), { headers: { "content-type": "application/json" } });
    },
  });
  servers.push(server);
  return { port: server.port as number, judged: () => judged };
}

/** A run id in the contract's grammar. */
function runId(): string {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  return `run_${[...randomBytes(26)].map((b) => alphabet[b % 32]).join("")}`;
}

test(
  "a judge's retry of a job's first step is the workflow's seed; the first attempt's is the job's input",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "crewhaus-workflow-retry-door-"));
    dirs.push(root);
    for (const file of emitWorkflow(IR).files) {
      mkdirSync(dirname(join(root, file.path)), { recursive: true });
      writeFileSync(join(root, file.path), file.content);
    }
    const scope = join(root, "node_modules", "@crewhaus");
    mkdirSync(scope, { recursive: true });
    for (const name of readdirSync(join(REPO_ROOT, "packages"))) {
      symlinkSync(join(REPO_ROOT, "packages", name), join(scope, name), "dir");
    }
    const model = startModel();
    const sessions = join(root, "sessions");
    const proc = Bun.spawn({
      cmd: [process.execPath, join(root, "agent.ts")],
      cwd: root,
      stdin: new TextEncoder().encode(INPUT),
      stdout: "pipe",
      stderr: "pipe",
      // An explicit env: the bundle sees only what a job's process is given here.
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: root,
        ANTHROPIC_API_KEY: ["sk", "ant", "e2e", "0".repeat(12)].join("-"),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
        CREWHAUS_NO_REGISTRY: "1",
        CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
        CREWHAUS_SESSION_DIR: sessions,
        CREWHAUS_INPUT_ORIGIN: "api",
        CREWHAUS_RUN_ID: runId(),
        CREWHAUS_EXECUTION_ID: `run_${randomBytes(8).toString("hex")}`,
      },
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`the bundle exited ${code}; stderr:\n${err}\nstdout:\n${out}`);
    // The judge failed the first attempt and passed the retry.
    expect(model.judged()).toBe(2);
    expect(out).toContain("retry 1/1 of step 1/2: draft");
    expect(existsSync(sessions)).toBe(true);
    const said = readdirSync(sessions)
      .filter((f) => f.endsWith(".jsonl"))
      .flatMap((f) => readFileSync(join(sessions, f), "utf8").split("\n"))
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { kind: string; payload: Record<string, unknown> })
      .filter((l) => l.kind === "user_message")
      .map((l) => l.payload);
    expect(said).toHaveLength(2);
    const first = said.find((p) => p["content"] === INPUT);
    expect(first).toEqual({ content: INPUT, source: "api" });
    const retry = said.find((p) => p !== first);
    expect(String(retry?.["content"])).toStartWith(`${INPUT}\n\n[judge feedback — `);
    expect(String(retry?.["content"])).toContain(RATIONALE);
    expect(retry?.["source"]).toBe("workflow");
  },
  RUN_TIMEOUT_MS,
);
