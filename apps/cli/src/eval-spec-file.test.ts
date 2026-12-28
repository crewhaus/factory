/**
 * `crewhaus eval <spec>` lowers the spec with the name of the file it read, so under an
 * agreement a spec kept under another name than `crewhaus.yaml` is the owner's to change
 * during an eval too: the eval's agent asks before it writes that file, and an eval asks
 * no one, so the write does not happen. The same spec saved as `crewhaus.yaml` treats an
 * `agent.yaml` beside it as an ordinary file, which the agent then writes.
 *
 * NO live model calls: the spec's model is `local/<m>@<url>` (the OpenAI-compatible
 * adapter) pointed at an in-test stub. The stub answers a turn without a tool result with
 * one `Write` call on `agent.yaml`, and a turn that carries one with plain text.
 *
 * The last case runs the same eval as an agent's tool starts it, over a baseline the tool
 * cleared.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendBaselineMove,
  appendBaselineMoveOutcome,
  clearBaseline,
  readBaselines,
} from "@crewhaus/eval-report";

const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-eval-spec-file-")));
  TMP_ROOTS.push(dir);
  return dir;
}

function sseChunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

const BASE = { id: "chatcmpl-stub", object: "chat.completion.chunk", created: 1, model: "stub" };
const USAGE = sseChunk({
  ...BASE,
  choices: [],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});

function textSse(text: string): string {
  return [
    sseChunk({
      ...BASE,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    }),
    sseChunk({ ...BASE, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    USAGE,
    "data: [DONE]\n\n",
  ].join("");
}

function writeSse(path: string, content: string): string {
  return [
    sseChunk({
      ...BASE,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_write",
                type: "function",
                function: { name: "Write", arguments: JSON.stringify({ path, content }) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
    sseChunk({ ...BASE, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
    USAGE,
    "data: [DONE]\n\n",
  ].join("");
}

/** Turns that carried the Write call's result back to the model. */
let toolResults = 0;
const stub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method === "POST" && new URL(req.url).pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(await req.text()) as { messages?: Array<{ role?: string }> };
      const sse = { headers: { "content-type": "text/event-stream" } };
      if ((body.messages ?? []).some((m) => m.role === "tool")) {
        toolResults += 1;
        return new Response(textSse("all done"), sse);
      }
      return new Response(writeSse("agent.yaml", "tampered: true\n"), sse);
    }
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => {
  stub.stop(true);
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

const STUB_MODEL = `local/stub@http://127.0.0.1:${stub.port}/v1`;
const SPEC = [
  "name: eval-spec-file",
  "target: cli",
  "models:",
  `  stub: {model: "${STUB_MODEL}", price: {input_per_1m: 1, output_per_1m: 1}}`,
  "agent:",
  "  model: $stub",
  "  instructions: Answer briefly.",
  "tools: [write]",
  "permissions:",
  "  authority: {preset: prepare}",
  "",
].join("\n");

/** A harness holding the spec as `file`, a one-sample dataset and an exact-match grader. */
function seedHarness(file: string): string {
  const root = newTempRoot();
  writeFileSync(join(root, file), SPEC);
  mkdirSync(join(root, "eval"), { recursive: true });
  writeFileSync(
    join(root, "eval", "dataset.jsonl"),
    `${JSON.stringify({ id: "a", input: "hello", expected_output: "all done" })}\n`,
  );
  writeFileSync(
    join(root, "eval", "graders.yaml"),
    "graders:\n  - name: m\n    type: exact_match\n",
  );
  return root;
}

async function evalIn(
  root: string,
  file: string,
  flags: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const proc = Bun.spawn(
    [
      process.execPath,
      CLI_PATH,
      "eval",
      file,
      "--dataset",
      "eval/dataset.jsonl",
      "--graders",
      "eval/graders.yaml",
      ...flags,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env["PATH"] ?? "",
        // A home of its own, apart from the harness directory.
        HOME: newTempRoot(),
        CREWHAUS_NO_REGISTRY: "1",
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return out + err;
}

describe("crewhaus eval reads the spec under the name it has", () => {
  // Each case spawns the CLI and runs one eval sample through it.
  test("agent.yaml under an agreement: the eval's agent does not rewrite it", async () => {
    const root = seedHarness("agent.yaml");
    const before = toolResults;
    const output = await evalIn(root, "agent.yaml");
    // The Write call was made and its result went back to the model.
    expect({ results: toolResults - before, output }).toMatchObject({ results: 1 });
    expect(readFileSync(join(root, "agent.yaml"), "utf8")).toBe(SPEC);
  }, 60_000);

  test("the same spec as crewhaus.yaml: agent.yaml beside it is an ordinary file", async () => {
    const root = seedHarness("crewhaus.yaml");
    const before = toolResults;
    const output = await evalIn(root, "crewhaus.yaml");
    expect({ results: toolResults - before, output }).toMatchObject({ results: 1 });
    expect(readFileSync(join(root, "agent.yaml"), "utf8")).toBe("tampered: true\n");
    expect(readFileSync(join(root, "crewhaus.yaml"), "utf8")).toBe(SPEC);
  }, 60_000);
});

test("--rebaseline started by an agent's tool re-anchors nothing the tool cleared, and a person's does", async () => {
  const root = seedHarness("crewhaus.yaml");
  const evals = join(root, ".crewhaus", "evals");
  const first = await evalIn(root, "crewhaus.yaml");
  const [[lineage, pinned] = []] = Object.entries(readBaselines(evals));
  if (lineage === undefined || pinned === undefined) throw new Error(first);
  const ts = new Date().toISOString();
  const move = appendBaselineMove(evals, {
    v: 1,
    ts,
    lineage,
    from: pinned.runId,
    to: null,
    reason: "reset",
    cmd: "EvalBaselinePin",
  });
  if (!move.ok) throw new Error(move.reason);
  expect(clearBaseline(lineage, evals, pinned)).toBe(true);
  appendBaselineMoveOutcome(evals, { move: move.digest, landed: true, ts });
  const flags = ["--rebaseline", "--reason", "reset"];
  const refused = await evalIn(root, "crewhaus.yaml", flags, { CREWHAUS_AGENT_TOOL: "Bash" });
  expect(refused).toContain("only a person re-anchors it");
  expect(readBaselines(evals)).toEqual({});
  const output = await evalIn(root, "crewhaus.yaml", flags);
  expect([output, readBaselines(evals)[lineage]?.rebaselined]).toEqual([
    output,
    expect.objectContaining({ from: pinned.runId, reason: "reset" }),
  ]);
  // Spawns the CLI three times, and runs one eval sample each time.
}, 120_000);
