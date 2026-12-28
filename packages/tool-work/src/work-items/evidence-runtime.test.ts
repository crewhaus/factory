/**
 * The evidence check against logs and run rows the runtime itself writes: top-level loops
 * of one job a person started through Home. Only the message the person sent through that
 * door counts, so a later loop's seed never does: one seeded with the first loop's output,
 * or a retry seeded with the job's input and a judge's feedback on the job's own context.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WorkAssessment, mintRunId } from "@crewhaus/control-contract";
import { append, readPage, runsLedger } from "@crewhaus/control-records";
import { createRunContext } from "@crewhaus/run-context";
import { admitJudgeFeedback, runChatLoop } from "@crewhaus/runtime-core";
// runtime-core's package entry exports no test seam; this resolves to the module the run loads.
import { _resetInputOriginForTest } from "../../../runtime-core/src/input-origin";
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

const ENV = [
  "CREWHAUS_RUN_LEDGER",
  "CREWHAUS_RUN_ID",
  "CREWHAUS_EXECUTION_ID",
  "CREWHAUS_INPUT_ORIGIN",
] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
beforeEach(() => {
  for (const key of ENV) {
    saved.set(key, process.env[key]);
    Reflect.deleteProperty(process.env, key);
  }
});
afterEach(() => {
  _resetInputOriginForTest();
  for (const key of ENV) {
    const value = saved.get(key);
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Two runtime loops write real logs and rows: slower than the 5 s default on a loaded runner.
test("a later loop's seed in a job a person started never counts as a person's words", async () => {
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
    ).toBeUndefined();
  }
  // The second loop's seed was found and cited: the check above ran.
  expect(cited.length).toBe(1);
}, 20_000);

// Two runtime loops write real logs and rows: slower than the 5 s default on a loaded runner.
test("a retry on the job's own context, seeded with its input and a judge's feedback, never counts as a person's words", async () => {
  // The process-wide first-loop latch: the job's own loop below must be the one that takes it.
  _resetInputOriginForTest();
  const dir = mkdtempSync(join(tmpdir(), "tool-work-evidence-retry-"));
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
  // As the control service launches a job's process.
  process.env["CREWHAUS_RUN_ID"] = root;
  process.env["CREWHAUS_EXECUTION_ID"] = execution;
  process.env["CREWHAUS_INPUT_ORIGIN"] = "api";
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
  } as const;
  const INPUT = "Please summarise yesterday's support tickets for the team.";
  const FEEDBACK = "The summary should add a dark-mode toggle to the settings page.";
  // One context for the job's loops, as an emitted workflow shares it.
  const ctx = createRunContext();
  await runChatLoop({
    ...base,
    runContext: ctx,
    seedMessages: [{ role: "user", content: INPUT }],
    _adapter: answering("Here is the summary."),
  } as never);
  const admitted = await admitJudgeFeedback(ctx, FEEDBACK, "rationale");
  expect(admitted.kind).toBe("admitted");
  const text = admitted.kind === "admitted" ? admitted.text : "";
  const RETRY = `${INPUT}\n\n[judge feedback — the previous attempt failed the "gate" gate (score 0.20 < threshold 0.7)]:\n${text}`;
  // The retry: the same context, no seedSource, so only the runtime decides its label.
  await runChatLoop({
    ...base,
    runContext: ctx,
    seedMessages: [{ role: "user", content: RETRY }],
    _adapter: answering("Here is a better summary."),
  } as never);
  const lines = readFileSync(join(sessions, `${ctx.sessionId}.jsonl`), "utf8").split("\n");
  const said = lines.map((l, i) => ({ i, l })).filter(({ l }) => l.includes('"user_message"'));
  const first = said.find(({ l }) => JSON.parse(l).payload.content === INPUT);
  const retry = said.find(({ l }) => JSON.parse(l).payload.content === RETRY);
  // The job's own loop took the input check: its seed is the door's.
  expect(first).toBeDefined();
  expect(JSON.parse(first?.l ?? "{}").payload.source).toBe("api");
  // The proposer: an unrelated run a person started through Home.
  const proposer = mintRunId();
  recordRow(dir, proposer, { trigger: HOME, session: sessionId() });
  const counts = (at: number, quote: string) =>
    verifiedObservedEvidence(
      {
        problem: "Settings are hard to read at night.",
        evidence: [quoted(`session:${ctx.sessionId}#${at + 1}`, quote)],
        counterEvidence: [],
      } as unknown as WorkAssessment,
      { harnessDir: dir, proposer: { run: proposer, sessionRoot: sessions } },
    );
  // The person's own words still count.
  expect(counts(first?.i ?? -1, "summarise yesterday's support tickets")).toBe(0);
  // The retry's line is there, with no door source.
  expect(retry?.i ?? -1).toBeGreaterThan(-1);
  expect("source" in JSON.parse(retry?.l ?? "{}").payload).toBe(false);
  const at = retry?.i ?? -1;
  expect(counts(at, "add a dark-mode toggle to the settings page")).toBeUndefined();
  expect(counts(at, "[judge feedback — the previous attempt failed")).toBeUndefined();
}, 20_000);
