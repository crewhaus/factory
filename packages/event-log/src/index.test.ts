import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TenancyError, buildTenant, withTenant } from "@crewhaus/tenancy";
import {
  type Event,
  type PeopleProjectedPayload,
  type PeopleWithheldPayload,
  RUN_REF_RE,
  isPeopleTouched,
  openEventLog,
  saysPeopleUse,
} from "./index";

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-event-log-"));
  TMP_ROOTS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TMP_ROOTS) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const TEST_ID = "sess_0123456789abcdef";

async function collect(events: AsyncIterable<Event>): Promise<Event[]> {
  const out: Event[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

describe("event-log — round-trip", () => {
  test("append + read returns events in insertion order with version 1", async () => {
    const rootDir = newTempRoot();
    let clock = 1_700_000_000_000;
    const log = await openEventLog(TEST_ID, { rootDir, now: () => clock++ });
    await log.append({ kind: "user_message", payload: { content: "hello" } });
    await log.append({
      kind: "assistant_message",
      payload: { content: [{ type: "text", text: "hi" }] },
    });
    await log.append({
      kind: "tool_use",
      payload: { id: "tu_1", name: "Read", input: { path: "x" } },
    });
    await log.append({
      kind: "tool_result",
      payload: { toolUseId: "tu_1", content: "ok", isError: false },
    });
    await log.append({ kind: "error", payload: { name: "E", message: "boom" } });
    await log.append({ kind: "compaction", payload: { kind: "snip", before: 100, after: 30 } });
    await log.close();

    const all = await collect(log.read());
    expect(all.length).toBe(6);
    expect(all.map((e) => e.kind)).toEqual([
      "user_message",
      "assistant_message",
      "tool_use",
      "tool_result",
      "error",
      "compaction",
    ]);
    for (const ev of all) {
      expect(ev.version).toBe(1);
      expect(typeof ev.ts).toBe("number");
    }
    // ts values should be strictly increasing because of clock++
    for (let i = 1; i < all.length; i++) {
      const prev = all[i - 1];
      const curr = all[i];
      if (prev === undefined || curr === undefined) throw new Error("unreachable");
      expect(curr.ts).toBeGreaterThan(prev.ts);
    }
    expect(all[0]?.payload).toEqual({ content: "hello" });
  });

  test("advisor kinds (recovery, tool_stats, permission, model_meta) round-trip", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({
      kind: "recovery",
      payload: { errorName: "MaxTokensError", action: "continue", depth: 1 },
    });
    await log.append({
      kind: "tool_stats",
      payload: { toolName: "Fetch", durationMs: 42, isError: true },
    });
    await log.append({
      kind: "permission",
      payload: { toolName: "Bash", decision: "ask", askOutcome: "approved" },
    });
    await log.append({ kind: "model_meta", payload: { stopReason: "end_turn", model: "m" } });
    await log.close();

    const all = await collect(log.read());
    expect(all.map((e) => e.kind)).toEqual(["recovery", "tool_stats", "permission", "model_meta"]);
    expect(all[1]?.payload).toEqual({ toolName: "Fetch", durationMs: 42, isError: true });
    expect(all[2]?.payload).toEqual({ toolName: "Bash", decision: "ask", askOutcome: "approved" });
  });

  test("0.6.0 routing kinds (model_tier_route, model_failover, model_stage, model_directive, judge_verdict) round-trip", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({
      kind: "model_tier_route",
      payload: { turnNumber: 2, tier: "fast", model: "claude-haiku-4-5", reason: "easy turn" },
    });
    await log.append({
      kind: "model_failover",
      payload: {
        turnNumber: 2,
        from: "claude-opus-4-7",
        to: "openai/gpt-4o-mini",
        reason: "breaker_open",
      },
    });
    await log.append({
      kind: "model_stage",
      payload: {
        turnNumber: 3,
        stage: "draft",
        strategy: "cascade",
        role: "draft",
        model: "claude-haiku-4-5",
        outcome: "done",
      },
    });
    await log.append({
      kind: "model_directive",
      payload: {
        turnNumber: 3,
        source: "repl",
        requested: "fast",
        resolved: "fast",
        accepted: true,
      },
    });
    await log.append({
      kind: "judge_verdict",
      payload: {
        turnNumber: 3,
        stepOrNode: "gate",
        verdict: "pass",
        score: 0.9,
        judgeModel: "claude-sonnet-5",
      },
    });
    await log.close();

    const all = await collect(log.read());
    expect(all.map((e) => e.kind)).toEqual([
      "model_tier_route",
      "model_failover",
      "model_stage",
      "model_directive",
      "judge_verdict",
    ]);
    expect(all[1]?.payload).toEqual({
      turnNumber: 2,
      from: "claude-opus-4-7",
      to: "openai/gpt-4o-mini",
      reason: "breaker_open",
    });
    expect(all[3]?.payload).toEqual({
      turnNumber: 3,
      source: "repl",
      requested: "fast",
      resolved: "fast",
      accepted: true,
    });
  });

  test("run_failed (v0.3.0 Goal 6 terminal failure record) round-trips its report payload", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({
      kind: "run_failed",
      payload: {
        class: "billing",
        message:
          'provider account out of funding: Anthropic said: "Your credit balance is too low to access the Anthropic API."',
        remediation: "add credits at https://console.anthropic.com/settings/billing, then rerun.",
        exitCode: 31,
      },
    });
    await log.close();

    const all = await collect(log.read());
    expect(all.length).toBe(1);
    expect(all[0]?.kind).toBe("run_failed");
    expect(all[0]?.payload).toEqual({
      class: "billing",
      message:
        'provider account out of funding: Anthropic said: "Your credit balance is too low to access the Anthropic API."',
      remediation: "add credits at https://console.anthropic.com/settings/billing, then rerun.",
      exitCode: 31,
    });
  });

  test("read filters by since and until", async () => {
    const rootDir = newTempRoot();
    let clock = 100;
    const log = await openEventLog(TEST_ID, { rootDir, now: () => clock });
    for (let i = 0; i < 5; i++) {
      clock = 100 + i * 10;
      await log.append({ kind: "user_message", payload: { i } });
    }
    await log.close();

    const all = await collect(log.read());
    expect(all.length).toBe(5);
    expect(all.map((e) => e.ts)).toEqual([100, 110, 120, 130, 140]);

    const sinceOnly = await collect(log.read({ since: 120 }));
    expect(sinceOnly.map((e) => e.ts)).toEqual([120, 130, 140]);

    const untilOnly = await collect(log.read({ until: 120 }));
    expect(untilOnly.map((e) => e.ts)).toEqual([100, 110, 120]);

    const both = await collect(log.read({ since: 110, until: 130 }));
    expect(both.map((e) => e.ts)).toEqual([110, 120, 130]);
  });

  test("read of a never-written log yields zero events", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    const all = await collect(log.read());
    expect(all).toEqual([]);
  });

  test("malformed line throws RuntimeError carrying the line number", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({ kind: "user_message", payload: { i: 1 } });
    // Manually corrupt the file with a bogus trailing line.
    writeFileSync(
      join(rootDir, `${TEST_ID}.jsonl`),
      `{"ts":1,"version":1,"kind":"user_message","payload":{"i":1}}\nNOT JSON\n`,
    );
    await expect(collect(log.read())).rejects.toThrow(/malformed JSON on line 2/);
  });

  test("ignores blank lines without bumping the line counter visibly", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({ kind: "user_message", payload: {} });
    // Append a blank line + a real event manually.
    writeFileSync(
      join(rootDir, `${TEST_ID}.jsonl`),
      `{"ts":1,"version":1,"kind":"user_message","payload":{}}\n\n{"ts":2,"version":1,"kind":"user_message","payload":{}}\n`,
    );
    const all = await collect(log.read());
    expect(all.length).toBe(2);
  });

  test("rejects an invalid session id", async () => {
    const rootDir = newTempRoot();
    await expect(openEventLog("../escape", { rootDir })).rejects.toThrow(/invalid sessionId/);
    await expect(openEventLog("sess_short", { rootDir })).rejects.toThrow(/invalid sessionId/);
  });

  test("creates the root directory if it does not exist", async () => {
    const rootDir = join(newTempRoot(), "deep", "nested", "dir");
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({ kind: "user_message", payload: { ok: true } });
    const all = await collect(log.read());
    expect(all.length).toBe(1);
  });
});

describe("event-log — T7 load", () => {
  test("10 000 appends round-trip cleanly", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });

    const COUNT = 10_000;
    for (let i = 0; i < COUNT; i++) {
      await log.append({ kind: "user_message", payload: { i, padding: "x".repeat(20) } });
    }

    const fullPath = join(rootDir, `${TEST_ID}.jsonl`);
    expect(statSync(fullPath).size).toBeGreaterThan(COUNT * 60);

    const all = await collect(log.read());
    expect(all.length).toBe(COUNT);
    for (let i = 0; i < COUNT; i++) {
      const ev = all[i];
      if (ev === undefined) throw new Error("unreachable");
      expect((ev.payload as { i: number }).i).toBe(i);
    }
  }, 60_000);
});

describe("event-log — cross-tenant fencing (CWE-1230)", () => {
  test("inside tenantA, a log rooted under tenantB fails closed", async () => {
    const tenantsRoot = newTempRoot();
    const tenantA = buildTenant("tenant-a", { tenantsRoot });
    const tenantB = buildTenant("tenant-b", { tenantsRoot });
    // Opening a log rooted under tenantB while tenantA is active resolves a
    // path outside tenantA's sessionRoot, so it fails closed.
    await expect(
      withTenant(tenantA, () => openEventLog(TEST_ID, { rootDir: tenantB.sessionRoot })),
    ).rejects.toThrow(TenancyError);
  });

  test("inside tenantA, a log rooted under tenantA round-trips", async () => {
    const tenantsRoot = newTempRoot();
    const tenantA = buildTenant("tenant-a", { tenantsRoot });
    await withTenant(tenantA, async () => {
      const log = await openEventLog(TEST_ID, { rootDir: tenantA.sessionRoot });
      await log.append({ kind: "user_message", payload: { ok: true } });
      const all = await collect(log.read());
      expect(all.length).toBe(1);
    });
  });

  test("no active tenant — behaviour is unchanged (no fencing)", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({ kind: "user_message", payload: { ok: true } });
    const all = await collect(log.read());
    expect(all.length).toBe(1);
  });
});

describe("event-log — security invariants", () => {
  // The header documents owner-only (0o600) append semantics, mirroring the
  // claude-code sessionStorage precedent. Pin it down so a regression that
  // drops `{ mode: 0o600 }` (widening the transcript to group/other) fails.
  test("the JSONL file is created without group/other access", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({ kind: "user_message", payload: { secret: "transcript" } });
    const mode = statSync(join(rootDir, `${TEST_ID}.jsonl`)).mode & 0o777;
    // No bits set for group (0o070) or other (0o007).
    expect(mode & 0o077).toBe(0);
  });

  // A hostile/corrupt log line carrying a `__proto__` key must round-trip as
  // plain data and must NOT pollute Object.prototype (CWE-1321). readEvents
  // only `JSON.parse`s + yields; it never merges into an existing object, so
  // there is no pollution sink — this guards against a future refactor adding
  // one.
  test("a __proto__ payload does not pollute Object.prototype", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir });
    await log.append({ kind: "user_message", payload: {} });
    writeFileSync(
      join(rootDir, `${TEST_ID}.jsonl`),
      `${JSON.stringify({
        ts: 1,
        version: 1,
        kind: "user_message",
        payload: JSON.parse('{"__proto__":{"polluted":true}}'),
      })}\n`,
    );
    const all = await collect(log.read());
    expect(all.length).toBe(1);
    // The global prototype must remain unpolluted for everyone else.
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  // The sessionId becomes part of the on-disk path; only `sess_<16 hex>` is
  // accepted, so traversal / absolute-path / NUL injection in the id can never
  // reach the filesystem (CWE-22).
  test("rejects traversal, separators, and NUL in the session id", async () => {
    const rootDir = newTempRoot();
    for (const bad of [
      "sess_../../etc/passwd",
      "sess_0123456789abcde/", // 15 hex + slash
      "sess_0123456789abcdeg", // non-hex char
      "sess_0123456789ABCDEF", // uppercase hex not allowed
      "sess_0123456789abcdef0", // 17 hex (too long)
      "sess_\u0000000000000000",
      "../escape",
    ]) {
      await expect(openEventLog(bad, { rootDir })).rejects.toThrow(/invalid sessionId/);
    }
  });
});

describe("event-log — run-scoped handles", () => {
  test("a run-scoped handle writes `run` last on every line; an unscoped one writes the four keys", async () => {
    const rootDir = newTempRoot();
    const scoped = await openEventLog(TEST_ID, {
      rootDir,
      now: () => 1_700_000_000_000,
      run: "run_0123456789abcdefghjkmnpqrs",
    });
    await scoped.append({ kind: "user_message", payload: { content: "a" } });
    await scoped.append({ kind: "run_stamp", payload: { v: 1 } });
    const plain = await openEventLog(TEST_ID, { rootDir, now: () => 1_700_000_000_001 });
    await plain.append({ kind: "user_message", payload: { content: "b" } });
    const lines = readFileSync(join(rootDir, `${TEST_ID}.jsonl`), "utf8")
      .trimEnd()
      .split("\n");
    expect(lines).toEqual([
      JSON.stringify({
        ts: 1_700_000_000_000,
        version: 1,
        kind: "user_message",
        payload: { content: "a" },
        run: "run_0123456789abcdefghjkmnpqrs",
      }),
      JSON.stringify({
        ts: 1_700_000_000_000,
        version: 1,
        kind: "run_stamp",
        payload: { v: 1 },
        run: "run_0123456789abcdefghjkmnpqrs",
      }),
      JSON.stringify({
        ts: 1_700_000_000_001,
        version: 1,
        kind: "user_message",
        payload: { content: "b" },
      }),
    ]);
    const read = await collect(plain.read());
    expect(read.map((e) => e.run)).toEqual([
      "run_0123456789abcdefghjkmnpqrs",
      "run_0123456789abcdefghjkmnpqrs",
      undefined,
    ]);
  });

  test("a run-scoped handle writes the line's `span` after `run`; an unscoped one leaves it out", async () => {
    const rootDir = newTempRoot();
    const span = "0123456789abcdef";
    const scoped = await openEventLog(TEST_ID, {
      rootDir,
      now: () => 1_700_000_000_000,
      run: "run_01",
    });
    await scoped.append({ kind: "span_closed", payload: { v: 1 }, span });
    await scoped.append({ kind: "verdict", payload: { v: 1 } });
    const plain = await openEventLog(TEST_ID, { rootDir, now: () => 1_700_000_000_001 });
    await plain.append({ kind: "user_message", payload: { content: "b" }, span });
    const lines = readFileSync(join(rootDir, `${TEST_ID}.jsonl`), "utf8")
      .trimEnd()
      .split("\n");
    expect(lines).toEqual([
      JSON.stringify({
        ts: 1_700_000_000_000,
        version: 1,
        kind: "span_closed",
        payload: { v: 1 },
        run: "run_01",
        span,
      }),
      JSON.stringify({
        ts: 1_700_000_000_000,
        version: 1,
        kind: "verdict",
        payload: { v: 1 },
        run: "run_01",
      }),
      // The 0.8 line shape, byte for byte.
      JSON.stringify({
        ts: 1_700_000_000_001,
        version: 1,
        kind: "user_message",
        payload: { content: "b" },
      }),
    ]);
    const read = await collect(plain.read());
    expect(read.map((e) => e.span)).toEqual([span, undefined, undefined]);
  });

  test("a span that is not 16 lowercase hex, or is all zeros, is refused on either handle", async () => {
    const rootDir = newTempRoot();
    const scoped = await openEventLog(TEST_ID, { rootDir, run: "run_01" });
    const plain = await openEventLog(TEST_ID, { rootDir });
    for (const bad of [
      "",
      "abc",
      "0123456789ABCDEF",
      "0".repeat(16),
      "0123456789abcdef0",
      "g".repeat(16),
    ]) {
      for (const log of [scoped, plain]) {
        await expect(log.append({ kind: "user_message", payload: {}, span: bad })).rejects.toThrow(
          /invalid span/,
        );
      }
    }
    expect(() => readFileSync(join(rootDir, `${TEST_ID}.jsonl`), "utf8")).toThrow();
  });

  test("a run that does not fit the grammar is refused at open", async () => {
    const rootDir = newTempRoot();
    for (const bad of ["", "a b", "run/../x", "x".repeat(129), "run\nnext", "<b>"]) {
      expect(RUN_REF_RE.test(bad)).toBe(false);
      await expect(openEventLog(TEST_ID, { rootDir, run: bad })).rejects.toThrow(/invalid run/);
    }
    for (const good of ["run_01", "a.b:c-d_e", "x".repeat(128)]) {
      await expect(openEventLog(TEST_ID, { rootDir, run: good })).resolves.toBeDefined();
    }
  });
});

describe("event-log — people events", () => {
  test("people_projected and people_withheld round-trip, ids and counts only", async () => {
    const rootDir = newTempRoot();
    const log = await openEventLog(TEST_ID, { rootDir, now: () => 1_700_000_000_000 });
    const projected: PeopleProjectedPayload = {
      projectionId: "ppj_01",
      slot: "person",
      kind: "personal",
      grant: "pgr_01",
      rev: 2,
      purpose: "communication",
      claimRefs: ["pcl_01"],
      withheld: { count: 1, reasons: ["off-limits"] },
      chars: 120,
    };
    const withheld: PeopleWithheldPayload = { slot: "audience", reason: "no-grant" };
    await log.append({ kind: "people_projected", payload: projected });
    await log.append({ kind: "people_withheld", payload: withheld });
    await log.close();
    const all = await collect(log.read());
    expect(all.map((e) => [e.kind, e.payload])).toEqual([
      ["people_projected", projected],
      ["people_withheld", withheld],
    ]);
  });

  test("a conversation is people-touched iff it holds a people_projected line", () => {
    expect(isPeopleTouched([])).toBe(false);
    expect(isPeopleTouched([{ kind: "user_message" }, { kind: "people_withheld" }])).toBe(false);
    expect(isPeopleTouched([{ kind: "user_message" }, { kind: "people_projected" }])).toBe(true);
    // The same of a text, all of it; words of a message are no such line, and a torn one may be.
    const line = (kind: string, text = "") => `${JSON.stringify({ kind, payload: { text } })}\n`;
    const plain = line("user_message", "what is people_projected?");
    expect(["", plain, `${plain}5\n"people_projected"\n`].map(saysPeopleUse)).toEqual([
      false,
      false,
      false,
    ]);
    // A log says it with one kind, and the trace beside it with the other.
    for (const kind of ["people_projected", "people_context"]) {
      const use = line(kind);
      expect([plain + use, `${plain}${use.slice(0, -4)}`].map(saysPeopleUse)).toEqual([true, true]);
      expect(saysPeopleUse(line("user_message", `<${kind}>`))).toBe(false);
    }
  });
});
