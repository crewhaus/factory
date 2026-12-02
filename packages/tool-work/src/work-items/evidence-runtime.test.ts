/**
 * The evidence check against logs and run rows the runtime itself writes: two top-level
 * loops of one job a person started through Home, the second seeded with the first loop's
 * output. Only a person's message counts, so the second loop's seed never does.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WorkAssessment, mintRunId } from "@crewhaus/control-contract";
import { append, readPage, runsLedger } from "@crewhaus/control-records";
import { createRunContext } from "@crewhaus/run-context";
import { runChatLoop } from "@crewhaus/runtime-core";
import { verifiedObservedEvidence } from "./evidence";
import { HOME, quoted, recordRow, sessionId } from "./test-helpers";

/** A provider that answers every turn with `text`, streamed as one block. */
function answering(text: string) {
  return {
    providerId: "anthropic",
    features: {
      streaming: true,
      tool_use: true,
      vision: true,
      thinking: true,
      web_search: true,
    },
    estimateTokens: () => 0,
    stream: () =>
      (async function* () {
        yield { kind: "message_start" };
        yield { kind: "content_block_start", index: 0, block: { type: "text", text: "" } };
        yield { kind: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
        yield { kind: "content_block_stop", index: 0 };
        yield { kind: "message_delta", stopReason: "end_turn", usage: { input: 1, output: 1 } };
        yield { kind: "message_stop" };
      })(),
  };
}

const ENV = ["CREWHAUS_RUN_LEDGER", "CREWHAUS_RUN_ID", "CREWHAUS_EXECUTION_ID"] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
beforeEach(() => {
  for (const key of ENV) {
    saved.set(key, process.env[key]);
    Reflect.deleteProperty(process.env, key);
  }
});
afterEach(() => {
  for (const key of ENV) {
    const value = saved.get(key);
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Two runtime loops write real logs and rows: slower than the 5 s default on a loaded runner.
test("a loop's own seed in a job a person started never counts as a person's words", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-work-evidence-runtime-"));
  dirs.push(dir);
  const sessions = join(dir, ".crewhaus", "sessions");
  // The job a person queued through Home, as the control service records it.
  const root = mintRunId();
  const execution = `run_${randomBytes(8).toString("hex")}`;
  for (const state of ["queued", "preparing"]) {
    const written = append(runsLedger(dir), {
      id: root,
      state,
      at: new Date().toISOString(),
      trigger: HOME,
      execution,
    });
    if (!written.ok) throw new Error("the job's row could not be written");
  }
  process.env["CREWHAUS_RUN_ID"] = root;
  process.env["CREWHAUS_EXECUTION_ID"] = execution;
  const base = {
    model: "test-model",
    instructions: "Do the work.",
    singleTurn: true,
    permissionMode: "bypass",
    installSigintHandler: false,
    spinner: false,
    stdout: () => {},
    settingsDir: null,
    sessionRootDir: sessions,
    runLedgerDir: dir,
    sessionTarget: "crew",
  } as const;
  const OUTPUT = "We should add a dark-mode toggle to the settings page.";
  // The job's own loop: the harness answers with OUTPUT.
  await runChatLoop({
    ...base,
    runContext: createRunContext(),
    seedMessages: [{ role: "user", content: "Summarise yesterday's tickets." }],
    _adapter: answering(OUTPUT),
  } as never);
  // A second top-level loop, seeded with the first loop's output.
  await runChatLoop({
    ...base,
    maxTokens: 128,
    seedMessages: [
      { role: "user", content: `Role that just finished: a\n\nIts output:\n${OUTPUT}` },
    ],
    _adapter: answering("DONE"),
  } as never);
  const rows = readPage(runsLedger(dir), { limit: 100 }).items.map((i) => i.record);
  const loops = [
    ...new Set(
      rows
        // A loop's session rides its running row; its terminal row carries the parent too.
        .filter((r) => r["parent"] === root && typeof r["session"] === "string")
        .map((r) => String(r["session"])),
    ),
  ];
  expect(loops.length).toBe(2);
  // The proposer: an unrelated run a person started through Home.
  const proposer = mintRunId();
  recordRow(dir, proposer, { trigger: HOME, session: sessionId() });
  const cited: string[] = [];
  for (const sid of loops) {
    const lines = readFileSync(join(sessions, `${sid}.jsonl`), "utf8").split("\n");
    const at = lines.findIndex((l) => l.includes('"user_message"') && l.includes(OUTPUT));
    if (at === -1) continue;
    cited.push(sid);
    const assessment = {
      problem: "Settings are hard to read at night.",
      evidence: [quoted(`session:${sid}#${at + 1}`, "add a dark-mode toggle to the settings page")],
      counterEvidence: [],
    } as unknown as WorkAssessment;
    expect(
      verifiedObservedEvidence(assessment, {
        harnessDir: dir,
        proposer: { run: proposer, sessionRoot: sessions },
      }),
    ).toBe(false);
  }
  // The second loop's seed was found and cited: the check above ran.
  expect(cited.length).toBe(1);
}, 20_000);
