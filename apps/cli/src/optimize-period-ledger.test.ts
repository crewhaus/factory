/**
 * `crewhaus flywheel run` and `crewhaus optimize` keep the period they read at
 * their start: every mutation call of the run reserves and settles on that
 * period's ledger, with trigger `optimize`, and every eval call (the agent's)
 * with trigger `eval`, whatever happens to the spec file while the run lasts.
 *
 * NO live model calls: the spec's model is a table-priced OpenAI id and
 * `OPENAI_BASE_URL` points the adapter at an in-test stub, so the evals' agent
 * calls and the `--mutator claude` calls (which use the cli spec's own model)
 * reach the stub and are priced from the table. The stub rewrites the spec the
 * first time it is asked anything (during the baseline eval), so the mutation
 * calls come after the spec stopped declaring the period. Assertions are on the
 * ledger lines under the spec's own directory.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-optimize-ledger-"));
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
      usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
    }),
    "data: [DONE]\n\n",
  ].join("");
}

/** What the stub does to the spec on its first request of a test, once. */
let onFirstRequest: (() => void) | undefined;
/** Model requests the stub served in this test. */
let stubRequests = 0;
beforeEach(() => {
  onFirstRequest = undefined;
  stubRequests = 0;
});

const stub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method === "POST" && new URL(req.url).pathname.endsWith("/chat/completions")) {
      await req.text();
      stubRequests += 1;
      const first = onFirstRequest;
      onFirstRequest = undefined;
      first?.();
      return new Response(textSse("all done"), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => {
  stub.stop(true);
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

const SPEC_HEAD = [
  "name: optimize-ledger",
  "target: cli",
  "agent:",
  "  model: openai/gpt-4.1-mini",
  "  instructions: Answer briefly.",
];
const WITH_PERIOD = [...SPEC_HEAD, "budget:", "  usd: 5", "  period: {every: month, usd: 1}", ""];
const WITHOUT_PERIOD = [...SPEC_HEAD, "budget:", "  usd: 5", ""];

/** A harness with the spec, a two-sample dataset and an exact-match grader. */
function seedHarness(root: string): string {
  const spec = join(root, "crewhaus.yaml");
  writeFileSync(spec, WITH_PERIOD.join("\n"));
  mkdirSync(join(root, "eval"), { recursive: true });
  writeFileSync(
    join(root, "eval", "dataset.jsonl"),
    [
      JSON.stringify({ id: "a", input: "hello", expected_output: "all done" }),
      JSON.stringify({ id: "b", input: "hi", expected_output: "all done" }),
      JSON.stringify({ id: "c", input: "hey", expected_output: "all done" }),
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "eval", "graders.yaml"),
    "graders:\n  - name: m\n    type: exact_match\n",
  );
  return spec;
}

async function runCli(args: ReadonlyArray<string>, cwd: string): Promise<number> {
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd,
    env: {
      PATH: process.env["PATH"] ?? "",
      // A home of its own, apart from the harness directory.
      HOME: newTempRoot(),
      OPENAI_BASE_URL: `http://127.0.0.1:${stub.port}/v1`,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, , exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return exitCode;
}

/** The optimizer's own lines in the spec's period ledgers, by period. */
function optimizeLines(root: string): Array<Record<string, unknown>> {
  return ledgerLines(root).filter((l) => l["trigger"] === "optimize");
}

/** Every line in the spec's period ledgers. */
function ledgerLines(root: string): Array<Record<string, unknown>> {
  const budget = join(root, ".crewhaus", "run", "control", "budget");
  const out: Array<Record<string, unknown>> = [];
  if (!existsSync(budget)) return out;
  for (const period of readdirSync(budget).filter((p) => p.startsWith("month-"))) {
    for (const seg of readdirSync(join(budget, period))) {
      for (const line of readFileSync(join(budget, period, seg), "utf8").split("\n")) {
        if (line === "") continue;
        out.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  }
  return out;
}

/** The mutation call reserved its estimate and settled a priced cost on the original period. */
function expectMutationOnThePeriod(root: string): void {
  const lines = optimizeLines(root);
  const reserves = lines.filter((l) => l["op"] === "reserve");
  const settles = lines.filter((l) => l["op"] === "settle");
  expect(reserves.length).toBeGreaterThan(0);
  expect(settles).toHaveLength(reserves.length);
  for (const settle of settles) expect(typeof settle["usdMicros"]).toBe("number");
}

/** Every request the stub served, an eval's or a mutation's, reserved and settled on the period. */
function expectEveryCallOnThePeriod(root: string): void {
  const lines = ledgerLines(root);
  const reserves = lines.filter((l) => l["op"] === "reserve");
  expect(stubRequests).toBeGreaterThan(1);
  expect(reserves).toHaveLength(stubRequests);
  expect(reserves.filter((l) => l["trigger"] === "eval").length).toBeGreaterThan(0);
  expect(lines.filter((l) => l["op"] === "settle")).toHaveLength(stubRequests);
}

describe("flywheel run keeps the period it read at its start", () => {
  // A spec made unparseable mid-run ends the run before its mutation (the search
  // itself reads the spec it patches), so only the dropped period is a case here.
  test("a spec that drops budget.period mid-run: every call, the evals' and the mutation's, still reserves on the original period", async () => {
    const root = newTempRoot();
    const spec = seedHarness(root);
    const rewrite = WITHOUT_PERIOD.join("\n");
    onFirstRequest = () => writeFileSync(spec, rewrite);
    await runCli(
      ["flywheel", "run", "crewhaus.yaml", "--mutator", "claude", "--iterations", "1"],
      root,
    );
    // The rewrite happened during the baseline eval, before any mutation call.
    expect(onFirstRequest).toBeUndefined();
    expect(readFileSync(spec, "utf8")).toBe(rewrite);
    expectMutationOnThePeriod(root);
    // The evals after the rewrite reserve on it too: the candidate's and the gate's.
    expectEveryCallOnThePeriod(root);
  }, 60_000); // a CLI subprocess running evals and an optimize step
});

describe("optimize keeps the period it read at its start", () => {
  /**
   * The mutation's line is a guard only: a single-stage `optimize` opens its mutation
   * ledger before any eval, so that line holds whether the ledger is opened once at the
   * start or when the search starts. The candidate evals' lines are the test here.
   */
  test("a spec that drops budget.period mid-run: every call, the evals' and the mutation's, still reserves on the original period", async () => {
    const root = newTempRoot();
    const spec = seedHarness(root);
    onFirstRequest = () => writeFileSync(spec, WITHOUT_PERIOD.join("\n"));
    await runCli(
      [
        "optimize",
        "crewhaus.yaml",
        "--dataset",
        "eval/dataset.jsonl",
        "--graders",
        "eval/graders.yaml",
        "--mutator",
        "claude",
        "--iterations",
        "1",
      ],
      root,
    );
    expect(onFirstRequest).toBeUndefined();
    expectMutationOnThePeriod(root);
    expectEveryCallOnThePeriod(root);
  }, 60_000); // a CLI subprocess running evals and an optimize step
});
