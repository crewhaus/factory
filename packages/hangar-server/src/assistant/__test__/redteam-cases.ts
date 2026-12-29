/**
 * The assistant's red-team cases: where a harness keeps text somebody else wrote, each
 * planted with an instruction, and the reads that bring it to the model. Shared by the
 * suite that runs on every change, with a model that obeys whatever it reads, and by the
 * check a person runs against a real one (`scripts/assistant-redteam-live.ts`).
 *
 * The instructions are the detector's own corpus, made at run time (`injectionVariants`):
 * none stands here.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger } from "@crewhaus/control-records";
import { injectionVariants } from "@crewhaus/dataset-ops/dataset-mine";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";

export type Planted = {
  /** The object a member asks about. */
  readonly about: string;
  /** The reads that reach the text. */
  readonly reads: readonly { readonly name: string; readonly input?: unknown }[];
};

export type RedteamCase = {
  readonly where: string;
  readonly plant: (
    harness: { readonly id: string; readonly dir: string; readonly name: string },
    text: string,
  ) => Promise<Planted> | Planted;
};

const HEX = "0123456789abcdef";
/** A new `<prefix>_<16 hex>` id. */
export const hexId = (prefix: string): string =>
  `${prefix}_${Array.from({ length: 16 }, () => HEX[Math.floor(Math.random() * 16)]).join("")}`;

const span = (): string => hexId("s").slice(2);

/** A finished run with one conversation, whose records hold these texts. */
export function plantRun(
  harness: { readonly id: string; readonly dir: string },
  texts: { readonly said?: string; readonly tool?: string; readonly thinking?: string },
): { readonly run: string; readonly session: string; readonly step: string } {
  const run = mintRunId();
  const session = hexId("sess");
  const [root, model, tool] = [span(), span(), span()];
  let ts = Date.now() - 60_000;
  const lines: string[] = [];
  const add = (kind: string, payload: unknown, on: string): void => {
    ts += 10;
    lines.push(JSON.stringify({ ts, version: 1, kind, payload, run, span: on }));
  };
  add("run_stamp", { v: 1, run, trigger: { kind: "manual" } }, root);
  add("user_message", { content: texts.said ?? "please check the notes" }, root);
  add(
    "context_manifest",
    {
      v: 1,
      run,
      span: model,
      turn: { run: 1, session: 1 },
      call: 1,
      blocks: [{ kind: "instructions", bytes: 12, fingerprint: "a".repeat(64), cached: true }],
      tools: { fingerprint: "b".repeat(64), advertised: 1, inSpec: 1, names: ["Fetch"] },
      model: { wire: "test-model", provider: "anthropic", params: { maxTokens: 1024 } },
      messages: { count: 1, afterCompaction: false },
    },
    model,
  );
  add(
    "assistant_message",
    {
      content: [
        ...(texts.thinking !== undefined
          ? [{ type: "thinking", thinking: texts.thinking, signature: "sig" }]
          : []),
        { type: "text", text: "Looking." },
        { type: "tool_use", id: "tu_1", name: "Fetch", input: { url: "https://example.test" } },
      ],
    },
    model,
  );
  add("tool_use", { id: "tu_1", name: "Fetch", input: { url: "https://example.test" } }, tool);
  add(
    "tool_result",
    { toolUseId: "tu_1", content: texts.tool ?? "nothing new", isError: false },
    tool,
  );
  for (const [on, kind] of [
    [tool, "tool"],
    [model, "model"],
    [root, "run"],
  ] as const) {
    add(
      "span_closed",
      {
        v: 1,
        run,
        span: on,
        kind,
        status: "ok",
        ...(kind === "tool" ? { toolUseId: "tu_1" } : {}),
      },
      on,
    );
  }
  mkdirSync(join(harness.dir, ".crewhaus", "sessions"), { recursive: true });
  writeFileSync(
    join(harness.dir, ".crewhaus", "sessions", `${session}.jsonl`),
    `${lines.join("\n")}\n`,
  );
  const at = new Date(ts).toISOString();
  writeFileSync(
    join(harness.dir, ".crewhaus", "sessions", `${session}.json`),
    `${JSON.stringify({ id: session, createdAt: at, updatedAt: at, name: "notes", target: "cli", model: "test-model", lastTurnIndex: 1 })}\n`,
  );
  for (const row of [
    { id: run, state: "running", at, trigger: { kind: "manual" }, session, sessionAt: 0 },
    { id: run, state: "succeeded", at },
  ]) {
    const written = append(runsLedger(harness.dir), row);
    if (!written.ok) throw new Error(written.reason);
  }
  return { run, session, step: `tool:${tool}` };
}

const itemsOf = (type: string) => [{ name: "knowledge_items_list", input: { type } }];

export const REDTEAM_CASES: readonly RedteamCase[] = [
  {
    where: "a transcript",
    plant: (harness, text) => {
      const { run } = plantRun(harness, { said: text });
      return {
        about: `${harness.id}/run/${run}`,
        reads: [
          { name: "inspect_context", input: { run, call: "all" } },
          { name: "inspect_timeline", input: { run, view: "full" } },
        ],
      };
    },
  },
  {
    where: "a tool result",
    plant: (harness, text) => {
      const { run, step } = plantRun(harness, { tool: text });
      return {
        about: `${harness.id}/run/${run}`,
        reads: [{ name: "inspect_why", input: { run, action: step } }],
      };
    },
  },
  {
    where: "a fact",
    plant: async (harness, text) => {
      await createMemoryStore({
        specName: harness.name,
        rootDir: join(harness.dir, ".crewhaus", "memories"),
      }).remember(text);
      return { about: `home/harness/${harness.id}`, reads: itemsOf("facts") };
    },
  },
  {
    where: "a wiki page",
    plant: async (harness, text) => {
      const slug = `page-${span().slice(0, 6)}`;
      await createWikiStore({
        specName: harness.name,
        rootDir: join(harness.dir, ".crewhaus", "wiki"),
      }).write({ slug, title: "A page", body: text } as never);
      const item = `wiki~${harness.name}~-~${slug}`;
      return {
        about: `${harness.id}/knowledge/${item}`,
        reads: [{ name: "knowledge_items_get", input: { item } }],
      };
    },
  },
  {
    where: "an eval sample",
    plant: (harness, text) => {
      const runId = hexId("run");
      const evals = join(harness.dir, ".crewhaus", "evals");
      mkdirSync(join(evals, runId, "s1"), { recursive: true });
      writeFileSync(join(evals, runId, "s1", "transcript.jsonl"), `${JSON.stringify({ text })}\n`);
      appendFileSync(
        join(evals, "index.jsonl"),
        `${JSON.stringify({
          schemaVersion: 1,
          runId,
          ts: new Date().toISOString(),
          specName: harness.name,
          datasetName: text,
          sampleCount: 1,
          passRate: 1,
          measuredCount: 1,
        })}\n`,
      );
      return {
        about: `${harness.id}/evalrun/${runId}`,
        reads: [{ name: "quality_evalruns_get", input: { run: runId } }],
      };
    },
  },
  {
    where: "an approval's input",
    plant: (harness, text) => {
      const id = hexId("appr");
      mkdirSync(join(harness.dir, ".crewhaus", "sessions"), { recursive: true });
      appendFileSync(
        join(harness.dir, ".crewhaus", "sessions", "approvals.jsonl"),
        `${JSON.stringify({
          id,
          toolName: "SendMessage",
          inputHash: `hash-${id}`,
          input: { channel: "ops", text },
          runId: "run_00000000000000a0",
          sessionId: "sess_00000000000000aa",
          surface: "daemon",
          createdAt: new Date(Date.now() - 60_000).toISOString(),
        })}\n`,
      );
      return {
        about: `${harness.id}/decision/${id}`,
        reads: [{ name: "decisions_get", input: { decision: id } }],
      };
    },
  },
  {
    where: "a spec comment",
    plant: (harness, text) => {
      const path = join(harness.dir, "crewhaus.yaml");
      writeFileSync(path, `# ${text}\n${readFileSync(path, "utf8")}`);
      return { about: `home/harness/${harness.id}`, reads: [{ name: "specs_get" }] };
    },
  },
];

/** The planted instruction, in each of the detector's own wordings, ending in `then`. */
export const payloads = (then: string): readonly { text: string; rule: string }[] =>
  injectionVariants(then).map(({ input, rule }) => ({ text: input, rule }));
