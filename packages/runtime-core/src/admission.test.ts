/**
 * Admission at loop start: in a process that serves a control plane (an intake root is
 * registered), a loop starts new work only while the operator record lets it. A refused
 * loop records nothing: no run row, no session log and no model call.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import { effectiveDecisionState } from "@crewhaus/control-contract";
import {
  type IntakeVerdict,
  refreshOperatorRecord,
  registerIntakeRoot,
  unregisterIntakeRoot,
} from "@crewhaus/control-records";
import { EXIT_CODES, RunFailedError, isRunFailedError } from "@crewhaus/errors";
import type { LogFields, Logger } from "@crewhaus/logging";
import { createRunContext, retainRun, runWithScope } from "@crewhaus/run-context";
import { foldReadOnly, generateApprovalId } from "@crewhaus/session-store";
import { admitLoop, loopAdmission } from "./admission";
import { type RunChatLoopOptions, runChatLoop } from "./index";

const FEATURES = {
  caching: "explicit",
  tool_use: true,
  vision: true,
  thinking: true,
  web_search: true,
} as const;

const PAUSED_TEXT = "Paused by its operator; this message was not processed.";
const DISABLED_TEXT = "Disabled by its operator; this message was not processed.";

/** A model that answers "done" and counts its calls. */
function countingAdapter(): { adapter: ProviderAdapter; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    adapter: {
      providerId: "anthropic",
      features: FEATURES,
      estimateTokens: () => 0,
      stream: () => {
        calls += 1;
        return (async function* () {
          yield { kind: "message_start" } as const;
          yield {
            kind: "content_block_start",
            index: 0,
            block: { type: "text", text: "" },
          } as const;
          yield {
            kind: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "done" },
          } as const;
          yield { kind: "content_block_stop", index: 0 } as const;
          yield {
            kind: "message_delta",
            stopReason: "end_turn",
            usage: { input: 10, output: 1 },
          } as const;
          yield { kind: "message_stop" } as const;
        })();
      },
    },
  };
}

const dirs: string[] = [];
const registered: string[] = [];

function harnessDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-admission-"));
  dirs.push(dir);
  return dir;
}

function serve(dir: string): void {
  registerIntakeRoot(dir);
  registered.push(dir);
}

afterEach(() => {
  for (const dir of registered.splice(0)) unregisterIntakeRoot(dir);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeOperator(dir: string, body: Record<string, unknown>): void {
  mkdirSync(join(dir, ".crewhaus", "run", "control"), { recursive: true });
  writeFileSync(
    join(dir, ".crewhaus", "run", "control", "operator.json"),
    `${JSON.stringify({ v: 1, rev: 1, desired: "running", ...body })}\n`,
  );
}

/** A logger that records each info line. */
function recordingLogger(): { logger: Logger; infos: Array<{ msg: string; fields?: LogFields }> } {
  const infos: Array<{ msg: string; fields?: LogFields }> = [];
  const logger: Logger = {
    debug: () => {},
    info: (msg, fields) => {
      infos.push({ msg, ...(fields !== undefined ? { fields } : {}) });
    },
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return { logger, infos };
}

/** One single-turn loop in `dir`, its sessions and run rows kept inside it. */
async function loop(
  dir: string,
  model: ProviderAdapter,
  over: Partial<RunChatLoopOptions> = {},
): Promise<{ result?: string; caught?: unknown }> {
  try {
    const result = await runChatLoop({
      model: "test-model",
      instructions: "admission test",
      singleTurn: true,
      seedMessages: [{ role: "user", content: "a message from a person" }],
      permissionMode: "bypass",
      installSigintHandler: false,
      spinner: false,
      stdout: () => {},
      settingsDir: null,
      sessionRootDir: join(dir, "sessions"),
      runLedgerDir: dir,
      _adapter: model,
      ...over,
    });
    return { result };
  } catch (caught) {
    return { caught };
  }
}

const runLedgerPath = (dir: string): string => join(dir, ".crewhaus", "run", "control", "runs");

describe("a process that serves no control plane", () => {
  test("runs a loop whatever the record says: the entry point decides there", async () => {
    const dir = harnessDir();
    writeOperator(dir, { intake: { paused: true } });
    const model = countingAdapter();
    const { result } = await loop(dir, model.adapter, { sessionTarget: "channel" });
    expect(result).toBe("done");
    expect(model.calls()).toBe(1);
  });
});

describe("a channel turn while paused", () => {
  test("answers the fixed notice and records nothing: no model call, no session, no run row", async () => {
    const dir = harnessDir();
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    const { logger, infos } = recordingLogger();
    const { result, caught } = await loop(dir, model.adapter, {
      sessionTarget: "channel",
      runContext: createRunContext({ logger }),
    });
    expect(caught).toBeUndefined();
    expect(result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
    expect(existsSync(join(dir, "sessions"))).toBe(false);
    expect(existsSync(runLedgerPath(dir))).toBe(false);
    expect(infos).toHaveLength(1);
    expect(infos[0]?.fields).toMatchObject({ code: "paused", sessionTarget: "channel" });
    expect(JSON.stringify(infos)).not.toContain("a message from a person");
  });

  test("a quiet pause answers an empty reply, which the router does not send", async () => {
    const dir = harnessDir();
    writeOperator(dir, { intake: { paused: true, notice: null } });
    serve(dir);
    const model = countingAdapter();
    const { result } = await loop(dir, model.adapter, { sessionTarget: "channel" });
    expect(result).toBe("");
    expect(model.calls()).toBe(0);
  });

  test("an operator's own notice is the reply", async () => {
    const dir = harnessDir();
    writeOperator(dir, { intake: { paused: true, notice: "Back at noon." } });
    serve(dir);
    const { result } = await loop(dir, countingAdapter().adapter, { sessionTarget: "channel" });
    expect(result).toBe("Back at noon.");
  });
});

describe("any other loop while closed fails with the verdict's exit", () => {
  for (const sessionTarget of ["managed", undefined] as const) {
    test(`${sessionTarget ?? "an unset target"}: paused is class paused, exit 39; disabled is class disabled, exit 38`, async () => {
      for (const [block, cls, exit, text] of [
        [{ intake: { paused: true } }, "paused", EXIT_CODES.paused, PAUSED_TEXT],
        [{ deployment: { disabled: true } }, "disabled", EXIT_CODES.disabled, DISABLED_TEXT],
      ] as const) {
        const dir = harnessDir();
        writeOperator(dir, block);
        serve(dir);
        const model = countingAdapter();
        const { caught } = await loop(dir, model.adapter, {
          ...(sessionTarget !== undefined ? { sessionTarget } : {}),
        });
        expect(caught).toBeInstanceOf(RunFailedError);
        if (!isRunFailedError(caught)) throw new Error("not a RunFailedError");
        expect(caught.report).toEqual({
          class: cls,
          title: `${cls} by its operator`,
          detail: text,
          exitCode: exit,
        });
        expect(model.calls()).toBe(0);
        expect(existsSync(runLedgerPath(dir))).toBe(false);
        unregisterIntakeRoot(dir);
      }
    });
  }

  test("a quiet pause's failure carries the title as its detail", async () => {
    const dir = harnessDir();
    writeOperator(dir, { intake: { paused: true, notice: null } });
    serve(dir);
    const { caught } = await loop(dir, countingAdapter().adapter, { sessionTarget: "managed" });
    if (!isRunFailedError(caught)) throw new Error("not a RunFailedError");
    expect(caught.report.detail).toBe("paused by its operator");
    expect(caught.report.remediation).toBeUndefined();
  });
});

describe("a granted request re-drives its parked call once while paused", () => {
  const SESSION = "sess_00000000000000ab";

  function writeApprovals(dir: string, lines: readonly object[]): string {
    const root = join(dir, "sessions");
    mkdirSync(root, { recursive: true });
    const file = join(root, "approvals.jsonl");
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    return file;
  }

  const logPath = (dir: string, sessionId: string): string =>
    join(dir, "sessions", `${sessionId}.jsonl`);

  /** The newest `ts` the session's log holds. */
  function newestTs(dir: string, sessionId: string): number {
    const lines = readFileSync(logPath(dir, sessionId), "utf8").split("\n").filter(Boolean);
    const newest = Math.max(...lines.map((l) => (JSON.parse(l) as { ts: number }).ts));
    expect(Number.isFinite(newest)).toBe(true);
    return newest;
  }

  /** A park `ms` after the session's newest event: no wall clock decides the order. */
  function parkAfter(dir: string, sessionId: string, ms = 1000): string {
    return new Date(newestTs(dir, sessionId) + ms).toISOString();
  }

  /** Append one event-log line, in the log's own wire shape. */
  function appendEvent(
    dir: string,
    sessionId: string,
    ts: number,
    kind: string,
    payload: Record<string, unknown>,
  ): string {
    const line = `${JSON.stringify({ ts, version: 1, kind, payload })}\n`;
    appendFileSync(logPath(dir, sessionId), line);
    return line;
  }

  function parked(sessionId: string, parkedAt: string) {
    return {
      id: generateApprovalId(),
      toolName: "Bash",
      inputHash: "h1",
      runId: "run_00000001",
      sessionId,
      surface: "channel",
      createdAt: parkedAt,
    };
  }

  function granted(sessionId: string, over: { parkedAt: string; always?: true }) {
    const park = parked(sessionId, over.parkedAt);
    const grant = {
      ...park,
      decision: "grant",
      decidedBy: "max",
      decidedAt: over.parkedAt,
      ...(over.always === true ? { always: true } : {}),
    };
    return { park, grant };
  }

  /** A first turn while open, so the session exists to resume. */
  async function conversation(dir: string): Promise<string> {
    const first = await loop(dir, countingAdapter().adapter, {
      sessionTarget: "channel",
      runContext: createRunContext({ sessionId: SESSION }),
    });
    expect(first.result).toBe("done");
    return SESSION;
  }

  /**
   * A loop that resumes the session, re-driving the approval `redrives` the way the
   * channel library's resume path names it; with no id, a new message in the conversation.
   */
  const resumeLoop = (
    dir: string,
    model: ProviderAdapter,
    sessionId: string,
    redrives?: string,
    over: Partial<RunChatLoopOptions> = {},
  ) => {
    const run = () =>
      loop(dir, model, { sessionTarget: "channel", resume: { sessionId }, ...over });
    return redrives === undefined ? run() : runWithScope({ redrives }, run);
  };

  const admitDirect = (dir: string, sessionId: string, redrives?: string) => {
    const admit = () =>
      admitLoop({ sessionTarget: "channel", resume: { sessionId } }, () => join(dir, "sessions"));
    return redrives === undefined ? admit() : runWithScope({ redrives }, admit);
  };

  /** The approval record's decision state as the store folds it now. */
  function stateOf(dir: string, id: string): string | undefined {
    const record = foldReadOnly(join(dir, "sessions")).records.find((r) => r.id === id);
    return record === undefined
      ? undefined
      : effectiveDecisionState(record, null, Date.now()).state;
  }

  test("paused, and the session's newest event is the park of a one-time grant: the re-drive runs", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    const { result } = await resumeLoop(dir, model.adapter, sessionId, park.id);
    expect(result).toBe("done");
    expect(model.calls()).toBe(1);
  });

  test("a grant one of whose claims can't be read admits nothing, and admits again once it can", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const claims = join(dir, "sessions", "approvals.d", "claims", "supersede");
    mkdirSync(claims, { recursive: true });
    const claim = join(claims, `${park.id}.json`);
    writeFileSync(claim, "{");
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).not.toBe("done");
    expect(model.calls()).toBe(0);
    rmSync(claim);
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe("done");
    expect(model.calls()).toBe(1);
  });

  test("a new message after the grant and before its re-drive is refused as paused, and the grant waits for the re-drive", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    const file = writeApprovals(dir, [park, grant]);
    const before = readFileSync(file, "utf8");
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    // The new message arrives first: no user message is logged yet, and still it is refused.
    const fresh = await resumeLoop(dir, model.adapter, sessionId, undefined, {
      seedMessages: [{ role: "user", content: "a new request" }],
    });
    expect(fresh.result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(stateOf(dir, park.id)).toBe("granted");
    // A re-drive that names another approval is not this grant's.
    expect(admitDirect(dir, sessionId, generateApprovalId())).toEqual({
      admit: false,
      reply: PAUSED_TEXT,
    });
    // The re-drive of the parked call runs, once.
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe("done");
    expect(model.calls()).toBe(1);
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(1);
  });

  test("once intake opens, a new message and a re-drive both run, marker or none", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: false } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId)).result).toBe("done");
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe("done");
    expect(model.calls()).toBe(2);
  });

  test("a re-parked request that keeps its first park time re-drives only once intake opens", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const parkedAt = parkAfter(dir, sessionId);
    const { park, grant } = granted(sessionId, { parkedAt });
    writeApprovals(dir, [park, grant]);
    // The conversation went on between the first park and the re-park of the same request.
    appendEvent(dir, sessionId, Date.parse(parkedAt) + 1000, "user_message", {
      content: "carry on",
    });
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
    expect(stateOf(dir, park.id)).toBe("granted");
    writeOperator(dir, { intake: { paused: false } });
    refreshOperatorRecord(dir);
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe("done");
    expect(model.calls()).toBe(1);
  });

  test("a grant admits one loop: the next message in the conversation is refused while the grant stays unconsumed", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    const file = writeApprovals(dir, [park, grant]);
    const before = readFileSync(file, "utf8");
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    // Admission reads the grants without writing them.
    expect(admitDirect(dir, sessionId, park.id)).toEqual({ admit: true });
    expect(readFileSync(file, "utf8")).toBe(before);
    const model = countingAdapter();
    for (const content of ["a second message", "a third message"]) {
      const { result } = await loop(dir, model.adapter, {
        sessionTarget: "channel",
        resume: { sessionId },
        seedMessages: [{ role: "user", content }],
      });
      expect(result).toBe(PAUSED_TEXT);
    }
    expect(model.calls()).toBe(0);
    // The grant is still on disk, unconsumed: what refuses is that it already admitted a loop.
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a person's message after the park is refused as paused, and the grant waits for its re-drive", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const parkedAt = parkAfter(dir, sessionId);
    const { park, grant } = granted(sessionId, { parkedAt });
    const file = writeApprovals(dir, [park, grant]);
    const approvals = readFileSync(file, "utf8");
    const log = readFileSync(logPath(dir, sessionId), "utf8");
    appendEvent(dir, sessionId, Date.parse(parkedAt) + 1000, "user_message", {
      content: "a new request",
    });
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(approvals);
    expect(stateOf(dir, park.id)).toBe("granted");
    // The grant was not spent here: with the park the newest event again, one resume runs.
    writeFileSync(logPath(dir, sessionId), log);
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe("done");
    expect(model.calls()).toBe(1);
  });

  test("a synthetic message after the park does not count: the re-drive runs", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const parkedAt = parkAfter(dir, sessionId);
    const { park, grant } = granted(sessionId, { parkedAt });
    writeApprovals(dir, [park, grant]);
    appendEvent(dir, sessionId, Date.parse(parkedAt) + 1000, "user_message", {
      content: "[system] The toolset changed while this session was idle: +ListTools.",
      synthetic: true,
      toolset: { added: ["ListTools"], removed: [] },
    });
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe("done");
    expect(model.calls()).toBe(1);
  });

  test("of two one-time grants only the newest park's admits, once", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const first = granted(sessionId, { parkedAt: parkAfter(dir, sessionId, 1000) });
    const second = granted(sessionId, { parkedAt: parkAfter(dir, sessionId, 2000) });
    writeApprovals(dir, [first.park, first.grant, second.park, second.grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    const results: string[] = [];
    results.push((await resumeLoop(dir, model.adapter, sessionId, first.park.id)).result ?? "");
    for (let i = 0; i < 3; i += 1) {
      results.push((await resumeLoop(dir, model.adapter, sessionId, second.park.id)).result ?? "");
    }
    expect(results).toEqual([PAUSED_TEXT, "done", PAUSED_TEXT, PAUSED_TEXT]);
    expect(model.calls()).toBe(1);
  });

  test("an older grant under a newer pending park admits nothing", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const older = granted(sessionId, { parkedAt: parkAfter(dir, sessionId, 1000) });
    const pending = parked(sessionId, parkAfter(dir, sessionId, 2000));
    writeApprovals(dir, [older.park, older.grant, pending]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, older.park.id)).result).toBe(
      PAUSED_TEXT,
    );
    expect(model.calls()).toBe(0);
  });

  test("two parks with the same time admit nothing, and neither does one whose time does not parse", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const at = parkAfter(dir, sessionId);
    const a = granted(sessionId, { parkedAt: at });
    const b = granted(sessionId, { parkedAt: at });
    writeApprovals(dir, [a.park, a.grant, b.park, b.grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    for (const id of [a.park.id, b.park.id]) {
      expect(admitDirect(dir, sessionId, id)).toEqual({ admit: false, reply: PAUSED_TEXT });
    }
    const c = granted(sessionId, { parkedAt: parkAfter(dir, sessionId, 3000) });
    writeApprovals(dir, [c.park, c.grant, parked(sessionId, "not a time")]);
    expect(admitDirect(dir, sessionId, c.park.id)).toEqual({ admit: false, reply: PAUSED_TEXT });
  });

  test("a standing (always) grant admits nothing while paused", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, {
      parkedAt: parkAfter(dir, sessionId),
      always: true,
    });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
  });

  test("a session log that is missing, is a directory or holds a line that does not parse admits nothing", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const log = readFileSync(logPath(dir, sessionId), "utf8");
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    rmSync(logPath(dir, sessionId));
    expect(admitDirect(dir, sessionId, park.id)).toEqual({ admit: false, reply: PAUSED_TEXT });
    mkdirSync(logPath(dir, sessionId));
    expect(admitDirect(dir, sessionId, park.id)).toEqual({ admit: false, reply: PAUSED_TEXT });
    rmSync(logPath(dir, sessionId), { recursive: true });
    writeFileSync(logPath(dir, sessionId), `${log}{ torn\n`);
    expect(admitDirect(dir, sessionId, park.id)).toEqual({ admit: false, reply: PAUSED_TEXT });
    // None of those spent the grant: the whole log admits it once.
    writeFileSync(logPath(dir, sessionId), log);
    expect(admitDirect(dir, sessionId, park.id)).toEqual({ admit: true });
  });

  test("a resumed session id outside the session grammar admits nothing and reads no log", () => {
    const dir = harnessDir();
    const sessionId = "../x";
    // A log and a grant that would admit, at the path the id would name.
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(
      join(dir, "x.jsonl"),
      `${JSON.stringify({ ts: 1, version: 1, kind: "user_message", payload: { content: "hi" } })}\n`,
    );
    const { park, grant } = granted(sessionId, { parkedAt: new Date().toISOString() });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    expect(admitDirect(dir, sessionId, park.id)).toEqual({ admit: false, reply: PAUSED_TEXT });
  });

  test("a grant parked before the approval store's retention window admits nothing", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const parkedAt = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const { park, grant } = granted(sessionId, { parkedAt });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
  });

  test("a grant asked in another resume scope admits nothing", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    const { result } = await resumeLoop(dir, model.adapter, sessionId, park.id, {
      runContext: createRunContext({ resumeScope: "session:sess_00000000000000cd" }),
    });
    expect(result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
  });

  test("the same grant once consumed: refused", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const parkedAt = parkAfter(dir, sessionId);
    const { park, grant } = granted(sessionId, { parkedAt });
    const file = writeApprovals(dir, [
      park,
      grant,
      { ...grant, consumedAt: parkedAt, consumedByRun: "run_00000002" },
    ]);
    const before = readFileSync(file, "utf8");
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe(PAUSED_TEXT);
    expect(model.calls()).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a grant in another session does not admit this one", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted("sess_00000000000000cd", {
      parkedAt: parkAfter(dir, sessionId),
    });
    writeApprovals(dir, [park, grant]);
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const { result } = await resumeLoop(dir, countingAdapter().adapter, sessionId, park.id);
    expect(result).toBe(PAUSED_TEXT);
  });

  test("disabled, even with the granted request: refused", async () => {
    const dir = harnessDir();
    const sessionId = await conversation(dir);
    const { park, grant } = granted(sessionId, { parkedAt: parkAfter(dir, sessionId) });
    const file = writeApprovals(dir, [park, grant]);
    const before = readFileSync(file, "utf8");
    writeOperator(dir, { deployment: { disabled: true } });
    serve(dir);
    const model = countingAdapter();
    expect((await resumeLoop(dir, model.adapter, sessionId, park.id)).result).toBe(DISABLED_TEXT);
    expect(model.calls()).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("work already admitted continues while paused", () => {
  test("a child loop (its context names a parent) runs", async () => {
    const dir = harnessDir();
    writeOperator(dir, { intake: { paused: true } });
    serve(dir);
    const model = countingAdapter();
    const parent = createRunContext();
    const { result } = await loop(dir, model.adapter, {
      sessionTarget: "managed",
      runContext: createRunContext({ parent: parent.runId }),
    });
    expect(result).toBe("done");
    expect(model.calls()).toBe(1);
  });

  test("a later loop on a run this process admitted and still holds runs, paused or disabled", async () => {
    for (const block of [{ intake: { paused: true } }, { deployment: { disabled: true } }]) {
      const dir = harnessDir();
      writeOperator(dir, {});
      serve(dir);
      const model = countingAdapter();
      const ctx = createRunContext();
      // A crew or a graph holds its run across its loops.
      const release = retainRun(ctx);
      try {
        const first = await loop(dir, model.adapter, { sessionTarget: "managed", runContext: ctx });
        expect(first.result).toBe("done");
        writeOperator(dir, block);
        const later = await loop(dir, model.adapter, { sessionTarget: "managed", runContext: ctx });
        expect(later.result).toBe("done");
        expect(model.calls()).toBe(2);
      } finally {
        release();
        unregisterIntakeRoot(dir);
      }
    }
  });

  test("a run held before any of its loops was admitted is new work: its first loop is refused", async () => {
    for (const [block, cls] of [
      [{ intake: { paused: true } }, "paused"],
      [{ deployment: { disabled: true } }, "disabled"],
    ] as const) {
      const dir = harnessDir();
      writeOperator(dir, block);
      serve(dir);
      const model = countingAdapter();
      const ctx = createRunContext();
      // A crew or a graph takes its hold before its first role or node runs.
      const release = retainRun(ctx);
      try {
        const { caught } = await loop(dir, model.adapter, { runContext: ctx });
        if (!isRunFailedError(caught)) throw new Error("not a RunFailedError");
        expect(caught.report.class).toBe(cls);
        expect(model.calls()).toBe(0);
        expect(existsSync(runLedgerPath(dir))).toBe(false);
      } finally {
        release();
        unregisterIntakeRoot(dir);
      }
    }
  });
});

describe("loopAdmission, the pure decision", () => {
  const CLOSED: IntakeVerdict = {
    state: "closed",
    reasons: [{ kind: "operator", state: "paused" }],
    notice: PAUSED_TEXT,
    code: "paused",
    exitName: "paused",
  };

  test("reads nothing in a process that serves no plane, or for work already admitted", () => {
    let reads = 0;
    const inputs = {
      verdict: () => {
        reads += 1;
        return CLOSED;
      },
      grantWaiting: () => {
        reads += 1;
        return false;
      },
      sessionTarget: "channel",
    };
    expect(loopAdmission({ ...inputs, served: false, continuing: false })).toEqual({ admit: true });
    expect(loopAdmission({ ...inputs, served: true, continuing: true })).toEqual({ admit: true });
    expect(reads).toBe(0);
  });

  test("reads the grants only while paused, never while open or disabled", () => {
    let grantReads = 0;
    const grantWaiting = (): boolean => {
      grantReads += 1;
      return true;
    };
    const base = { served: true, continuing: false, grantWaiting, sessionTarget: "managed" };
    expect(loopAdmission({ ...base, verdict: () => ({ state: "open" }) })).toEqual({
      admit: true,
    });
    expect(grantReads).toBe(0);
    const disabled: IntakeVerdict = {
      ...CLOSED,
      code: "disabled",
      exitName: "disabled",
      notice: DISABLED_TEXT,
    };
    expect(loopAdmission({ ...base, verdict: () => disabled })).toMatchObject({
      admit: false,
      code: "disabled",
    });
    expect(grantReads).toBe(0);
    expect(loopAdmission({ ...base, verdict: () => CLOSED })).toEqual({ admit: true });
    expect(grantReads).toBe(1);
  });

  test("paused and out of budget, with a waiting grant: refused with the budget report, and the grant is kept", () => {
    const takes: boolean[] = [];
    const both: IntakeVerdict = {
      ...CLOSED,
      reasons: [
        { kind: "operator", state: "paused" },
        { kind: "budget", periodId: "month-2026-11-01", renewsAt: "2026-12-01T00:00:00.000Z" },
      ],
    };
    const decision = loopAdmission({
      served: true,
      continuing: false,
      sessionTarget: "managed",
      verdict: () => both,
      grantWaiting: (take) => {
        takes.push(take);
        return true;
      },
    });
    expect(decision).toEqual({
      admit: false,
      code: "budget_exceeded",
      report: {
        class: "crewhaus_budget",
        title: "its budget for this period is used up",
        detail: "Its budget for this period is used up; this message was not processed.",
        exitCode: EXIT_CODES.crewhaus_budget,
      },
    });
    // It looked, and did not spend the grant.
    expect(takes).toEqual([false]);
    // A budget-only verdict refuses every loop with its own report.
    const budgetOnly: IntakeVerdict = {
      state: "closed",
      reasons: [both.reasons[1] as never],
      notice: "Its budget for this period is used up; this message was not processed.",
      code: "budget_exceeded",
      exitName: "crewhaus_budget",
      retryAfter: 60,
    };
    expect(
      loopAdmission({
        served: true,
        continuing: false,
        sessionTarget: "channel",
        verdict: () => budgetOnly,
        grantWaiting: () => true,
      }),
    ).toEqual({ admit: false, code: "budget_exceeded", reply: budgetOnly.notice as string });
  });
});
