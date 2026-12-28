import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WakeSchedule, armSchedule } from "@crewhaus/durable-execution";
import { CrewhausError } from "@crewhaus/errors";
import {
  type EvaluationFragment,
  evaluationFragmentFromIr,
  registerGateTools,
  wireEvaluation,
} from "@crewhaus/evaluation-service";
import type { IrManagedV0 } from "@crewhaus/ir";
import { TargetEmitError, emitManaged } from "./index";

const ir: IrManagedV0 = {
  version: 0,
  name: "hello-managed",
  target: "managed",
  agent: {
    model: "claude-sonnet-4-6",
    instructions: "You are a managed-daemon agent.",
  },
  tenants: [
    {
      id: "tenant-a",
      budget: { maxInputTokens: 100_000, maxOutputTokens: 20_000 },
    },
    {
      id: "tenant-b",
      budget: { maxInputTokens: 50_000, maxOutputTokens: 10_000 },
    },
  ],
  permissions: { rules: [] },
  compaction: {},
};

describe("emitManaged", () => {
  test("returns agent.ts + daemon.ts + the generated README.md (item 42)", () => {
    const bundle = emitManaged(ir);
    const paths = bundle.files.map((f) => f.path).sort();
    expect(paths).toEqual(["README.md", "agent.ts", "daemon.ts"]);
  });

  test("readme: false restores the two-file bundle (item 42 opt-out)", () => {
    const bundle = emitManaged(ir, { readme: false });
    expect(bundle.files.map((f) => f.path).sort()).toEqual(["agent.ts", "daemon.ts"]);
  });

  test("daemon.ts wires gateway-server with the signing secret managed-runs resolves", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(daemon).toContain("CREWHAUS_GATEWAY_JWT_SECRET");
    expect(daemon).toContain("createGatewayServer");
    expect(daemon).toContain(
      "const JWT_SECRET = resolveGatewaySecret({ cwd: process.cwd(), env: process.env });",
    );
    expect(daemon).toContain("  jwtSecret: JWT_SECRET,");
  });

  test("daemon.ts emits per-tenant overrides for both tenants", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts");
    expect(daemon?.content).toContain('"tenant-a"');
    expect(daemon?.content).toContain('"tenant-b"');
    expect(daemon?.content).toContain("100000");
    expect(daemon?.content).toContain("50000");
  });

  test("daemon.ts wires graceful SIGTERM/SIGINT handlers", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts");
    expect(daemon?.content).toContain("SIGTERM");
    expect(daemon?.content).toContain("SIGINT");
  });

  test("daemon.ts wires a pluggable budget store into the gateway (ops #36)", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(daemon).toContain('import { createBudgetStore } from "@crewhaus/durable-state"');
    expect(daemon).toContain("CREWHAUS_BUDGET_STORE");
    expect(daemon).toContain('createBudgetStore(process.env.CREWHAUS_BUDGET_STORE ?? "memory")');
    // The SAME store instance must reach the gateway (budget enforcement)
    // and the janitor (crash-leaked reservation cleanup).
    expect(daemon).toContain("budgetStore: BUDGET_STORE");
  });

  test("daemon.ts boots the self-heal janitor with tenant session roots (ops #36)", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(daemon).toContain('import { createJanitor } from "@crewhaus/runtime-core"');
    expect(daemon).toContain("createJanitor({");
    expect(daemon).toContain("budgetStore: BUDGET_STORE");
    expect(daemon).toContain(
      "sessionRootDirs: Object.values(tenantOverrides).map((t) => t.sessionRoot)",
    );
    // Boot-time runOnce, env kill-switch, and configurable hourly interval.
    expect(daemon).toContain('process.env.CREWHAUS_JANITOR !== "0"');
    expect(daemon).toContain("await janitor.runOnce()");
    // control.v1 hoisted the interval into a named const so the janitor's
    // cadence can be reported on /control/v1/status.
    expect(daemon).toContain(
      "const JANITOR_INTERVAL_MS = Number(process.env.CREWHAUS_JANITOR_INTERVAL_MS ?? 3_600_000);",
    );
    expect(daemon).toContain("janitor.start(JANITOR_INTERVAL_MS);");
    // Both signal handlers halt the interval, and so does the control.v1 drain.
    expect(daemon.split("janitor.stop();").length - 1).toBe(3);
  });

  test("daemon.ts janitor honors .crewhaus/retention.json (ops-review F2)", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    // The SAME loader the retention CLI uses, so the two paths cannot drift.
    expect(daemon).toContain(
      'import { loadRetentionConfig } from "@crewhaus/data-retention-engine"',
    );
    expect(daemon).toContain("await loadRetentionConfig(process.cwd())");
    expect(daemon).toContain("sessionTtlDays: RETENTION_TTL_DAYS");
    expect(daemon).toContain("pinnedSessionIds: RETENTION_PINS");
    // A malformed config fails safe: eviction disabled, daemon keeps serving.
    expect(daemon).toContain("RETENTION_TTL_DAYS = Number.POSITIVE_INFINITY");
    expect(daemon).toContain("janitor session eviction disabled");
  });

  test("daemon.ts janitor sweeps fallback tenants via TENANTS_ROOT (ops-review F6)", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    // gateway-server's buildTenant fallback serves arbitrary authenticated
    // tenants — the janitor must re-enumerate the parent of all tenant roots,
    // not just the spec-declared overrides.
    expect(daemon).toContain("tenantsRootDir: TENANTS_ROOT");
  });

  test("daemon.ts reservation clear is boot-only with a multi-writer opt-out (ops-review F3)", () => {
    const bundle = emitManaged(ir);
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    // CREWHAUS_JANITOR_CLEAR_RESERVATIONS=0 must remove the budget store from
    // the janitor entirely (no clear ever happens).
    expect(daemon).toContain('process.env.CREWHAUS_JANITOR_CLEAR_RESERVATIONS !== "0"');
    expect(daemon).toContain("? { budgetStore: BUDGET_STORE }");
    // The comments must not oversell multi-writer sqlite sharing: boot-clear
    // is scoped to single-writer deployments by durable-state's contract.
    expect(daemon).toContain("SINGLE-writer");
    expect(daemon).toContain("CREWHAUS_JANITOR_CLEAR_RESERVATIONS=0");
  });

  test("agent.ts has runOneTurn signature with tenantId + sessionId + input", () => {
    const bundle = emitManaged(ir);
    const agent = bundle.files.find((f) => f.path === "agent.ts");
    expect(agent?.content).toContain("runOneTurn");
    expect(agent?.content).toContain("tenantId");
    expect(agent?.content).toContain("sessionId");
  });

  test("includes the standard generated header in every code file", () => {
    const bundle = emitManaged(ir);
    for (const f of bundle.files.filter((x) => x.path.endsWith(".ts"))) {
      expect(f.content).toContain("DO NOT EDIT");
    }
    // The README carries its own generation marker instead.
    const readme = bundle.files.find((f) => f.path === "README.md");
    expect(readme?.content).toContain("Generated by CrewHaus");
  });
});

describe("emitManaged — builtin tools + tool_config (loop contract 0.4, Batch F, G81)", () => {
  const agentOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "agent.ts")?.content ?? "";

  test("registers spec tools on defaultCatalog at module load and unions them per turn", () => {
    const c = agentOf({ ...ir, tools: ["webSearch", "read"] });
    expect(c).toContain('import { defaultCatalog } from "@crewhaus/tool-catalog";');
    expect(c).toContain('import { read } from "@crewhaus/tool-fs";');
    expect(c).toContain('import { webSearch } from "@crewhaus/tool-web";');
    expect(c).toContain("defaultCatalog.register(webSearch);");
    expect(c).toContain("defaultCatalog.register(read);");
    // No memory fabric on this fixture → the per-turn tool set IS the catalog.
    expect(c).toContain("tools: defaultCatalog.list(),");
  });

  test("applies tool_config inits before the register call (fetch)", () => {
    const c = agentOf({
      ...ir,
      tools: ["fetch"],
      toolConfigs: { fetch: { allowedHosts: ["api.example.com"] } },
    });
    expect(c).toMatch(/import \{ fetch, registerFetchConfig \} from "@crewhaus\/tool-fetch";/);
    expect(c).toContain('registerFetchConfig({"allowedHosts":["api.example.com"]});');
    const initIdx = c.indexOf("registerFetchConfig(");
    const regIdx = c.indexOf("defaultCatalog.register(fetch);");
    expect(initIdx).toBeGreaterThan(-1);
    expect(regIdx).toBeGreaterThan(initIdx);
  });

  test("a shared initSymbol (python/javascript/shell) is emitted exactly once", () => {
    const c = agentOf({
      ...ir,
      tools: ["python", "javascript", "shell"],
      toolConfigs: { codeExecution: { image: "python:3.12" } },
    });
    // The config registrar is CALLED exactly once even though three tools share it.
    expect(c.split("registerCodeExecutionConfig(").length - 1).toBe(1);
    expect(c).toContain('registerCodeExecutionConfig({"image":"python:3.12"});');
    // …and all three tool exports register.
    expect(c).toContain("defaultCatalog.register(python);");
    expect(c).toContain("defaultCatalog.register(javascript);");
    expect(c).toContain("defaultCatalog.register(shell);");
  });

  test("tools union with the per-turn memory tools when the memory fabric is on", () => {
    const c = agentOf({
      ...ir,
      tools: ["webSearch"],
      memory: { enabled: true, wiki: { enabled: true } },
    });
    expect(c).toContain("defaultCatalog.register(webSearch);");
    expect(c).toContain("tools: [...__memTools, ...defaultCatalog.list()],");
  });

  test("an unknown tool throws TargetEmitError naming the offender", () => {
    expect(() => emitManaged({ ...ir, tools: ["nopeTool"] })).toThrow(TargetEmitError);
    try {
      emitManaged({ ...ir, tools: ["nopeTool"] });
    } catch (e) {
      expect((e as Error).message).toContain('unknown tool "nopeTool"');
      expect((e as Error).message).toContain("crewhaus tools search");
    }
  });

  test("code-execution tools wire sandboxAvailable, so the floor can let them run (shape-reach#5)", () => {
    const c = agentOf({ ...ir, tools: ["python"] });
    expect(c).toContain("sandboxAvailable: sandboxAvailableFromEnv(),");
    expect(agentOf({ ...ir, tools: ["read"] })).not.toContain("sandboxAvailable");
  });

  test("a 0.7.0 builtin resolves on managed", () => {
    const c = agentOf({ ...ir, tools: ["gitStatus"] });
    expect(c).toContain('import { gitStatus } from "@crewhaus/tool-git";');
    expect(c).toContain("defaultCatalog.register(gitStatus);");
  });

  test("no tools block → no catalog wiring beyond thredz/knowledge (byte-stable)", () => {
    const c = agentOf(ir);
    expect(c).not.toContain("defaultCatalog.register(");
    expect(c).not.toContain("@crewhaus/tool-fs");
    expect(c).not.toContain("@crewhaus/tool-web");
  });
});

describe("emitManaged — schedule wake loop (loop contract 0.4, Batch F, ITEM 7)", () => {
  const daemonOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "daemon.ts")?.content ?? "";
  /** The object form's block: from its comment to the armed line. */
  const blockOf = (daemon: string): string => {
    const from = daemon.indexOf(
      "// Loop contract 0.4 (Batch F, temporal contract) — schedule: wake loop.",
    );
    const to = daemon.indexOf("[schedule] wake armed", from);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    return daemon.slice(from, to);
  };
  /** The wake schedule the daemon arms, read back from the emitted literal. */
  const specOf = (daemon: string): WakeSchedule => {
    const m = daemon.match(/const __scheduleSpec = (\{[^\n]*\}) as const;/);
    expect(m).not.toBeNull();
    return JSON.parse(m?.[1] ?? "{}") as WakeSchedule;
  };
  /** Arm `spec` under a fake clock and injected timers; advance until `wakes` wakes or `untilMs`. */
  const runUnderFakeClock = async (spec: WakeSchedule, startMs: number, untilMs: number) => {
    let now = startMs;
    const timers: Array<{ at: number; fn: () => void; ms: number }> = [];
    const set: number[] = [];
    const wakes: number[] = [];
    const armed = armSchedule(spec, {
      now: () => now,
      rand: () => 0.5,
      setTimer: (fn, ms) => {
        set.push(ms);
        const timer = { at: now + ms, fn, ms };
        timers.push(timer);
        return timer;
      },
      clearTimer: () => {},
      onWake: () => {
        wakes.push(now);
      },
    });
    while (timers.length > 0) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift() as { at: number; fn: () => void };
      if (next.at > untilMs) break;
      now = next.at;
      next.fn();
      // Let the async wake settle and re-arm.
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    armed.cancel();
    return { wakes, set };
  };

  test("an interval arms durable-execution's armSchedule, fanning out per declared tenant", () => {
    const daemon = daemonOf({ ...ir, schedule: { kind: "interval", everyMs: 3_600_000 } });
    expect(daemon).toContain('import { armSchedule } from "@crewhaus/durable-execution";');
    expect(daemon).toContain(
      'const __scheduleSpec = {"kind":"interval","everyMs":3600000} as const;',
    );
    expect(daemon).toContain("__schedule = armSchedule(__scheduleSpec, {");
    expect(daemon).toContain("for (const __tenantId of Object.keys(TENANT_OVERRIDES))");
    expect(daemon).toContain('if (process.env.CREWHAUS_SCHEDULE !== "0")');
    // Fresh session per tick + classified error handling keeps the daemon up.
    expect(daemon).toContain('const __sessionId = `sess_${randomBytes(8).toString("hex")}`;');
    expect(daemon).toContain("if (isRunFailedError(__err)) {");
    // Cancelled by both signal handlers AND the control.v1 drain step.
    expect(daemon.split("__schedule?.cancel();").length - 1).toBe(3);
  });

  test("the schedule block sets no timer of its own", () => {
    for (const schedule of [
      { kind: "interval" as const, everyMs: 6_000, jitterMs: 500 },
      { kind: "cron" as const, cron: "0 */6 * * *", timezone: "America/New_York", jitterMs: 500 },
    ]) {
      const block = blockOf(daemonOf({ ...ir, schedule }));
      expect(block).not.toContain("setInterval(");
      expect(block).not.toContain("setTimeout(");
      expect(block).toContain("armSchedule(");
    }
  });

  test("jitter rides the wake literal", () => {
    const daemon = daemonOf({
      ...ir,
      schedule: { kind: "interval", everyMs: 6_000, jitterMs: 500 },
    });
    expect(specOf(daemon)).toEqual({ kind: "interval", everyMs: 6_000, jitterMs: 500 });
  });

  test("a cron carries its time zone, and the armed line is one JSON literal", () => {
    const daemon = daemonOf({
      ...ir,
      schedule: { kind: "cron", cron: "0 */6 * * *", timezone: "America/New_York" },
    });
    expect(specOf(daemon)).toEqual({
      kind: "cron",
      cron: "0 */6 * * *",
      timezone: "America/New_York",
    });
    expect(daemon).toContain(
      'console.error("[schedule] wake armed (cron \\"0 */6 * * *\\" America/New_York)");',
    );
    expect(daemon).toContain('cadence: "cron \\"0 */6 * * *\\" America/New_York",');
    // With no time zone declared, the cron is read in UTC.
    const utc = daemonOf({ ...ir, schedule: { kind: "cron", cron: "0 9 * * 1" } });
    expect(utc).toContain('cadence: "cron \\"0 9 * * 1\\" UTC",');
  });

  test("a Monday 09:00 Berlin cron first wakes at 08:00Z in winter", async () => {
    const daemon = daemonOf({
      ...ir,
      schedule: { kind: "cron", cron: "0 9 * * 1", timezone: "Europe/Berlin" },
    });
    const start = Date.parse("2026-01-05T00:00:00.000Z");
    const { wakes } = await runUnderFakeClock(specOf(daemon), start, start + 86_400_000);
    expect(wakes.map((at) => new Date(at).toISOString())).toEqual(["2026-01-05T08:00:00.000Z"]);
  });

  test("a 30-day interval sets no timer past the largest one a timer holds, and wakes once at 30 days", async () => {
    const daemon = daemonOf({ ...ir, schedule: { kind: "interval", everyMs: 30 * 86_400_000 } });
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const { wakes, set } = await runUnderFakeClock(
      specOf(daemon),
      start,
      start + 30 * 86_400_000 + 1,
    );
    expect(set.length).toBeGreaterThan(1);
    expect(Math.max(...set)).toBeLessThanOrEqual(2_147_483_647);
    expect(wakes).toEqual([start + 30 * 86_400_000]);
  });

  test("a cron outside the cron characters is refused before anything renders", () => {
    for (const cron of ["0 9 * * 1`", "${globalThis.x=1} * * * *", '0 9 * * 1"); evil("']) {
      expect(() => emitManaged({ ...ir, schedule: { kind: "cron", cron } })).toThrow(TypeError);
    }
  });

  test("the schedule instructions default when the spec omits them, else ride verbatim", () => {
    const dflt = daemonOf({ ...ir, schedule: { kind: "interval", everyMs: 1000 } });
    expect(dflt).toContain("Scheduled wake tick — check for due work and act on it.");
    const custom = daemonOf({
      ...ir,
      schedule: { kind: "interval", everyMs: 1000, instructions: "sweep the outbox" },
    });
    expect(custom).toContain('const __SCHEDULE_INSTRUCTIONS = "sweep the outbox";');
  });

  test("no schedule block → no wake-loop codegen (byte-stable)", () => {
    const daemon = daemonOf(ir);
    expect(daemon).not.toContain("__scheduleSpec");
    expect(daemon).not.toContain("armSchedule");
    expect(daemon).not.toContain("CREWHAUS_SCHEDULE");
  });
});

describe("emitManaged — named schedule lanes (#514)", () => {
  // A quote, a backtick, `${x}` and a newline: the prompt must reach the
  // output only as a quoted literal.
  const TRICKY = 'Write the "weekly" report: `totals` for ${x}\nthen stop.';
  const withLanes: IrManagedV0 = {
    ...ir,
    scheduleLanes: [
      { name: "discovery", kind: "interval", everyMs: 7_200_000 },
      {
        name: "weekly-report",
        kind: "cron",
        cron: "0 17 * * 5",
        timezone: "Europe/Berlin",
        jitterMs: 60_000,
        instructions: TRICKY,
      },
    ],
  };
  const daemon = emitManaged(withLanes).files.find((f) => f.path === "daemon.ts")?.content ?? "";
  const count = (needle: string): number => daemon.split(needle).length - 1;

  test("each lane is its own control lane, in name order, armed by one armScheduleLanes call", () => {
    const discovery = daemon.indexOf('lane: "schedule:discovery"');
    const weekly = daemon.indexOf('lane: "schedule:weekly-report"');
    expect(discovery).toBeGreaterThan(-1);
    expect(weekly).toBeGreaterThan(discovery);
    expect(count("armScheduleLanes(")).toBe(1);
    expect(daemon).not.toContain('lane: "schedule",');
    expect(daemon).toContain('import { armScheduleLanes } from "@crewhaus/durable-execution";');
    expect(daemon).not.toContain("nextWakeDelayMs");
    expect(count('__scheduleLanesArmed?.nextAt("discovery")')).toBe(1);
    expect(count('__scheduleLanesArmed?.nextAt("weekly-report")')).toBe(1);
    // The lane form arms its lanes only, never the object form's single loop.
    expect(daemon).not.toContain("__scheduleSpec");
  });

  test("a lane id appears only inside a JSON string literal", () => {
    for (const id of ["schedule:discovery", "schedule:weekly-report"]) {
      expect(count(id)).toBeGreaterThan(0);
      expect(count(id)).toBe(count(JSON.stringify(id)));
    }
    expect(daemon).toContain('const __laneId = "schedule:discovery";');
    expect(daemon).toContain('const __laneId = "schedule:weekly-report";');
    expect(count("formatRunFailure(__report, { prefix: `[${__laneId}]` })")).toBe(2);
  });

  test("arming stays behind CREWHAUS_SCHEDULE, and each lane fans out per tenant", () => {
    const guard = daemon.indexOf('if (process.env.CREWHAUS_SCHEDULE !== "0") {');
    expect(guard).toBeGreaterThan(-1);
    expect(daemon.indexOf("armScheduleLanes(", guard)).toBeGreaterThan(guard);
    expect(count("for (const __tenantId of Object.keys(TENANT_OVERRIDES))")).toBe(2);
    expect(daemon).toContain("input: __scheduleLanes[0].instructions,");
    expect(daemon).toContain("input: __scheduleLanes[1].instructions,");
    expect(count("ownsSession: false,")).toBeGreaterThanOrEqual(2);
    expect(daemon).toContain('"Scheduled wake tick — check for due work and act on it."');
    // Drain and both signal handlers cancel every lane.
    expect(count("__scheduleLanesArmed?.cancel();")).toBe(3);
  });

  test("the prompt appears only as a quoted literal, and the file parses", () => {
    expect(count(JSON.stringify(TRICKY))).toBe(1);
    expect(count("${x}")).toBe(1);
    expect(daemon).not.toContain(TRICKY);
    expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(daemon)).not.toThrow();
  });

  test("no lanes → nothing of the lane form is emitted", () => {
    const plain = emitManaged(ir).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(plain).not.toContain("__scheduleLanes");
    expect(plain).not.toContain("armScheduleLanes");
  });
});

describe("emitManaged — a scheduled turn runs in its tenant's scope", () => {
  const daemonOf = (over: Partial<IrManagedV0>): string =>
    emitManaged({ ...ir, ...over }).files.find((f) => f.path === "daemon.ts")?.content ?? "";
  /** The wrap, up to the turn it holds. */
  const WRAPPED =
    /await withTenant\(__tenant, \(\) =>\s+managedRuns\.runScheduled\(\{\s+tenant: __tenant,\s+sessionId: __sessionId,\s+turn: \(runContext, log\) =>\s+runOneTurn\(\{/g;
  const countOf = (text: string, needle: RegExp | string): number => text.split(needle).length - 1;

  test("the single lane and every named lane hold their turn inside withTenant, through managed-runs", () => {
    const lanes: Array<[Partial<IrManagedV0>, number]> = [
      [{ schedule: { kind: "interval", everyMs: 60_000 } }, 1],
      [
        {
          scheduleLanes: [
            { name: "discovery", kind: "interval", everyMs: 60_000 },
            { name: "weekly", kind: "interval", everyMs: 120_000 },
          ],
        },
        2,
      ],
    ];
    const plain = countOf(daemonOf({}), "runOneTurn(");
    expect(plain).toBeGreaterThan(0);
    for (const [over, turns] of lanes) {
      for (const memory of [{}, { continuity: { plan: true } } as Partial<IrManagedV0>]) {
        const daemon = daemonOf({ ...over, ...memory });
        expect(countOf(daemon, WRAPPED)).toBe(turns);
        // No other turn is emitted for a lane.
        expect(countOf(daemon, "runOneTurn(") - plain).toBe(turns);
        expect(
          countOf(
            daemon,
            "extraOptions: { runContext, justificationAuditSink: log, egressAuditSink: log },",
          ),
        ).toBe(turns);
        // A failed turn's report is written as the daemon's log shows it, and no other way.
        expect(countOf(daemon, "const __report = reportForLog(__err.report, __tenant);")).toBe(
          turns,
        );
        expect(countOf(daemon, "formatRunFailure(__report, { prefix: ")).toBe(turns);
        expect(daemon).not.toContain("formatRunFailure(__err.report");
        expect(daemon).toContain("createManagedRuns, reportForLog, resolveGatewaySecret }");
        expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(daemon)).not.toThrow();
      }
    }
  });

  test("a spec with no schedule emits no scheduled run", () => {
    expect(daemonOf({})).not.toContain("runScheduled");
    expect(daemonOf({})).not.toContain("reportForLog");
  });

  test("a federated call is run by managed-runs, for the tenant it is dispatched to", () => {
    const daemon = daemonOf({});
    expect(
      countOf(
        daemon,
        `const reply = await managedRuns.runFederated({
            tenant: fedTenant,
            input: ctx.envelope.payload,
          });
          return { reply };`,
      ),
    ).toBe(1);
    expect(countOf(daemon, "runFederated(")).toBe(1);
    // Who may call is the library's gate, with and without `feedback:`.
    for (const over of [{}, { feedback: {} } as Partial<IrManagedV0>]) {
      expect(daemonOf(over)).toMatch(
        /import \{ createGatewayServer,.* federationPeerGate,.* \} from "@crewhaus\/gateway-server";/,
      );
    }
    expect(countOf(daemon, "authorize: federationPeerGate({")).toBe(1);
    expect(countOf(daemon, "        proxySecret: FED_PROXY_SECRET,")).toBe(1);
    // The one turn a daemon with no schedule holds is managed-runs' `executeTurn`.
    expect(countOf(daemon, "runOneTurn(")).toBe(1);
  });
});

describe("emitManaged — resume-path idempotency (loop contract 0.4, Batch F, ITEM 7)", () => {
  const daemonOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "daemon.ts")?.content ?? "";

  test("runs.continue with a prior sessionId reseats history; managed-runs dedupes the resume", () => {
    const daemon = daemonOf(ir);
    // The turn takes `isResume` from managed-runs, which keeps the resume cache.
    expect(daemon).toContain(
      "  executeTurn: async ({ tenant, sessionId, input, isResume, runContext, log }) => ({",
    );
    expect(daemon).toContain("...(isResume ? { resume: { sessionId } } : {}),");
    expect(daemon).not.toContain("@crewhaus/idempotency-keys");
    expect(daemon).not.toContain("RESUME_IDEM_STORE");
    expect(daemon).not.toContain("withIdempotency");
  });

  test("the audit sinks + runContext still ride the resume-aware extraOptions", () => {
    const daemon = daemonOf(ir);
    const optIdx = daemon.indexOf("extraOptions: {");
    expect(optIdx).toBeGreaterThan(-1);
    expect(daemon.indexOf("justificationAuditSink: log,")).toBeGreaterThan(optIdx);
    expect(daemon.indexOf("egressAuditSink: log,")).toBeGreaterThan(optIdx);
  });
});

describe("emitManaged — permission wiring for the tools the target installs itself", () => {
  const agentOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "agent.ts")?.content ?? "";

  // What the compiler produces for a managed spec that declares NO
  // `continuity:` block — continuity is default-on, so the memory fabric (and
  // its FocusRead/PlanRead/… tool surface) is wired without the spec asking.
  const withContinuity: IrManagedV0 = {
    ...ir,
    continuity: { plan: true, proof: "ladder", ledger: true, handoff: true, scope: "spec" },
  };

  test("the fabric's own tools are granted, so a spec with no permissions block still works", () => {
    const agent = agentOf(withContinuity);
    // The grant is derived from the very array the fabric registered into —
    // not a hard-coded tool list that can drift from what wireMemory wires.
    expect(agent).toContain("const __memToolRules: PermissionRule[] = __memTools.map((t) => ({");
    expect(agent).toContain('type: "alwaysAllow",');
    expect(agent).toContain("pattern: t.name,");
    expect(agent).toContain("builtin: [...BUILTIN_DEFAULT_RULES, ...__memToolRules],");
    expect(agent).toContain('import { BUILTIN_DEFAULT_RULES } from "@crewhaus/permission-engine";');
    expect(agent).toContain('import type { PermissionRule } from "@crewhaus/permission-engine";');
    // Declared before the runChatLoop call that consumes it.
    expect(agent.indexOf("const __memToolRules")).toBeLessThan(
      agent.indexOf("return await runChatLoop({"),
    );
  });

  test("the grant covers exactly the tool set handed to the model", () => {
    const agent = agentOf(withContinuity);
    // `tools:` and the rule mapping read the same array, so every tool the
    // model can see has a matching allowance and nothing else is widened.
    expect(agent).toContain("tools: __memTools,");
    expect(agent).toContain("__memTools.map((t) => ({");
  });

  test("the grant sits at the builtin layer so a spec rule overrides it", () => {
    // builtin is the LOWEST-priority source in permission-engine's
    // SOURCE_PRIORITY, so a spec-declared rule on the same tool wins.
    const agent = agentOf({
      ...withContinuity,
      permissions: { rules: [{ type: "alwaysDeny", pattern: "FocusWrite" }] },
    });
    expect(agent).toContain('{ type: "alwaysDeny", pattern: "FocusWrite", source: "yaml" },');
    expect(agent).toContain("builtin: [...BUILTIN_DEFAULT_RULES, ...__memToolRules],");
    expect(agent.indexOf("yaml: [")).toBeLessThan(agent.indexOf("builtin: ["));
  });

  test("spec-declared permissions.mode and permissions.rules reach runChatLoop", () => {
    const agent = agentOf({
      ...ir,
      permissions: {
        mode: "auto",
        rules: [
          { type: "alwaysAllow", pattern: "Read" },
          { type: "alwaysDeny", pattern: "Bash(rm**)" },
        ],
      },
    });
    expect(agent).toContain('permissionMode: "auto",');
    expect(agent).toContain('{ type: "alwaysAllow", pattern: "Read", source: "yaml" },');
    expect(agent).toContain('{ type: "alwaysDeny", pattern: "Bash(rm**)", source: "yaml" },');
  });

  test("spec permissions without a memory fabric never reference __memToolRules", () => {
    // `__memToolRules` only exists inside the fabric block; emitting a
    // reference to it without the fabric would be a ReferenceError at boot.
    const agent = agentOf({
      ...ir,
      permissions: { mode: "default", rules: [{ type: "alwaysAllow", pattern: "Read" }] },
    });
    expect(agent).toContain("builtin: BUILTIN_DEFAULT_RULES,");
    expect(agent).not.toContain("__memToolRules");
  });

  test("no fabric and no permissions block emits no permission wiring at all", () => {
    const agent = agentOf(ir);
    expect(agent).not.toContain("permissionRules");
    expect(agent).not.toContain("permissionMode");
    expect(agent).not.toContain("@crewhaus/permission-engine");
    // The approvals wiring is deliberately NOT part of this — it is
    // unconditional, precisely because this is the spec where every unmatched
    // tool falls through to `ask`.
    expect(agent).toContain("approvals: { store: __approvals");
  });

  test("Bun.Transpiler parses the emitted agent.ts with the permission wiring", () => {
    const t = new Bun.Transpiler({ loader: "ts" });
    expect(() =>
      t.transformSync(
        agentOf({
          ...withContinuity,
          permissions: { mode: "default", rules: [{ type: "alwaysAllow", pattern: "Read" }] },
        }),
      ),
    ).not.toThrow();
  });
});

describe("emitManaged — G11 headless `ask` parks instead of collapsing to a deny", () => {
  const agentOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "agent.ts")?.content ?? "";

  const withContinuity: IrManagedV0 = {
    ...ir,
    continuity: { plan: true, proof: "ladder", ledger: true, handoff: true, scope: "spec" },
  };

  test("both halves of the park contract reach runChatLoop", () => {
    // runtime-core parks only when BOTH are present (`approvals !== undefined
    // && askMode === "pause"`), so asserting one without the other would pass
    // while ask_mode stayed inert.
    const agent = agentOf(ir);
    expect(agent).toContain('askMode: "pause",');
    expect(agent).toContain('approvals: { store: __approvals, surface: "managed" },');
    expect(agent).toContain(
      'import { createPendingApprovalStore, resolveSessionRootDir } from "@crewhaus/runtime-core";',
    );
    expect(agent).toContain("const __approvalRoot = resolveSessionRootDir(undefined);");
    expect(agent).toContain("__approvalRoot !== undefined ? { rootDir: __approvalRoot } : {},");
  });

  test("an absent permissions.askMode emits the safe `pause` default", () => {
    // The IR carries askMode only when the spec sets it; the emitter, not the
    // bundle, resolves the default — a compiled bundle parses no --ask-mode.
    expect(ir.permissions.askMode).toBeUndefined();
    expect(agentOf(ir)).toContain('askMode: "pause",');
  });

  test("permissions.ask_mode: deny emits the deny mode AND still wires the store", () => {
    // The store is passed under "deny" too: runtime-core picks between "(no
    // approvals store wired)" and 'ask_mode: "deny"' by testing whether a
    // store was supplied, so withholding it would blame missing plumbing for a
    // deliberate operator choice. It never parks, so it never writes.
    const agent = agentOf({ ...ir, permissions: { rules: [], askMode: "deny" } });
    expect(agent).toContain('askMode: "deny",');
    expect(agent).toContain('approvals: { store: __approvals, surface: "managed" },');
  });

  test("the store is built PER TURN, inside runOneTurn, not at module scope", () => {
    // Every turn runs inside the request's withTenant, and the store root is
    // resolved from the ACTIVE tenant. A module-scope store would resolve once
    // outside any tenant scope and pool every tenant's parked approvals —
    // which echo the raw tool input — into the process-global directory.
    const agent = agentOf(withContinuity);
    const turnIdx = agent.indexOf("export async function runOneTurn(");
    const storeIdx = agent.indexOf("const __approvals = createPendingApprovalStore(");
    const callIdx = agent.indexOf("return await runChatLoop({");
    expect(turnIdx).toBeGreaterThan(-1);
    expect(storeIdx).toBeGreaterThan(turnIdx);
    expect(storeIdx).toBeLessThan(callIdx);
  });

  test("a host can still override both fields through extraOptions", () => {
    const agent = agentOf(ir);
    expect(agent.indexOf("approvals: { store: __approvals")).toBeLessThan(
      agent.indexOf("...(args.extraOptions ?? {}),"),
    );
  });

  test("Bun.Transpiler parses the emitted agent.ts with the approvals wiring", () => {
    const t = new Bun.Transpiler({ loader: "ts" });
    // Both shapes: no fabric / no permissions block (where the permissions
    // renderer emits nothing at all) and the full fabric + deny mode.
    expect(() => t.transformSync(agentOf(ir))).not.toThrow();
    expect(() =>
      t.transformSync(agentOf({ ...withContinuity, permissions: { rules: [], askMode: "deny" } })),
    ).not.toThrow();
  });
});

describe("emitManaged — the default session id", () => {
  test("is minted by managed-runs, never by the emitted daemon", () => {
    const daemon = emitManaged(ir).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(daemon).toContain("createManagedRuns({");
    expect(daemon).not.toContain("const sessionId = p.sessionId");
    expect(daemon).not.toContain("p.input");
  });
});

describe("emitManaged — a generated signing secret", () => {
  const daemonOf = (over: Partial<IrManagedV0> = {}): string =>
    emitManaged({ ...ir, ...over }).files.find((f) => f.path === "daemon.ts")?.content ?? "";

  test("is resolved once by managed-runs, before anything listens", () => {
    const daemon = daemonOf();
    const resolved = daemon.indexOf(
      "resolveGatewaySecret({ cwd: process.cwd(), env: process.env })",
    );
    expect(resolved).toBeGreaterThan(-1);
    expect(daemon.indexOf("resolveGatewaySecret(", resolved + 1)).toBe(-1);
    expect(resolved).toBeLessThan(daemon.indexOf("await gateway.listen(PORT, HOST);"));
    expect(daemon).toContain(
      'import { checkFederationDeploymentId, createManagedRuns, resolveGatewaySecret } from "@crewhaus/gateway-server/managed-runs";',
    );
    // The bootstrap itself is the library's: no file is written from here.
    expect(daemon).not.toContain("writeFileSync");
    expect(daemon).not.toContain("export CREWHAUS_GATEWAY_JWT_SECRET=${");
  });

  test("the module names each specifier once, a feedback block's fs names included", () => {
    for (const over of [{}, { feedback: { modality: "binary" as const } }]) {
      const specifiers = daemonOf(over)
        .split("\n")
        .map((line) => /^import .* from "([^"]+)";$/.exec(line)?.[1])
        .filter(
          (spec): spec is string => spec !== undefined && spec !== "@crewhaus/feedback-distill",
        );
      expect(specifiers.length).toBeGreaterThan(10);
      expect(specifiers.filter((spec, i) => specifiers.indexOf(spec) !== i)).toEqual([]);
    }
    expect(daemonOf({ feedback: { modality: "binary" } })).toContain(
      'import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";',
    );
  });
});

describe("emitManaged — the deployment's own id", () => {
  test("every bundle asks whether it is reserved before the secret is resolved, and ends the boot with exit 21", () => {
    const over: Array<Partial<IrManagedV0>> = [{}, { tools: ["read"] }];
    for (const each of over) {
      const daemon =
        emitManaged({ ...ir, ...each }).files.find((f) => f.path === "daemon.ts")?.content ?? "";
      const check = daemon.indexOf(
        "const __federationRefusal = checkFederationDeploymentId(process.env);\nif (__federationRefusal !== undefined) {\n  console.error(__federationRefusal);\n  process.exit(21);\n}",
      );
      const secret = daemon.indexOf("const JWT_SECRET =");
      expect(check).toBeGreaterThan(-1);
      expect(secret).toBeGreaterThan(-1);
      expect(check).toBeLessThan(secret);
    }
  });
});

describe("emitManaged — where the tenants root belongs", () => {
  const CHECK =
    "const __rootRefusal = checkTenantsRoot({ cwd: process.cwd(), tenantsRoot: TENANTS_ROOT });";
  const daemonOf = (over: Partial<IrManagedV0> = {}): string =>
    emitManaged({ ...ir, ...over }).files.find((f) => f.path === "daemon.ts")?.content ?? "";

  test.each([
    ["read", "takes a path"],
    ["grep", "takes a path beside its pattern"],
    ["bash", "runs a command"],
    ["readLines", "declares no operative argument"],
    ["tailFile", "declares no operative argument"],
    ["sqlQuery", "declares no operative argument"],
  ])("%s declared (%s): the boot refuses a root inside the harness with exit 21", (tool) => {
    const daemon = daemonOf({ tools: [tool] });
    expect(daemon).toContain(CHECK);
    expect(daemon).toContain(
      "if (__rootRefusal !== undefined) {\n  console.error(__rootRefusal);\n  process.exit(21);\n}",
    );
    expect(daemon).toContain(
      'import { checkFederationDeploymentId, checkTenantsRoot, createManagedRuns, resolveGatewaySecret } from "@crewhaus/gateway-server/managed-runs";',
    );
    // Before the secret is resolved, and before anything listens.
    expect(daemon.indexOf(CHECK)).toBeLessThan(daemon.indexOf("const JWT_SECRET ="));
  });

  test.each([
    ["no tools", undefined],
    ["an empty list", []],
    ["a tool that names no path", ["webFetch"]],
  ])("%s: not a byte of it", (_name, tools) => {
    const over = tools === undefined ? {} : { tools };
    const daemon = daemonOf(over);
    expect(daemon).not.toContain("checkTenantsRoot");
    expect(daemon).not.toContain("__rootRefusal");
    expect(daemon).not.toContain("node:path");
    expect(daemon).toContain('import { readFileSync } from "node:fs";');
  });
});

describe("TargetEmitError", () => {
  test("is a compiler-coded CrewhausError carrying message and cause", () => {
    const cause = new Error("underlying");
    const err = new TargetEmitError("emit failed", cause);
    expect(err).toBeInstanceOf(TargetEmitError);
    expect(err).toBeInstanceOf(CrewhausError);
    expect(err.name).toBe("TargetEmitError");
    expect(err.code).toBe("compiler");
    expect(err.message).toBe("emit failed");
    expect(err.cause).toBe(cause);
  });

  test("constructs without a cause", () => {
    const err = new TargetEmitError("emit failed");
    expect(err.name).toBe("TargetEmitError");
    expect(err.code).toBe("compiler");
    expect(err.cause).toBeUndefined();
    // Serializes through the CrewhausError contract.
    expect(err.toJSON()).toEqual({
      name: "TargetEmitError",
      code: "compiler",
      message: "emit failed",
      cause: undefined,
    });
  });
});

describe("emitManaged — provider failover chain (item 22)", () => {
  test("agent.ts threads modelFallbacks + circuitBreaker into runChatLoop when set", () => {
    const irFailover: IrManagedV0 = {
      ...ir,
      agent: {
        ...ir.agent,
        modelFallbacks: ["openai/gpt-4o-mini"],
        circuitBreaker: { cooldownMs: 5000 },
      },
    };
    const agentTs = emitManaged(irFailover).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain('modelFallbacks: ["openai/gpt-4o-mini"],');
    expect(agentTs).toContain('circuitBreaker: {"cooldownMs":5000},');
  });

  test("agent.ts omits both fields when the IR leaves them unset", () => {
    const agentTs = emitManaged(ir).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).not.toContain("modelFallbacks:");
    expect(agentTs).not.toContain("circuitBreaker:");
  });
});

describe("emitManaged — run-level budget field (item 27)", () => {
  test("agent.ts threads budget into runChatLoop when set", () => {
    const irBudget: IrManagedV0 = {
      ...ir,
      budget: { usdMicros: 4_000_000, onExceed: { kind: "degrade", model: "openai/gpt-4o-mini" } },
    };
    const agentTs = emitManaged(irBudget).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain('budget: {"usdMicros":4000000');
    expect(agentTs).toContain('"model":"openai/gpt-4o-mini"');
  });

  test("agent.ts omits budget when the IR leaves it unset", () => {
    const agentTs = emitManaged(ir).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).not.toContain("budget:");
  });
});

describe("emitManaged — SLO wiring (ops item 37)", () => {
  const sloIr: IrManagedV0 = {
    ...ir,
    observability: {
      slo: { ttftMs: 1400, windowMs: 300_000, mitigation: ["alert", "pause-intake"] },
    },
  };

  test("daemon.ts wires the durable intake gate into gateway admission (F3 reader)", () => {
    const daemon = emitManaged(ir).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    // The reader is unconditional — an operator/monitor can pause a running
    // daemon even for a spec without a declared SLO block.
    expect(daemon).toContain("intakeGate: readIntakeGate");
    expect(daemon).toContain(".crewhaus/slo/intake.json");
    expect(daemon).toContain("function readIntakeGate");
    expect(daemon).toContain('import { readFileSync } from "node:fs"');
    // managed-runs claims no queued run while the gate is paused, either.
    const runs = daemon.slice(daemon.indexOf("const managedRuns = createManagedRuns({"));
    expect(runs).toContain("  intakeGate: readIntakeGate,");
  });

  test("agent.ts threads sloTargets into runChatLoop when the spec declares SLO (F4)", () => {
    const agentTs = emitManaged(sloIr).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain("sloTargets:");
    expect(agentTs).toContain('"ttftMs":1400');
    expect(agentTs).toContain('"mitigation":["alert","pause-intake"]');
  });

  test("agent.ts omits sloTargets when the spec has no observability block", () => {
    const agentTs = emitManaged(ir).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).not.toContain("sloTargets:");
  });
});

describe("emitManaged — terminal-failure reporting (0.3.0 Goal 6)", () => {
  test("the daemon hands its turn to managed-runs, which reports a classified failure and keeps serving", () => {
    const daemon = emitManaged(ir).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    // The report and the rethrow are managed-runs': the daemon holds no catch of its own.
    expect(daemon).not.toContain("isRunFailedError");
    expect(daemon).not.toContain("process.exit(1)");
    // A schedule wake renders a failed tick itself, so it keeps the import.
    const scheduled =
      emitManaged({
        ...ir,
        schedule: { kind: "interval", everyMs: 60_000 },
      }).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(scheduled).toContain(
      'import { formatRunFailure, isRunFailedError } from "@crewhaus/errors";',
    );
  });
});

describe("emitManaged — agent loop knobs (loop contract 0.4, Batch A)", () => {
  test("agent.ts threads maxTokens into runChatLoop when set", () => {
    const irMax: IrManagedV0 = { ...ir, agent: { ...ir.agent, maxTokens: 4096 } };
    const agentTs = emitManaged(irMax).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain("maxTokens: 4096,");
  });

  test("agent.ts threads the budget-tokens thinking form verbatim", () => {
    const irThink: IrManagedV0 = {
      ...ir,
      agent: { ...ir.agent, thinking: { budgetTokens: 8192 } },
    };
    const agentTs = emitManaged(irThink).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain('thinking: {"budgetTokens":8192},');
  });

  test("agent.ts threads the effort thinking form verbatim", () => {
    const irThink: IrManagedV0 = { ...ir, agent: { ...ir.agent, thinking: { effort: "high" } } };
    const agentTs = emitManaged(irThink).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain('thinking: {"effort":"high"},');
  });

  test("agent.ts threads per-tool rateLimits including the catch-all bucket", () => {
    const irRate: IrManagedV0 = {
      ...ir,
      agent: {
        ...ir.agent,
        rateLimits: { web_search: { rpm: 30, burst: 5 }, "*": { rpm: 120 } },
      },
    };
    const agentTs = emitManaged(irRate).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain('rateLimits: {"web_search":{"rpm":30,"burst":5},"*":{"rpm":120}},');
  });

  test("agent.ts omits all three knobs when the IR leaves them unset", () => {
    const agentTs = emitManaged(ir).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).not.toContain("maxTokens:");
    expect(agentTs).not.toContain("thinking:");
    expect(agentTs).not.toContain("rateLimits:");
  });
});

describe("emitManaged — hard runtime ceilings (limits, loop contract 0.4)", () => {
  const limitsIr: IrManagedV0 = {
    ...ir,
    limits: {
      maxToolIterations: 40,
      maxConcurrentTools: 4,
      contextLimit: 150_000,
      deadlineMs: 600_000,
      turnTimeoutMs: 120_000,
      modelCallTimeoutMs: 90_000,
      loopDetection: { window: 6, threshold: 3, escalation: "justify" },
    },
  };

  test("agent.ts threads every declared ceiling as a flat runChatLoop field", () => {
    const agentTs = emitManaged(limitsIr).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain("maxToolIterations: 40,");
    expect(agentTs).toContain("maxConcurrentTools: 4,");
    expect(agentTs).toContain("contextLimit: 150000,");
    expect(agentTs).toContain("deadlineMs: 600000,");
    expect(agentTs).toContain("turnTimeoutMs: 120000,");
    expect(agentTs).toContain("modelCallTimeoutMs: 90000,");
    expect(agentTs).toContain('loopDetection: {"window":6,"threshold":3,"escalation":"justify"},');
  });

  test("a partial limits block emits ONLY the declared knobs — the runtime owns defaults", () => {
    const partialIr: IrManagedV0 = { ...ir, limits: { maxToolIterations: 25 } };
    const agentTs = emitManaged(partialIr).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain("maxToolIterations: 25,");
    expect(agentTs).not.toContain("maxConcurrentTools:");
    expect(agentTs).not.toContain("contextLimit:");
    expect(agentTs).not.toContain("deadlineMs:");
    expect(agentTs).not.toContain("turnTimeoutMs:");
    expect(agentTs).not.toContain("modelCallTimeoutMs:");
    expect(agentTs).not.toContain("loopDetection:");
  });

  test("agent.ts omits every ceiling when the IR has no limits block", () => {
    const agentTs = emitManaged(ir).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).not.toContain("maxToolIterations:");
    expect(agentTs).not.toContain("maxConcurrentTools:");
    expect(agentTs).not.toContain("contextLimit:");
    expect(agentTs).not.toContain("deadlineMs:");
    expect(agentTs).not.toContain("turnTimeoutMs:");
    expect(agentTs).not.toContain("modelCallTimeoutMs:");
    expect(agentTs).not.toContain("loopDetection:");
  });
});

describe("emitManaged — spec-declared lifecycle hooks (loop contract 0.4)", () => {
  test("agent.ts threads hooks as a HookDef[] literal in declaration order", () => {
    const hooksIr: IrManagedV0 = {
      ...ir,
      hooks: [
        { event: "pre-tool", matcher: "bash", command: "./guard.sh", timeoutMs: 5000 },
        { event: "stop", command: "./notify.sh" },
      ],
    };
    const agentTs = emitManaged(hooksIr).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).toContain(
      'hooks: [{"event":"pre-tool","matcher":"bash","command":"./guard.sh","timeoutMs":5000},{"event":"stop","command":"./notify.sh"}],',
    );
    // Declaration order is semantics — pre-tool must precede stop.
    expect(agentTs.indexOf('"event":"pre-tool"')).toBeLessThan(agentTs.indexOf('"event":"stop"'));
  });

  test("agent.ts omits the hooks field when the IR carries none (absent or empty)", () => {
    const agentTs = emitManaged(ir).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(agentTs).not.toContain("hooks:");
    const emptyIr: IrManagedV0 = { ...ir, hooks: [] };
    const emptyAgent = emitManaged(emptyIr).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(emptyAgent).not.toContain("hooks:");
  });
});

describe("emitManaged — run budget vs per-tenant budgets (loop contract 0.4)", () => {
  test("top-level budget threads into runChatLoop while per-tenant gateway budgets keep overriding", () => {
    const irBoth: IrManagedV0 = {
      ...ir,
      budget: { usdMicros: 2_500_000, onExceed: { kind: "abort" } },
    };
    const bundle = emitManaged(irBoth);
    const agentTs = bundle.files.find((f) => f.path === "agent.ts")?.content ?? "";
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    // Run-level spend cap rides runChatLoop in agent.ts…
    expect(agentTs).toContain('budget: {"usdMicros":2500000');
    // …while the per-tenant token budgets stay in the daemon's TENANT_OVERRIDES
    // and continue to gate admission at the gateway, unchanged.
    expect(daemon).toContain("budget: { maxInputTokens: 100000, maxOutputTokens: 20000 }");
    expect(daemon).toContain("budget: { maxInputTokens: 50000, maxOutputTokens: 10000 }");
    expect(daemon).toContain("budgetStore: BUDGET_STORE");
  });
});

describe("emitManaged — dream janitor step (v0.3.0 PR 14, §6.3)", () => {
  const dreamIr: IrManagedV0 = {
    ...ir,
    memory: { dream: { everyMs: 86_400_000, mode: "full", budgetUsd: 0.5 } },
  };

  test("registers a per-tenant deterministic dream step into the janitor", () => {
    const daemon = emitManaged(dreamIr).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(daemon).toContain('import { createDreamJanitorStep } from "@crewhaus/memory-service";');
    expect(daemon).toContain("const DREAM_STEP = createDreamJanitorStep(");
    expect(daemon).toContain("tenantsRootDir: TENANTS_ROOT,");
    expect(daemon).toContain("steps: DREAM_STEP !== null ? [DREAM_STEP] : [],");
    // The multi-tenant janitor never fires the model phase — the emitted
    // deps carry NO modelPhase and the block says why.
    expect(daemon).not.toContain("modelPhase");
    expect(daemon).toContain("per-tenant `crewhaus dream run` cron");
  });

  test("the embedded fragment carries the dream schedule", () => {
    const daemon = emitManaged(dreamIr).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    const match = daemon.match(/createDreamJanitorStep\((\{.*?\}), \{/);
    const fragment = JSON.parse(match?.[1] ?? "{}") as {
      memory?: { dream?: { everyMs: number; mode: string; budgetUsd?: number } };
    };
    expect(fragment.memory?.dream).toEqual({ everyMs: 86_400_000, mode: "full", budgetUsd: 0.5 });
  });

  test("no dream schedule → zero dream codegen", () => {
    const daemon = emitManaged(ir).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(daemon).not.toContain("createDreamJanitorStep");
    expect(daemon).not.toContain("DREAM_STEP");
  });
});

/** The JSON fragment an emitted `wireEvaluation(<fragment>, …)` boot line carries. */
function emittedGateFragment(content: string): EvaluationFragment {
  const head = "const __gates = await wireEvaluation(";
  const line = content.split("\n").find((l) => l.startsWith(head));
  if (line === undefined) throw new Error("no wireEvaluation boot line");
  return JSON.parse(line.slice(head.length, line.lastIndexOf(", { cwd:"))) as EvaluationFragment;
}

type RunEvaluation = NonNullable<Awaited<ReturnType<typeof wireEvaluation>>["evaluation"]>;

/** A completed turn for a deterministic grader (which never reads the bus). */
const gateTurn = (finalText: string): Parameters<RunEvaluation["evaluate"]>[0] => ({
  finalText,
  messages: [],
  usage: { input: 0, output: 0 },
  bus: {} as Parameters<RunEvaluation["evaluate"]>[0]["bus"],
});

const PROVABILITY: NonNullable<IrManagedV0["provability"]> = {
  level: "grounded",
  onFail: "retry",
  maxRetries: 1,
  threshold: 1,
  scope: "session",
  assumptions: "allow",
  render: "footer",
  sources: { allow: [], deny: [], bibliographic: false, resolve: "off" },
  grounded: { coverage: 0.8, windowTokens: 60, independent: 1 },
  execution: { allow: ["evaluate"], replay: true, maxReplays: 20 },
  formal: { checkers: ["builtin", "smt"], forbid: ["sorry"], timeoutMs: 30_000 },
};

describe("emitManaged — the in-loop gates (loop contract 0.4 G02; 0.8.0 §4.4 evaluation-service)", () => {
  const agentContent = (overrides: Partial<IrManagedV0>): string =>
    emitManaged({ ...ir, ...overrides }).files.find((f) => f.path === "agent.ts")?.content ?? "";
  const LLM_JUDGE: IrManagedV0["evaluation"] = {
    grader: { type: "llm_judge", criteria: "answers cite a source", model: "claude-haiku-4-5" },
    threshold: 0.8,
    onFail: "retry",
    maxRetries: 2,
  };

  test("evaluation: ONE module-level wireEvaluation call, threaded into runOneTurn", () => {
    const managed: IrManagedV0 = { ...ir, evaluation: LLM_JUDGE };
    const agent = agentContent({ evaluation: LLM_JUDGE });
    expect(agent).toContain('import { wireEvaluation } from "@crewhaus/evaluation-service";');
    expect(agent).toContain(
      `\nconst __gates = await wireEvaluation(${JSON.stringify(evaluationFragmentFromIr(managed))}, { cwd: process.cwd() });`,
    );
    expect(agent).toContain("\n    evaluation: __gates.evaluation,");
    expect(agent).not.toContain("__evaluation");
    expect(agent).not.toContain("gradeWithJudgePanel");
    expect(agent).not.toContain("@crewhaus/eval-judge");
    // Evaluation alone adds no tools: no catalog import, no tool set.
    expect(agent).not.toContain("@crewhaus/tool-catalog");
    expect(agent).not.toContain("tools:");
  });

  test("behaviour: each grader type, run from the EMITTED fragment, scores as the inline grader did", async () => {
    const wired = async (evaluation: IrManagedV0["evaluation"]) =>
      (await wireEvaluation(emittedGateFragment(agentContent({ evaluation })), { cwd: "/tmp" }))
        .evaluation as RunEvaluation;
    const c = await wired({
      grader: { type: "contains", value: "DONE" },
      onFail: "halt",
      maxRetries: 3,
    });
    expect([c.graderType, c.threshold, c.onFail, c.maxRetries]).toEqual(["contains", 1, "halt", 3]);
    expect(await c.evaluate(gateTurn("no"))).toEqual({
      score: 0,
      rationale: 'output missing "DONE"',
    });
    const r = await wired({
      grader: { type: "regex", value: "\\d+ items" },
      onFail: "note",
      maxRetries: 1,
    });
    expect(await r.evaluate(gateTurn("4 items"))).toEqual({
      score: 1,
      rationale: "output matches /\\d+ items/",
    });
    expect((await r.evaluate(gateTurn("4 items"))).score).toBe(1);
    const j = await wired(LLM_JUDGE);
    expect([j.graderType, j.threshold, j.onFail, j.maxRetries, j.judgeModel]).toEqual([
      "llm_judge",
      0.8,
      "retry",
      2,
      "claude-haiku-4-5",
    ]);
    const d = await wired({
      grader: { type: "llm_judge", criteria: "be kind" },
      onFail: "retry",
      maxRetries: 1,
    });
    expect([d.judgeModel, d.threshold]).toEqual(["claude-sonnet-4-6", 0.7]);
  });

  test("provability: no footer on the reply (the bundle rides `proof`), the catalog, the tool registration and the per-turn tool set", () => {
    const managed: IrManagedV0 = { ...ir, provability: PROVABILITY };
    const agent = agentContent({ provability: PROVABILITY });
    expect(agent).toContain('import { defaultCatalog } from "@crewhaus/tool-catalog";');
    // §5.4 — `reply` is text a program consumes (and a token meter counts):
    // nothing is rendered beside the answer.
    expect(agent).toContain(
      `const __gates = await wireEvaluation(${JSON.stringify(evaluationFragmentFromIr(managed))}, { cwd: process.cwd(), catalog: defaultCatalog, footerTarget: "none" });`,
    );
    expect(agent).toContain(
      'import { type ProofBundleObserver, observeProofBundles, registerGateTools, wireEvaluation } from "@crewhaus/evaluation-service";',
    );
    expect(agent).toContain("\nregisterGateTools(defaultCatalog, __gates);");
    // §5.4 — the shared gate, with THIS run's observer composed in.
    expect(agent).toContain(
      "\n    provability: observeProofBundles(__gates.provability, args.onProofBundle),",
    );
    expect(agent).toContain("  readonly onProofBundle?: ProofBundleObserver;");
    // The gate's tools reach the turn through the catalog union.
    expect(agent).toContain("    tools: defaultCatalog.list(),");
  });

  test("provability: the daemon returns the run's bundle as `proof` (gateway envelope, §5.4)", () => {
    const daemon =
      emitManaged({ ...ir, provability: PROVABILITY }).files.find((f) => f.path === "daemon.ts")
        ?.content ?? "";
    expect(daemon).toContain('import type { ProofBundle } from "@crewhaus/evaluation-service";');
    // Each run hands runOneTurn its own observer; the last bundle stands, and
    // the turn hands managed-runs the reply and the bundle, which its resume
    // cache keeps together.
    expect(daemon).toContain("      onProofBundle: (bundle) => {\n        graded.proof = bundle;");
    expect(daemon).toContain(
      "    return graded.proof !== undefined ? { reply, proof: graded.proof } : { reply };",
    );
    expect(daemon).not.toContain("ServedTurn");
  });

  test("provability: the daemon says at boot that bundles under the /tmp tenants root are neither backed up nor kept (§5.3, §15)", () => {
    const daemonOf = (over: Partial<IrManagedV0>): string =>
      emitManaged({ ...ir, ...over }).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    const daemon = daemonOf({ provability: PROVABILITY });
    const warning = daemon.indexOf("if (process.env.CREWHAUS_TENANTS_ROOT === undefined) {");
    expect(warning).toBeGreaterThan(
      daemon.indexOf(
        'const TENANTS_ROOT = process.env.CREWHAUS_TENANTS_ROOT ?? "/tmp/crewhaus-tenants";',
      ),
    );
    expect(daemon.slice(warning)).toContain(
      "[managed] provability: proof bundles go to ${TENANTS_ROOT}/<tenant>/proofs/ — outside .crewhaus/, so crewhaus state backup does not carry them",
    );
    // Without the block, not a byte of it.
    expect(daemonOf({ provability: undefined })).not.toContain("proof bundles go to");
  });

  test("provability: the boot line names a durable root outside the harness", () => {
    const daemon =
      emitManaged({ ...ir, provability: PROVABILITY }).files.find((f) => f.path === "daemon.ts")
        ?.content ?? "";
    expect(daemon).toContain(
      "Set CREWHAUS_TENANTS_ROOT to an absolute path outside the harness directory to keep them, such as /home/you/.crewhaus/tenants/<harness>.",
    );
    expect(daemon).not.toContain("for example .crewhaus/tenants");
  });

  test("provability with the memory fabric: the observer and the tenant both reach runOneTurn", () => {
    const files = emitManaged({
      ...ir,
      provability: PROVABILITY,
      continuity: { plan: true, proof: "ladder", ledger: true, handoff: true, scope: "session" },
    }).files;
    const daemon = files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(daemon).toContain("      input, tenant,\n      onProofBundle: (bundle) => {");
  });

  test("Bun.Transpiler parses the provability agent.ts and daemon.ts", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    for (const f of emitManaged({ ...ir, provability: PROVABILITY }).files) {
      if (!f.path.endsWith(".ts")) continue;
      expect(() => transpiler.transformSync(f.content)).not.toThrow();
    }
  });

  test("evaluation alone: no observer, no `proof` — the gate field and the result are the pre-0.8.0 ones", () => {
    const files = emitManaged({
      ...ir,
      evaluation: { grader: { type: "contains", value: "DONE" }, onFail: "halt", maxRetries: 1 },
    }).files;
    const agent = files.find((f) => f.path === "agent.ts")?.content ?? "";
    const daemon = files.find((f) => f.path === "daemon.ts")?.content ?? "";
    expect(agent).not.toContain("onProofBundle");
    expect(agent).not.toContain("observeProofBundles");
    expect(daemon).not.toContain("graded");
    expect(daemon).not.toContain("ProofBundle");
    expect(daemon).toContain(
      "  executeTurn: async ({ tenant, sessionId, input, isResume, runContext, log }) => ({\n    reply: await runOneTurn({",
    );
  });

  test("provability with spec-listed builtins: they register first, the gate's replace a same-named one", () => {
    const agent = agentContent({ provability: PROVABILITY, tools: ["provabilityPreflight"] });
    const builtin = agent.indexOf("defaultCatalog.register(provabilityPreflight);");
    const swap = agent.indexOf("registerGateTools(defaultCatalog, __gates);");
    expect(builtin).toBeGreaterThan(-1);
    expect(builtin).toBeLessThan(swap);
  });

  test("a ProofCheck listed below proven: the emitted registration call makes it the gate's own", async () => {
    const agent = agentContent({ provability: PROVABILITY, tools: ["proofCheck"] });
    expect(agent.indexOf("defaultCatalog.register(proofCheck);")).toBeLessThan(
      agent.indexOf("registerGateTools(defaultCatalog, __gates);"),
    );
    const gates = await wireEvaluation(emittedGateFragment(agent), { cwd: "/tmp" });
    type Tool = (typeof gates.proofTools)[number];
    const registered = new Map<string, Tool>([["ProofCheck", { name: "ProofCheck" } as Tool]]);
    registerGateTools(
      {
        has: (name) => registered.has(name),
        unregister: (name) => registered.delete(name),
        register: (tool) => {
          registered.set(tool.name, tool);
        },
      },
      gates,
    );
    expect([...registered.keys()].sort()).toEqual(["ProofCheck", "ProvabilityPreflight"]);
    expect(registered.get("ProofCheck")).toBe(
      gates.proofTools.find((t) => t.name === "ProofCheck"),
    );
  });

  test("a spec name with a space (the spec schema allows one) wires at module load", async () => {
    const agent = agentContent({ name: "support bot", provability: PROVABILITY });
    const fragment = emittedGateFragment(agent);
    expect(fragment.specName).toBe("support bot");
    expect((await wireEvaluation(fragment, { cwd: "/tmp" })).provability).toBeDefined();
  });

  test("provability with the memory fabric: the per-turn set is memory tools plus the catalog", () => {
    const agent = agentContent({
      provability: PROVABILITY,
      continuity: { plan: true, proof: "ladder", ledger: true, handoff: true, scope: "session" },
    });
    expect(agent).toContain("tools: [...__memTools, ...defaultCatalog.list()],");
  });

  test("no gate block → no gate wiring in any emitted file (byte-identity guard)", () => {
    for (const f of emitManaged(ir).files) {
      expect(f.content).not.toContain("evaluation:");
      expect(f.content).not.toContain("__gates");
      expect(f.content).not.toContain("@crewhaus/evaluation-service");
      expect(f.content).not.toContain("@crewhaus/eval-judge");
    }
    expect(
      emitManaged({ ...ir, evaluation: undefined, provability: undefined }).files.map(
        (f) => f.content,
      ),
    ).toEqual(emitManaged(ir).files.map((f) => f.content));
  });
});

describe("emitManaged — runs.subscribe per-run bus registry (contract item 3)", () => {
  const daemonOf = (over: Partial<IrManagedV0> = {}): string =>
    emitManaged({ ...ir, ...over }).files.find((f) => f.path === "daemon.ts")?.content ?? "";

  test("the per-run bus registry and the run handler are managed-runs', handed to the gateway", () => {
    const daemon = daemonOf();
    // Each run's context is managed-runs' too.
    expect(daemon).not.toContain("createRunContext");
    expect(daemon).not.toContain("RUN_BUSES");
    expect(daemon).not.toContain("registerRunBus");
    expect(daemon).toContain("  resolveRunEvents: managedRuns.resolveRunEvents,");
    expect(daemon).toContain("  handler: managedRuns.handler,");
    expect(daemon.match(/createManagedRuns\(/g) ?? []).toHaveLength(1);
  });

  test("the daemon mints no run id: managed-runs mints a canonical one", () => {
    const daemon = daemonOf();
    expect(daemon).not.toContain("Math.random().toString(36)");
    expect(daemon).not.toContain("const runId =");
    // A federated call's run and session are ids of this deployment too.
    expect(daemon).not.toContain("fedrun_");
    expect(daemon).not.toContain("fedsess_");
  });

  test("the daemon serves no method of its own beyond the turn", () => {
    const daemon = daemonOf();
    expect(daemon).not.toContain("return { ok: true, method }");
    expect(daemon).not.toContain('method === "runs.cancel"');
    expect(daemon).not.toContain('method === "audit.tail"');
  });

  test("the follower starts after the gateway listens and stops with the drain and both signals", () => {
    const daemon = daemonOf();
    const listen = daemon.indexOf("const handle = await gateway.listen(PORT, HOST);");
    const start = daemon.indexOf("void managedRuns.start();");
    expect(listen).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(listen);
    expect(daemon.indexOf("managedRuns.start(", start + "void managedRuns.start();".length)).toBe(
      -1,
    );
    const drain = daemon.indexOf("__control.onDrain(async () => {");
    expect(daemon.indexOf("managedRuns.stop();", drain)).toBeGreaterThan(drain);
    for (const signal of ["SIGTERM", "SIGINT"]) {
      const handler = daemon.indexOf(`process.on("${signal}", async () => {`);
      expect(handler).toBeGreaterThan(-1);
      const body = daemon.slice(handler, daemon.indexOf("process.exit(0);", handler));
      expect(body).toContain("  janitor.stop();\n  managedRuns.stop();");
    }
    expect(daemon.match(/managedRuns\.stop\(\);/g) ?? []).toHaveLength(3);
  });

  test("the run's trace context is threaded into runOneTurn via extraOptions", () => {
    const daemon = daemonOf();
    expect(daemon).toContain("extraOptions: {");
    expect(daemon).toContain("runContext,");
  });
});

describe("emitManaged — G48 durable justification/egress audit sinks (managed slice)", () => {
  test("the per-tenant hash-chained audit log is wired as both durable sinks", () => {
    const daemon = emitManaged(ir).files.find((f) => f.path === "daemon.ts")?.content ?? "";
    // The SAME `log` used for policy audit is threaded as both sinks, so
    // intent-gate + egress verdicts are tamper-evidenced per tenant.
    expect(daemon).toContain("justificationAuditSink: log,");
    expect(daemon).toContain("egressAuditSink: log,");
    // Both ride the runOneTurn extraOptions (the audit log lives in the daemon,
    // not agent.ts).
    const optIdx = daemon.indexOf("extraOptions: {");
    expect(optIdx).toBeGreaterThan(-1);
    expect(daemon.indexOf("justificationAuditSink: log,")).toBeGreaterThan(optIdx);
    expect(daemon.indexOf("egressAuditSink: log,")).toBeGreaterThan(optIdx);
  });
});

describe("emitManaged — observability block threading (loop contract 0.4, Batch C, G26)", () => {
  const daemonOf = (observability?: IrManagedV0["observability"]): string =>
    emitManaged(observability === undefined ? ir : { ...ir, observability }).files.find(
      (f) => f.path === "daemon.ts",
    )?.content ?? "";

  test("a spec with no observability block gets NO observability env stamping (behavior-stable)", () => {
    const daemon = daemonOf();
    // Threading is gated on a declared block — an observability-silent spec is
    // left byte/behavior-stable (no forced fleet-wide cost tracking).
    expect(daemon).not.toContain("CREWHAUS_COST_TRACKING");
    expect(daemon).not.toContain("apply the spec's `observability` block");
    expect(daemon).not.toContain("CREWHAUS_TRACE");
    expect(daemon).not.toContain("CREWHAUS_METRICS");
    expect(daemon).not.toContain("CREWHAUS_ALERTS");
    expect(daemon).not.toContain("CREWHAUS_INCIDENTS");
    expect(daemon).not.toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
  });

  test("any declared observability block defaults cost tracking ON (keystone `?? true`)", () => {
    // Even a slo-only or metrics-only block turns cost ON by default…
    for (const obs of [
      { slo: { ttftMs: 1400, mitigation: ["alert"] as const } },
      { metrics: { enabled: true } },
    ] satisfies IrManagedV0["observability"][]) {
      const daemon = daemonOf(obs);
      expect(daemon).toContain('process.env["CREWHAUS_COST_TRACKING"] ??= "1";');
      // …stamped before the gateway is constructed (match the construction, not
      // the `import { createGatewayServer }` line).
      expect(daemon.indexOf("CREWHAUS_COST_TRACKING")).toBeLessThan(
        daemon.indexOf("const gateway = createGatewayServer("),
      );
    }
  });

  test("explicit cost:{enabled:false} in a declared block opts out (explicit off wins)", () => {
    // The block is present (metrics on) so threading runs, but cost is off.
    const daemon = daemonOf({ cost: { enabled: false }, metrics: { enabled: true } });
    expect(daemon).not.toContain("CREWHAUS_COST_TRACKING");
    expect(daemon).toContain('process.env["CREWHAUS_METRICS"] ??= "stdout";');
  });

  test("trace pretty/json attach the printer; ring/off attach none (buffer retained)", () => {
    expect(daemonOf({ trace: { level: "pretty" } })).toContain(
      'process.env["CREWHAUS_TRACE"] ??= "pretty";',
    );
    expect(daemonOf({ trace: { level: "json" } })).toContain(
      'process.env["CREWHAUS_TRACE"] ??= "json";',
    );
    // ring is the default (buffer only, needed for runs.subscribe replay) — no
    // printer env; off degrades to the same (a true buffer-off would break SSE).
    expect(daemonOf({ trace: { level: "ring" } })).not.toContain("CREWHAUS_TRACE");
    expect(daemonOf({ trace: { level: "off" } })).not.toContain("CREWHAUS_TRACE");
  });

  test("metrics / alerts / incidents are opt-in ON when declared", () => {
    expect(daemonOf({ metrics: { enabled: true } })).toContain(
      'process.env["CREWHAUS_METRICS"] ??= "stdout";',
    );
    expect(daemonOf({ alerts: { enabled: true } })).toContain(
      'process.env["CREWHAUS_ALERTS"] ??= "1";',
    );
    expect(daemonOf({ incidents: { enabled: true } })).toContain(
      'process.env["CREWHAUS_INCIDENTS"] ??= "1";',
    );
    // …and stay off when explicitly disabled.
    expect(daemonOf({ metrics: { enabled: false } })).not.toContain("CREWHAUS_METRICS");
  });

  test("otel endpoint is stamped literally, and a $VAR is resolved from env at boot", () => {
    expect(daemonOf({ otel: { endpoint: "http://localhost:4318" } })).toContain(
      'process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] ??= "http://localhost:4318";',
    );
    const varDaemon = daemonOf({ otel: { endpoint: "$OTLP_URL" } });
    expect(varDaemon).toContain('const __otel = process.env["OTLP_URL"];');
    expect(varDaemon).toContain('process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] ??= __otel;');
    // A bare `otel: {}` (no endpoint) stamps nothing.
    expect(daemonOf({ otel: {} })).not.toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
  });

  test("declaring an SLO block activates the monitor env gate (targets ride agent.ts)", () => {
    const bundle = emitManaged({
      ...ir,
      observability: { slo: { ttftMs: 1400, windowMs: 300_000, mitigation: ["alert"] } },
    });
    const daemon = bundle.files.find((f) => f.path === "daemon.ts")?.content ?? "";
    const agent = bundle.files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(daemon).toContain('process.env["CREWHAUS_SLO"] ??= "1";');
    // The targets themselves still ride agent.ts's runChatLoop call (unchanged).
    expect(agent).toContain("sloTargets:");
    expect(agent).toContain('"ttftMs":1400');
  });
});

describe("emitManaged — thredz emit-wired (Loop contract 0.4, Batch E, G23)", () => {
  // The managed shape has NO mcp_servers field; the compiler's
  // lowerThredzWiredNoMcp resolves ir.thredz + flips memory.backend but
  // synthesizes no server — this emitter synthesizes the stdio server itself.
  const thredzIr: IrManagedV0 = {
    ...ir,
    memory: { enabled: true, backend: "thredz", autoRecall: true, autoCapture: true },
    continuity: { plan: true, proof: "ladder", ledger: true, handoff: true, scope: "spec" },
    thredz: {
      apiKey: { kind: "env", name: "THREDZ_API_KEY" },
      visibility: "private",
      goals: true,
      agentName: "managed-bot",
    },
  };
  const agentOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "agent.ts")?.content ?? "";

  test("agent.ts synthesizes the thredz stdio server and boots connectThredz once at module load", () => {
    const c = agentOf(thredzIr);
    expect(c).toContain('import { McpHost, resolveMcpServerConfig } from "@crewhaus/mcp-host";');
    expect(c).toContain('import { connectThredz } from "@crewhaus/memory-service";');
    expect(c).toContain('import { defaultCatalog } from "@crewhaus/tool-catalog";');
    // The synthesized server: version-pinned npx, secret-ref API key, resolved
    // visibility (never left to the server default).
    expect(c).toContain('"args":["-y","thredz-mcp@0.3.0"]');
    expect(c).toContain('"THREDZ_API_KEY":{"kind":"env","name":"THREDZ_API_KEY"}');
    expect(c).toContain('"THREDZ_DEFAULT_VISIBILITY":{"kind":"literal","value":"private"}');
    expect(c).toContain("const __thredzHost = new McpHost();");
    expect(c).toContain("const __thredz = await connectThredz(__thredzHost, defaultCatalog");
    expect(c).toContain('agentName: "managed-bot"');
    // A missing key is a config failure (structured report + coded exit).
    expect(c).toContain("const __report = toFailureReport(__err);");
    // No 0.2.3-style ignored-note comment survives.
    expect(c).not.toContain("thredz configured but ignored");
  });

  test("agent.ts threads the live connection into the per-turn wireMemory call and unions the catalog aliases", () => {
    const c = agentOf(thredzIr);
    expect(c).toContain("thredz: __thredz,");
    // The thredz-backed wiki path returns no local tools; the agent reaches the
    // hosted vocabulary through the bare-name aliases on defaultCatalog.
    expect(c).toContain("tools: [...__memTools, ...defaultCatalog.list()],");
    // The fragment carries the thredz block for the backend flip.
    expect(c).toContain('"thredz":{');
  });

  test("a self-hosted baseUrl rides THREDZ_API_BASE as a literal", () => {
    const c = agentOf({
      ...thredzIr,
      thredz: {
        apiKey: { kind: "env", name: "THREDZ_API_KEY" },
        visibility: "private",
        goals: true,
        agentName: "managed-bot",
        baseUrl: "https://thredz.internal",
      },
    });
    expect(c).toContain('"THREDZ_API_BASE":{"kind":"literal","value":"https://thredz.internal"}');
  });

  test("no thredz block → no McpHost, connectThredz, or defaultCatalog union (byte-stable)", () => {
    const c = agentOf(ir);
    expect(c).not.toContain("connectThredz");
    expect(c).not.toContain("McpHost");
    expect(c).not.toContain("defaultCatalog.list()");
  });
});

describe("emitManaged — memory.embedder curator/fact-store dep (Loop contract 0.4, Batch E)", () => {
  test("memory.embedder constructs the embedder once and threads it as deps.embedder", () => {
    const c =
      emitManaged({
        ...ir,
        memory: { enabled: true, embedder: "mock/deterministic", wiki: { enabled: true } },
      }).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(c).toContain('import { createEmbedder } from "@crewhaus/embedder";');
    expect(c).toContain('const __memEmbedder = createEmbedder({ model: "mock/deterministic" });');
    expect(c).toContain("embedder: __memEmbedder,");
  });

  test("no memory.embedder → no createEmbedder import (byte-stable)", () => {
    const c =
      emitManaged({
        ...ir,
        memory: { enabled: true, wiki: { enabled: true } },
      }).files.find((f) => f.path === "agent.ts")?.content ?? "";
    expect(c).not.toContain("createEmbedder");
    expect(c).not.toContain("__memEmbedder");
  });
});

describe("emitManaged — knowledge RAG block (Loop contract 0.4, Batch E, G22)", () => {
  const agentOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "agent.ts")?.content ?? "";
  const knowledgeIr: IrManagedV0 = {
    ...ir,
    knowledge: {
      vectorBackend: "in-memory",
      defaultK: 5,
      chunkSize: 400,
      chunkOverlap: 0,
      sources: [{ kind: "path", path: "docs/manual.md" }],
    },
  };

  test("ingests the corpus at module load, registers the tool, and unions defaultCatalog.list()", () => {
    const c = agentOf(knowledgeIr);
    expect(c).toContain(
      'import { knowledgeRetrieve, resolveKnowledgeEmbedder } from "@crewhaus/tool-retrieve";',
    );
    expect(c).toContain('import { defaultCatalog } from "@crewhaus/tool-catalog";');
    expect(c).toContain("const __knowledgeTool = await knowledgeRetrieve({");
    expect(c).toContain('{"kind":"path","path":"docs/manual.md"}');
    expect(c).toContain("defaultCatalog.register(__knowledgeTool);");
    // With no memory fabric on this fixture, tools resolves to the catalog.
    expect(c).toContain("tools: defaultCatalog.list(),");
  });

  test("knowledge + memory fabric unions the per-turn memory tools with the catalog", () => {
    const c = agentOf({
      ...knowledgeIr,
      memory: { enabled: true, embedder: "mock/deterministic" },
    });
    expect(c).toContain("tools: [...__memTools, ...defaultCatalog.list()],");
    // memory.embedder still threads as the fact-store/curator embedder.
    expect(c).toContain('const __memEmbedder = createEmbedder({ model: "mock/deterministic" });');
    expect(c).toContain("embedder: __memEmbedder,");
  });

  test("no knowledge block → no RAG wiring (byte-stable)", () => {
    const c = agentOf(ir);
    expect(c).not.toContain("knowledgeRetrieve");
    expect(c).not.toContain("__knowledgeTool");
  });
});

describe("emitManaged — prompt-cache rotation persistence (Loop contract 0.4, Batch E, G78)", () => {
  const agentOf = (i: IrManagedV0): string =>
    emitManaged(i).files.find((f) => f.path === "agent.ts")?.content ?? "";

  test("constructs a per-spec rotation store and threads the §2.5 read/persist seam", () => {
    const c = agentOf(ir);
    expect(c).toContain(
      'import { createPromptCacheRotationStore } from "@crewhaus/prompt-cache-manager";',
    );
    expect(c).toContain(
      'const __promptCacheStore = createPromptCacheRotationStore({ specName: "hello-managed" });',
    );
    expect(c).toContain("promptCacheLastRotatedAt: await __promptCacheStore.read(),");
    expect(c).toContain(
      "onPromptCacheRotated: (rotatedAt) => __promptCacheStore.write(rotatedAt),",
    );
  });
});

describe("emitManaged — NEW-inloop-coverage: gateway rating capture", () => {
  const daemonOf = (spec: IrManagedV0): string =>
    emitManaged(spec).files.find((f) => f.path === "daemon.ts")?.content ?? "";

  test("no feedback block → no capture route, no distill step (byte-identical)", () => {
    const daemon = daemonOf(ir);
    expect(daemon).not.toContain("feedback.submit");
    expect(daemon).not.toContain("feedback-distill");
    expect(daemon).not.toContain("DISTILL_STEP");
    expect(daemon).not.toContain("steps:");
  });

  test("a feedback block wires the feedback.submit route into the gateway handler", () => {
    const daemon = daemonOf({ ...ir, feedback: { modality: "binary" } });
    // managed-runs hands every method it does not own to otherMethods.
    expect(daemon).toContain(
      '  otherMethods: {\n    "feedback.submit": async ({ params, tenant }) => {',
    );
    // Writes the STANDARD record to the sink distill/optimize already read.
    expect(daemon).toContain(".crewhaus/feedback");
    expect(daemon).toContain("mode: 0o600");
    // The record is built by the ONE constructor (clipping/bounds/adjudication
    // rules), not hand-rolled inline where clipFeedbackText is bypassed.
    expect(daemon).toContain('import { buildFeedbackRecord } from "@crewhaus/feedback-distill";');
    expect(daemon).toContain("record = buildFeedbackRecord({");
    expect(daemon).toContain('source: "ui",');
    // Provenance is daemon-stamped, never client-supplied.
    expect(daemon).toContain("ts: new Date().toISOString()");
    expect(daemon).toContain('randomBytes(6).toString("hex")');
    // TENANT FENCE — a foreign sessionId can never be rated.
    expect(daemon).toContain("if (!existsSync(`${tenant.sessionRoot}/${fb.sessionId}.jsonl`)) {");
    expect(daemon).toContain("feedback.submit only rates your own sessions");
    // Per-tenant sink file + a DISTINCT audit record (gateway-server already
    // appended the gateway_request entry for this call).
    expect(daemon).toContain("${tenant.id}.jsonl");
    expect(daemon).toContain('kind: "feedback_recorded"');
    expect(daemon).not.toContain('method: "feedback.submit", tenantId: tenant.id');
    // Exactly one `randomBytes` import — the unconditional preamble's.
    expect(daemon.match(/import \{ randomBytes \} from "node:crypto";/g)).toHaveLength(1);
    // …and the whole module still PARSES as TypeScript (a duplicate binding or
    // an unbalanced template in the handler is a boot-time SyntaxError that no
    // amount of string matching would catch).
    expect(() => new Bun.Transpiler({ loader: "ts" }).scan(daemon)).not.toThrow();
    // Capture alone does not schedule distillation.
    expect(daemon).not.toContain("DISTILL_STEP");
  });

  test("enabled: false disables the whole contract", () => {
    const daemon = daemonOf({
      ...ir,
      feedback: { modality: "binary", enabled: false, autoDistill: true },
    });
    expect(daemon).not.toContain("feedback.submit");
    expect(daemon).not.toContain("DISTILL_STEP");
  });

  test("autoDistill registers the D39 janitor step beside the gateway route", () => {
    const daemon = daemonOf({ ...ir, feedback: { modality: "binary", autoDistill: true } });
    expect(daemon).toContain(
      'import { createDistillJanitorStep } from "@crewhaus/feedback-distill";',
    );
    expect(daemon).toContain("const DISTILL_STEP = createDistillJanitorStep({");
    expect(daemon).toContain('specName: "hello-managed"');
    expect(daemon).toContain('feedback: {"autoDistill":true}');
    expect(daemon).toContain("steps: [...(DISTILL_STEP !== null ? [DISTILL_STEP] : [])],");
    expect(daemon).toContain("CREWHAUS_AUTODISTILL=0");
    expect(daemon).toContain(".distill-state.json");
    // BLOCKER guard: every managed turn runs inside withTenant(), so the
    // transcripts live under <TENANTS_ROOT>/<tenant>/sessions. Without this
    // the step reads an empty <cwd>/.crewhaus/sessions, distills 0 samples,
    // and the watermark marks every submitted rating processed forever.
    expect(daemon).toContain("tenantsRootDir: TENANTS_ROOT,");
    expect(() => new Bun.Transpiler({ loader: "ts" }).scan(daemon)).not.toThrow();
  });

  test("dream + autoDistill register BOTH steps; dream alone keeps its old form", () => {
    const dream = {
      ...ir,
      memory: { enabled: true, dream: { everyMs: 86_400_000, mode: "full" } },
    } as unknown as IrManagedV0;
    expect(daemonOf(dream)).toContain("steps: DREAM_STEP !== null ? [DREAM_STEP] : [],");
    const both = { ...dream, feedback: { modality: "binary", autoDistill: true } } as IrManagedV0;
    expect(daemonOf(both)).toContain(
      "steps: [...(DREAM_STEP !== null ? [DREAM_STEP] : []), ...(DISTILL_STEP !== null ? [DISTILL_STEP] : [])],",
    );
  });
});

/**
 * crewhaus.control.v1 (upstream F-4). The managed shape keeps its richer
 * crewhaus.v1 JSON-RPC gateway on the public port; control.v1 is the
 * lowest-common-denominator surface every daemon shape shares, on its own
 * loopback-bound port.
 */
describe("emitManaged — crewhaus.control.v1", () => {
  const daemon = (i: IrManagedV0 = ir): string =>
    emitManaged(i, { readme: false }).files.find((f) => f.path === "daemon.ts")?.content ?? "";

  test("the runtime comes from the shared module and is bound after the gateway", () => {
    const d = daemon();
    expect(d).toContain(
      'import { createControlPlane, runDrainSweep } from "@crewhaus/gateway-protocol/control";',
    );
    expect(d).toContain('target: "managed",');
    expect(d).toContain("await __control.start();");
    // `indexOf` returns -1 for a line that no longer exists, and -1 satisfies
    // `toBeLessThan` all by itself — which is how this assertion went on
    // passing after the emit gained its host argument, while checking
    // nothing. Prove the line is THERE before ordering it.
    const listenAt = d.indexOf("const handle = await gateway.listen(PORT, HOST);");
    expect(listenAt).toBeGreaterThan(-1);
    expect(listenAt).toBeLessThan(d.indexOf("await __control.start();"));
  });

  test("the gateway binds every interface by default — it is the shape's only listener", () => {
    const d = daemon();
    // `gateway.listen`'s own default is 127.0.0.1, which is right for a
    // library and wrong here: this is the managed daemon's ONLY socket, it
    // carries `/healthz`, and the shape ships in an `EXPOSE 8080` image that
    // Docker, the Helm chart and all four PaaS adapters deploy. Omitting the
    // argument bound loopback inside the container, so every probe and every
    // request from outside was refused while the in-container healthcheck
    // still passed — healthy-looking and serving nobody.
    expect(d).toContain('const HOST = process.env.HOST ?? "0.0.0.0";');
    expect(d).toContain("await gateway.listen(PORT, HOST)");
    // The bind has to be visible in the log, or the next person debugging a
    // refused connection has nothing to read. The banner used to print the
    // port alone.
    expect(d).toContain("[managed] gateway listening on ${HOST}:${handle.port}");
  });

  test("HOST is an override, not a hard-coded wildcard", () => {
    // An operator who wants the old posture back must be able to ask for it,
    // and `HOST` is the conventional partner to the `PORT` this emit already
    // reads. It is allow-listed in the supervisor's log scrubber alongside
    // PORT, so its value survives into captured daemon logs.
    const d = daemon();
    expect(d).toContain("process.env.HOST ??");
    expect(d).not.toContain('gateway.listen(PORT, "0.0.0.0")');
  });

  test("control calls append to a HARNESS-level audit log, not a tenant's", () => {
    const d = daemon();
    expect(d).toContain("const CONTROL_AUDIT =");
    expect(d).toContain('process.env.CREWHAUS_SECURITY_AUDIT === "0"');
    expect(d).toContain("await openAuditLog({ rootDir: `${process.cwd()}/.crewhaus/audit` })");
    expect(d).toContain("const __log = CONTROL_AUDIT;");
  });

  test("the public gate rides gateway-server, so control is never on the public port", () => {
    const d = daemon();
    expect(d).toContain("publicGate: (__req) => __control.publicGate(__req),");
    expect(d).not.toContain('"/control/v1');
  });

  test("the schedule fan-out becomes the pokeable lane", () => {
    const d = daemon({ ...ir, schedule: { kind: "interval", everyMs: 3_600_000 } });
    expect(d).toContain('const __scheduleLane = __control.lane({\n  lane: "schedule",');
    // Its next wake is the armed timer's recorded fire time.
    expect(d).toContain("__schedule?.nextAt()");
    // The armed loop fires the lane, so the timer and an operator wake share ONE body.
    expect(d).toContain("onWake: async () => {\n      await __scheduleLane.tick();\n    },");
    expect(d).toContain("for (const __tenantId of Object.keys(TENANT_OVERRIDES))");
  });

  test("no schedule block arms no lane — wake answers lane_not_armed at runtime", () => {
    expect(daemon()).not.toContain("__control.lane({");
  });

  test("counters.turns is bumped by the scheduled fan-out, and managed-runs counts each run's turn", () => {
    const d = daemon({ ...ir, schedule: { kind: "interval", everyMs: 60_000 } });
    expect(d.split("__control.counters.turns++;").length - 1).toBe(1);
    const runs = d.slice(d.indexOf("const managedRuns = createManagedRuns({"));
    expect(runs).toContain("  control: __control,");
  });

  test("drain stops intake, cancels the timer, closes the gateway, THEN sweeps", () => {
    const d = daemon({ ...ir, schedule: { kind: "interval", everyMs: 60_000 } });
    const step = d.slice(d.indexOf("__control.onDrain("), d.indexOf("await __control.start();"));
    expect(step).toContain("janitor.stop();");
    expect(step).toContain("managedRuns.stop();");
    expect(step).toContain("__schedule?.cancel();");
    expect(step).toContain("await handle.close();");
    // The janitor sweep is housekeeping the next boot repeats, so it runs LAST
    // and under its own budget: inside the drain deadline it spent the
    // operator's whole budget (dream/distill model calls) before the listeners
    // had even closed, and the turn the drain existed to finish was SIGTERM'd
    // anyway. A bare `await janitor.runOnce();` in this step is the regression.
    expect(step).not.toContain("await janitor.runOnce();");
    expect(step).toContain("await runDrainSweep(() => janitor.runOnce()");
    expect(step.indexOf("await handle.close();")).toBeLessThan(step.indexOf("runDrainSweep"));
  });

  /**
   * M2 review — the 202's `sessionId` was an ORPHAN on this shape. One tick
   * fans out to a turn per tenant, each minting its own session, so the id the
   * lane minted named nothing; worse, the marker it wrote was a `.jsonl` with
   * no `.json` beside it, which `sweepExpired`, `crewhaus retention` and the
   * janitor's TTL eviction all skip by design.
   */
  describe("the schedule lane does not own the tick's session", () => {
    test("the lane declares ownsSession: false", () => {
      const d = daemon({ ...ir, schedule: { kind: "interval", everyMs: 60_000 } });
      const lane = d.slice(d.indexOf("const __scheduleLane"), d.indexOf("async function __fire"));
      expect(lane).toContain("ownsSession: false,");
    });

    test("the fan-out still mints a session PER TENANT, never the tick's", () => {
      const d = daemon({ ...ir, schedule: { kind: "interval", everyMs: 60_000 } });
      const lane = d.slice(d.indexOf("const __scheduleLane"), d.indexOf("async function __fire"));
      expect(lane).toContain('const __sessionId = `sess_${randomBytes(8).toString("hex")}`;');
      expect(lane).not.toContain("__tick.sessionId");
    });
  });

  test("a tenant reply is flattened before it reaches the pumped log line", () => {
    const d = daemon({ ...ir, schedule: { kind: "interval", everyMs: 60_000 } });
    expect(d).toContain("const __preview = sanitizeControlText(__reply, 200);");
    expect(d).toContain(
      'import { createControlPlane, runDrainSweep, sanitizeControlText } from "@crewhaus/gateway-protocol/control";',
    );
  });
});
