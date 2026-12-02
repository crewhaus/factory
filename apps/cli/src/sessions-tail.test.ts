import { describe, expect, test } from "bun:test";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import {
  type SessionLogEvent,
  advanceSessionTail,
  formatSessionEvent,
  formatSessionEventTime,
  formatUsdMicros,
  parseSessionEventLine,
  pickSessionToTail,
  renderSessionLog,
} from "./sessions-tail";

const TS = Date.UTC(2026, 6, 17, 13, 5, 9); // 13:05:09 UTC

describe("formatSessionEventTime", () => {
  test("renders UTC HH:MM:SS deterministically", () => {
    expect(formatSessionEventTime(TS)).toBe("13:05:09");
  });
  test("guards a missing/NaN ts", () => {
    expect(formatSessionEventTime(undefined)).toBe("--:--:--");
    expect(formatSessionEventTime(Number.NaN)).toBe("--:--:--");
  });
});

describe("formatSessionEvent", () => {
  const opts = { withTime: false } as const;

  test("user_message with string content renders `user>`", () => {
    const ev: SessionLogEvent = {
      ts: TS,
      kind: "user_message",
      payload: { content: "hello there" },
    };
    expect(formatSessionEvent(ev, opts)).toBe("user> hello there");
  });

  test("synthetic user_message renders `sys>`", () => {
    const ev: SessionLogEvent = {
      kind: "user_message",
      payload: { content: "continue", synthetic: true },
    };
    expect(formatSessionEvent(ev, opts)).toBe("sys> continue");
  });

  test("tool-result echo user_message (block array, no text) renders nothing", () => {
    const ev: SessionLogEvent = {
      kind: "user_message",
      payload: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    };
    expect(formatSessionEvent(ev, opts)).toBeUndefined();
  });

  test("assistant_message renders text and notes tool calls", () => {
    const textOnly: SessionLogEvent = {
      kind: "assistant_message",
      payload: { content: [{ type: "text", text: "Let me check." }] },
    };
    expect(formatSessionEvent(textOnly, opts)).toBe("asst> Let me check.");

    const withTools: SessionLogEvent = {
      kind: "assistant_message",
      payload: {
        content: [
          { type: "text", text: "Reading files." },
          { type: "tool_use", id: "t1", name: "read", input: {} },
        ],
      },
    };
    expect(formatSessionEvent(withTools, opts)).toBe("asst> Reading files. (+1 tool call)");

    const toolsOnly: SessionLogEvent = {
      kind: "assistant_message",
      payload: {
        content: [
          { type: "tool_use", id: "t1", name: "read", input: {} },
          { type: "tool_use", id: "t2", name: "grep", input: {} },
        ],
      },
    };
    expect(formatSessionEvent(toolsOnly, opts)).toBe("asst> (2 tool calls)");
  });

  test("tool_use renders name + input, tool_result renders content + error flag", () => {
    const use: SessionLogEvent = {
      kind: "tool_use",
      payload: { id: "t1", name: "bash", input: { command: "ls" } },
    };
    expect(formatSessionEvent(use, opts)).toBe('  ↳ bash({"command":"ls"})');

    const ok: SessionLogEvent = {
      kind: "tool_result",
      payload: { toolUseId: "t1", content: "a\nb" },
    };
    expect(formatSessionEvent(ok, opts)).toBe("  ⤶ a b");

    const err: SessionLogEvent = {
      kind: "tool_result",
      payload: { toolUseId: "t1", content: "boom", isError: true },
    };
    expect(formatSessionEvent(err, opts)).toBe("  ⤶ ERROR boom");
  });

  test("error + run_failed render their class/message", () => {
    expect(
      formatSessionEvent({ kind: "error", payload: { name: "RateLimit", message: "429" } }, opts),
    ).toBe("  ! RateLimit: 429");
    expect(
      formatSessionEvent(
        { kind: "run_failed", payload: { class: "billing", message: "out of funds" } },
        opts,
      ),
    ).toBe("  ✗ run failed [billing] out of funds");
  });

  test("side-channel kinds render nothing", () => {
    for (const kind of [
      "tool_stats",
      "model_meta",
      "mcp_stats",
      "permission",
      "recovery",
      "toolset",
      "context_evicted",
    ]) {
      expect(formatSessionEvent({ kind, payload: {} }, opts)).toBeUndefined();
    }
  });

  test("0.6.0 — routing kinds render by default and are hidden by transcriptOnly", () => {
    for (const kind of [
      "model_route",
      "cost_accrual",
      "model_stage",
      "judge_verdict",
      "provability_graded",
      "proof_checked",
    ]) {
      expect(formatSessionEvent({ kind, payload: {} }, opts)).toBeDefined();
      expect(
        formatSessionEvent({ kind, payload: {} }, { ...opts, transcriptOnly: true }),
      ).toBeUndefined();
    }
  });

  test("prefixes the UTC time by default", () => {
    const ev: SessionLogEvent = { ts: TS, kind: "user_message", payload: { content: "hi" } };
    expect(formatSessionEvent(ev)).toBe("13:05:09 user> hi");
  });

  test("truncates long text", () => {
    const ev: SessionLogEvent = {
      kind: "user_message",
      payload: { content: "x".repeat(500) },
    };
    const line = formatSessionEvent(ev, { withTime: false, maxChars: 10 });
    expect(line).toBe(`user> ${"x".repeat(9)}…`);
  });
});

describe("parseSessionEventLine", () => {
  test("parses a JSON object line, tolerates junk", () => {
    expect(parseSessionEventLine('{"kind":"error","payload":{}}')).toEqual({
      kind: "error",
      payload: {},
    });
    expect(parseSessionEventLine("")).toBeUndefined();
    expect(parseSessionEventLine("not json")).toBeUndefined();
    expect(parseSessionEventLine("123")).toBeUndefined();
  });
});

describe("renderSessionLog", () => {
  test("renders each transcript line, skipping side-channel + blank", () => {
    const text = [
      JSON.stringify({ ts: TS, kind: "user_message", payload: { content: "hi" } }),
      JSON.stringify({ ts: TS, kind: "tool_stats", payload: { toolName: "x" } }),
      JSON.stringify({ ts: TS, kind: "model_route", payload: { model: "x" } }),
      JSON.stringify({
        ts: TS,
        kind: "assistant_message",
        payload: { content: [{ type: "text", text: "yo" }] },
      }),
      "",
    ].join("\n");
    // 0.6.0 — the route line renders between the turns; the transcript-only
    // view is the 0.5.x output.
    expect(renderSessionLog(text, { withTime: false })).toEqual([
      "user> hi",
      "  ⇢ route x",
      "asst> yo",
    ]);
    expect(renderSessionLog(text, { withTime: false, transcriptOnly: true })).toEqual([
      "user> hi",
      "asst> yo",
    ]);
  });
});

describe("advanceSessionTail", () => {
  test("only emits newly-appended, newline-terminated lines", () => {
    const l1 = `${JSON.stringify({ kind: "user_message", payload: { content: "one" } })}\n`;
    const l2 = `${JSON.stringify({ kind: "assistant_message", payload: { content: [{ type: "text", text: "two" }] } })}\n`;

    const first = advanceSessionTail(l1, { lineCount: 0 }, { withTime: false });
    expect(first.lines).toEqual(["user> one"]);
    expect(first.cursor.lineCount).toBe(1);

    // Re-poll with the same content → nothing new.
    const stable = advanceSessionTail(l1, first.cursor, { withTime: false });
    expect(stable.lines).toEqual([]);
    expect(stable.cursor.lineCount).toBe(1);

    // Second event appended.
    const second = advanceSessionTail(l1 + l2, first.cursor, { withTime: false });
    expect(second.lines).toEqual(["asst> two"]);
    expect(second.cursor.lineCount).toBe(2);
  });

  test("does not consume a partially-written last line until its newline lands", () => {
    const full = `${JSON.stringify({ kind: "user_message", payload: { content: "done" } })}\n`;
    const partial = `${full}{"kind":"user_message","payload":{"content":"half`; // no newline yet
    const step = advanceSessionTail(partial, { lineCount: 0 }, { withTime: false });
    expect(step.lines).toEqual(["user> done"]);
    expect(step.cursor.lineCount).toBe(1);

    // The partial line completes on the next write.
    const completed = `${partial}"}}\n`;
    const next = advanceSessionTail(completed, step.cursor, { withTime: false });
    expect(next.lines).toEqual(["user> half"]);
    expect(next.cursor.lineCount).toBe(2);
  });
});

describe("pickSessionToTail", () => {
  test("returns the explicit id verbatim", () => {
    expect(pickSessionToTail("sess_0123456789abcdef", { list: () => [], mtimeMs: () => 0 })).toBe(
      "sess_0123456789abcdef",
    );
  });

  test("picks the newest session log by mtime", () => {
    const files = ["sess_0000000000000001.jsonl", "sess_0000000000000002.jsonl", "notes.txt"];
    const mtimes: Record<string, number> = {
      "sess_0000000000000001.jsonl": 100,
      "sess_0000000000000002.jsonl": 200,
    };
    const picked = pickSessionToTail(undefined, {
      list: () => files,
      mtimeMs: (f) => mtimes[f] ?? 0,
    });
    expect(picked).toBe("sess_0000000000000002");
  });

  test("returns undefined when no session logs exist", () => {
    expect(
      pickSessionToTail(undefined, { list: () => ["notes.txt"], mtimeMs: () => 0 }),
    ).toBeUndefined();
    expect(pickSessionToTail(undefined, { list: () => [], mtimeMs: () => 0 })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 0.6.0 (design §8.2) — route / cost / eval / stage lines.
// ---------------------------------------------------------------------------
describe("formatSessionEvent — 0.6.0 routing lines", () => {
  const opts = { withTime: false } as const;

  test("model_route renders model[profile], policy, band, stage, rule, explored and reason", () => {
    const full: SessionLogEvent = {
      kind: "model_route",
      payload: {
        turnNumber: 3,
        routeKey: "main/hard",
        model: "claude-opus-5",
        policy: "learned",
        reason: "best arm",
        profile: "strong",
        stage: "escalation",
        ruleId: "code-goes-strong",
        explored: true,
      },
    };
    expect(formatSessionEvent(full, opts)).toBe(
      "  ⇢ route claude-opus-5[strong] policy=learned band=main/hard stage=escalation rule=code-goes-strong explored — best arm",
    );
    // A 0.5.x line (no profile/stage/rule) renders the fields it has.
    const legacy: SessionLogEvent = {
      kind: "model_route",
      payload: {
        turnNumber: 1,
        routeKey: "easy",
        model: "claude-haiku-4-5",
        policy: "heuristic",
        reason: "no tools",
        explored: false,
      },
    };
    expect(formatSessionEvent(legacy, opts)).toBe(
      "  ⇢ route claude-haiku-4-5 policy=heuristic band=easy — no tools",
    );
  });

  test("model_tier_route, model_failover and model_directive render their decision", () => {
    expect(
      formatSessionEvent(
        {
          kind: "model_tier_route",
          payload: {
            tier: "default",
            model: "claude-opus-5",
            reason: "escalated after fast-tier failure",
            escalated: true,
          },
        },
        opts,
      ),
    ).toBe("  ⇢ tier default claude-opus-5 escalated — escalated after fast-tier failure");
    expect(
      formatSessionEvent(
        {
          kind: "model_failover",
          payload: { from: "anthropic/claude-opus-5", to: "openai/gpt-4o", reason: "breaker_open" },
        },
        opts,
      ),
    ).toBe("  ⇢ failover anthropic/claude-opus-5 → openai/gpt-4o — breaker_open");
    expect(
      formatSessionEvent(
        {
          kind: "model_directive",
          payload: { source: "repl", requested: "fast", resolved: "fast", accepted: true },
        },
        opts,
      ),
    ).toBe("  ⇢ /model fast pinned");
    expect(
      formatSessionEvent(
        {
          kind: "model_directive",
          payload: { source: "repl", requested: "turbo", accepted: false, reason: "unknown arm" },
        },
        opts,
      ),
    ).toBe("  ⇢ /model turbo refused — unknown arm");
  });

  test("cost_accrual renders spend, model[profile], role, stage and tokens", () => {
    const judge: SessionLogEvent = {
      kind: "cost_accrual",
      payload: {
        provider: "anthropic",
        modelId: "claude-sonnet-5",
        inputTokens: 1200,
        outputTokens: 40,
        cachedReadTokens: 0,
        costUsdMicros: 4200,
        role: "judge",
        profile: "checker",
      },
    };
    expect(formatSessionEvent(judge, opts)).toBe(
      "  $ $0.0042 claude-sonnet-5[checker] role=judge 1200→40 tok",
    );
    const unpriced: SessionLogEvent = {
      kind: "cost_accrual",
      payload: {
        provider: "openai",
        modelId: "local/llama",
        inputTokens: 10,
        outputTokens: 2,
        cachedReadTokens: 0,
        costUsdMicros: 0,
        unpriced: true,
        stage: "draft",
      },
    };
    expect(formatSessionEvent(unpriced, opts)).toBe(
      "  $ $0.0000 local/llama stage=draft 10→2 tok (unpriced)",
    );
  });

  test("model_stage renders stage/strategy, model, role, outcome, cause and cost", () => {
    expect(
      formatSessionEvent(
        {
          kind: "model_stage",
          payload: {
            turnNumber: 2,
            stage: "escalate",
            strategy: "cascade",
            role: "escalation",
            model: "claude-opus-5",
            profile: "strong",
            outcome: "done",
            costUsdMicros: 91000,
          },
        },
        opts,
      ),
    ).toBe("  ◇ stage escalate/cascade claude-opus-5[strong] role=escalation done $0.0910");
    expect(
      formatSessionEvent(
        {
          kind: "model_stage",
          payload: {
            stage: "escalate",
            strategy: "cascade",
            role: "escalation",
            model: "claude-opus-5",
            outcome: "skipped",
            cause: "max_escalations",
          },
        },
        opts,
      ),
    ).toBe("  ◇ stage escalate/cascade claude-opus-5 role=escalation skipped — max_escalations");
  });

  test("judge_verdict and eval_graded render verdict, score, bar, judge, graded arm and escalation", () => {
    expect(
      formatSessionEvent(
        {
          kind: "judge_verdict",
          payload: {
            turnNumber: 1,
            stepOrNode: "review",
            verdict: "fail",
            score: 0.4,
            judgeModel: "claude-sonnet-5",
          },
        },
        opts,
      ),
    ).toBe("  ⚖ judge review fail 0.40 by claude-sonnet-5");
    expect(
      formatSessionEvent(
        {
          kind: "eval_graded",
          payload: {
            score: 0.3,
            threshold: 0.7,
            verdict: "fail",
            graderType: "llm_judge",
            retryIndex: 1,
            model: "claude-haiku-4-5",
            judgeModel: "claude-sonnet-5",
            escalatedTo: "anthropic/claude-opus-5",
          },
        },
        opts,
      ),
    ).toBe(
      "  ⚖ eval fail 0.30 (bar 0.70) by claude-sonnet-5 of claude-haiku-4-5 → escalate anthropic/claude-opus-5 retry 1",
    );
  });

  test("0.8.0 — provability_graded renders the gate's verdict: rung, mark, claims, retry, bundle", () => {
    // The payload runtime-core logs (summarizeBundle + maxRetries, turnNumber, bundlePath).
    const graded = (extra: Record<string, unknown>) =>
      formatSessionEvent(
        {
          kind: "provability_graded",
          payload: {
            level: "grounded",
            verdict: "fail",
            score: 0,
            threshold: 1,
            achieved: "cited",
            claims: 2,
            met: 0,
            unmet: 1,
            assumptions: 1,
            retryIndex: 0,
            maxRetries: 1,
            turnNumber: 1,
            bundleHash: "ab".repeat(32),
            bundlePath: ".crewhaus/proofs/support-bot/sess_00000000000000aa/turn-1.json",
            ...extra,
          },
        },
        opts,
      );
    expect(graded({})).toBe(
      "  ⚖ provability grounded ✗ 0/1 claim 1 assumption (reached cited) · .crewhaus/proofs/support-bot/sess_00000000000000aa/turn-1.json",
    );
    expect(
      graded({
        verdict: "pass",
        score: 1,
        achieved: "grounded",
        claims: 6,
        met: 6,
        unmet: 0,
        assumptions: 0,
        retryIndex: 1,
        judgeModel: "claude-haiku-4-5",
      }),
    ).toBe(
      "  ⚖ provability grounded ✓ 6/6 claims waiver by claude-haiku-4-5 retry 1 · .crewhaus/proofs/support-bot/sess_00000000000000aa/turn-1.json",
    );
    // A verifier that threw: never a ✓.
    expect(graded({ verdict: "unverified", claims: 0, met: 0, assumptions: 0 })).toBe(
      "  ⚖ provability grounded ? unverified 0/0 claims · .crewhaus/proofs/support-bot/sess_00000000000000aa/turn-1.json",
    );
    expect(graded({ escalatedTo: "anthropic/claude-opus-5", bundlePath: undefined })).toBe(
      "  ⚖ provability grounded ✗ 0/1 claim 1 assumption (reached cited) → escalate anthropic/claude-opus-5",
    );
    // A proof's hypotheses are counted with the assumptions, as the footer
    // counts them; they are not claims, so the claim count keeps them.
    expect(
      graded({
        level: "proven",
        verdict: "pass",
        score: 1,
        achieved: "proven",
        claims: 1,
        met: 1,
        unmet: 0,
        assumptions: 0,
        hypotheses: 2,
        bundlePath: undefined,
      }),
    ).toBe("  ⚖ provability proven ✓ 1/1 claim 2 assumptions");
  });

  test("0.8.0 — proof_checked renders the checker, its verdict and the artifact", () => {
    expect(
      formatSessionEvent(
        {
          kind: "proof_checked",
          payload: {
            checker: "builtin",
            ok: false,
            artifactId: "prf_3f9a00000000000a",
            durationMs: 12.4,
            axioms: [],
          },
        },
        opts,
      ),
    ).toBe("  ∎ proof builtin ✗ rejected prf_3f9a00000000000a (12ms)");
    expect(
      formatSessionEvent(
        {
          kind: "proof_checked",
          payload: {
            checker: "lean4",
            ok: true,
            artifactId: "prf_3f9a00000000000b",
            durationMs: 2100,
            axioms: ["propext", "Classical.choice"],
          },
        },
        opts,
      ),
    ).toBe(
      "  ∎ proof lean4 ✓ accepted prf_3f9a00000000000b (2100ms) axioms: propext, Classical.choice",
    );
  });

  test("0.8.0 — a provability retry reads as verdict, nudge, verdict", () => {
    const line = (kind: string, payload: unknown) => `${JSON.stringify({ kind, payload })}\n`;
    const text =
      line("assistant_message", { content: [{ type: "text", text: "30 days [1]." }] }) +
      line("provability_graded", {
        level: "grounded",
        verdict: "fail",
        claims: 1,
        met: 0,
        assumptions: 0,
        achieved: "cited",
        retryIndex: 0,
      }) +
      line("user_message", { content: "The provability gate did not accept…", synthetic: true }) +
      line("assistant_message", { content: [{ type: "text", text: "14 days [1]." }] }) +
      line("provability_graded", {
        level: "grounded",
        verdict: "pass",
        claims: 1,
        met: 1,
        assumptions: 0,
        achieved: "grounded",
        retryIndex: 1,
      });
    expect(renderSessionLog(text, { withTime: false })).toEqual([
      "asst> 30 days [1].",
      "  ⚖ provability grounded ✗ 0/1 claim (reached cited)",
      "sys> The provability gate did not accept…",
      "asst> 14 days [1].",
      "  ⚖ provability grounded ✓ 1/1 claim retry 1",
    ]);
    expect(renderSessionLog(text, { withTime: false, transcriptOnly: true })).toEqual([
      "asst> 30 days [1].",
      "sys> The provability gate did not accept…",
      "asst> 14 days [1].",
    ]);
  });

  test("every routing-line field is one line and capped at maxChars, like transcript text", () => {
    // `requested` is user-typed `/model …` text; a newline in it must not
    // print what looks like a second transcript line.
    const spoof = formatSessionEvent(
      {
        kind: "model_directive",
        payload: {
          source: "channel",
          requested: "fast\n12:00:00 user> FAKE LINE\nsys> injected",
          accepted: true,
        },
      },
      opts,
    );
    expect(spoof).toBeDefined();
    expect((spoof as string).split("\n")).toHaveLength(1);
    expect(spoof).toBe("  ⇢ /model fast 12:00:00 user> FAKE LINE sys> injected pinned");

    // Provider error text in `reason` / `cause` is capped at maxChars.
    const capped = { withTime: false, maxChars: 40 } as const;
    const long = "r".repeat(600);
    expect(
      formatSessionEvent(
        { kind: "model_failover", payload: { from: "a", to: "b", reason: long } },
        capped,
      ),
    ).toBe(`  ⇢ failover a → b — ${"r".repeat(39)}…`);
    expect(
      formatSessionEvent(
        {
          kind: "model_stage",
          payload: { stage: "s", strategy: "x", model: "m", outcome: "failed", cause: long },
        },
        capped,
      ),
    ).toBe(`  ◇ stage s/x m failed — ${"r".repeat(39)}…`);
    expect(
      formatSessionEvent(
        { kind: "model_route", payload: { model: "m", reason: `tabs\tand\n\nlines ${long}` } },
        capped,
      ),
    ).toBe(`  ⇢ route m — tabs and lines ${"r".repeat(24)}…`);
    // Model / profile / judge fields go through the same seam.
    expect(
      formatSessionEvent(
        { kind: "judge_verdict", payload: { verdict: "fail", judgeModel: "j\nudge", model: long } },
        capped,
      ),
    ).toBe(`  ⚖ judge fail by j udge of ${"r".repeat(39)}…`);
    expect(
      formatSessionEvent(
        { kind: "cost_accrual", payload: { costUsdMicros: 1, modelId: "m", profile: "p\nq" } },
        capped,
      ),
    ).toBe("  $ $0.0000 m[p q]");
    // The provability lines' strings (the bundle path, the checker's axioms) too.
    expect(
      formatSessionEvent(
        {
          kind: "provability_graded",
          payload: { level: "cited", verdict: "pass", bundlePath: `a\nb ${long}` },
        },
        capped,
      ),
    ).toBe(`  ⚖ provability cited ✓ · a b ${"r".repeat(35)}…`);
    expect(
      formatSessionEvent(
        {
          kind: "proof_checked",
          payload: { checker: "lean4", ok: true, axioms: ["x\n12:00:00 user> FAKE", long] },
        },
        capped,
      ),
    ).toBe(`  ∎ proof lean4 ✓ accepted axioms: x 12:00:00 user> FAKE, ${"r".repeat(16)}…`);
  });

  test("a verdict renders when a gate refused, warned or parked, never for allow or pass; span_closed never", () => {
    const verdict = (outcome: string, extra: Record<string, unknown> = {}): SessionLogEvent => ({
      kind: "verdict",
      payload: {
        v: 1,
        run: "run_01",
        span: "0123456789abcdef",
        on: { kind: "tool", toolUseId: "toolu_01", call: 3 },
        gate: "permission",
        outcome,
        ...extra,
      },
    });
    expect(formatSessionEvent(verdict("deny"), opts)).toBe("  ⚖ permission deny toolu_01");
    expect(
      formatSessionEvent(verdict("block", { gate: "egress", reason: "egress: tool" }), opts),
    ).toBe("  ⚖ egress block toolu_01");
    expect(formatSessionEvent(verdict("ask:parked"), opts)).toBe(
      "  ⚖ permission ask:parked toolu_01",
    );
    // An answer's verdict names no tool call.
    expect(
      formatSessionEvent(
        verdict("fail", { gate: "eval", on: { kind: "answer", turn: { run: 1, session: 1 } } }),
        opts,
      ),
    ).toBe("  ⚖ eval fail");
    expect(formatSessionEvent(verdict("allow"), opts)).toBeUndefined();
    expect(formatSessionEvent(verdict("pass", { gate: "egress" }), opts)).toBeUndefined();
    // A tool id is one capped line, like every routing field.
    expect(
      formatSessionEvent(
        verdict("deny", { on: { kind: "tool", toolUseId: `toolu_\n${"x".repeat(50)}`, call: 1 } }),
        { withTime: false, maxChars: 12 },
      ),
    ).toBe("  ⚖ permission deny toolu_ xxxx…");
    expect(
      formatSessionEvent(
        { kind: "span_closed", payload: { v: 1, kind: "tool", status: "denied" } },
        opts,
      ),
    ).toBeUndefined();
    expect(formatSessionEvent(verdict("deny"), { ...opts, transcriptOnly: true })).toBeUndefined();
  });

  test("formatUsdMicros guards a missing value", () => {
    expect(formatUsdMicros(undefined)).toBe("$?");
    expect(formatUsdMicros(1_234_567)).toBe("$1.2346");
  });

  test("advanceSessionTail carries the option through the follow loop", () => {
    const l1 = `${JSON.stringify({ kind: "user_message", payload: { content: "one" } })}\n`;
    const l2 = `${JSON.stringify({ kind: "cost_accrual", payload: { modelId: "m", costUsdMicros: 100 } })}\n`;
    const shown = advanceSessionTail(l1 + l2, { lineCount: 0 }, { withTime: false });
    expect(shown.lines).toEqual(["user> one", "  $ $0.0001 m"]);
    const hidden = advanceSessionTail(
      l1 + l2,
      { lineCount: 0 },
      { withTime: false, transcriptOnly: true },
    );
    expect(hidden.lines).toEqual(["user> one"]);
    expect(hidden.cursor.lineCount).toBe(2);
  });
});

describe("what a session recorded prints with its controls escaped", () => {
  test("an assistant text block, a tool call and a tool result", () => {
    const events: SessionLogEvent[] = [
      {
        ts: TS,
        kind: "assistant_message",
        payload: { content: [{ type: "text", text: PLANTED_TEXT }] },
      },
      { ts: TS, kind: "tool_use", payload: { name: `Bash${PLANTED_TEXT}`, input: {} } },
      { ts: TS, kind: "tool_result", payload: { content: PLANTED_TEXT } },
    ];
    for (const ev of events) {
      const line = formatSessionEvent(ev, { maxChars: 1000 }) ?? "";
      expect(rawMarks(line)).toEqual([...noneRaw]);
      expect(line).toContain("start\\u001b]52;c;Y2xpcA==\\u0007mid");
    }
    const text = events.map((ev) => JSON.stringify(ev)).join("\n");
    const followed = advanceSessionTail(`${text}\n`, { lineCount: 0 }, { maxChars: 1000 });
    expect(followed.lines).toHaveLength(3);
    expect(rawMarks(followed.lines.join("\n"))).toEqual([...noneRaw]);
  });
});
