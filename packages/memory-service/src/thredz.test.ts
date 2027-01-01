/**
 * v0.3.0 Goal 3 (design §4.3/§4.4, PR 16) — the Thredz backend flip:
 * alias-routed tool surface (local twins absent), backend-invariant recall
 * fusion, the spec-scoped goal mirror (happy path / quota / offline), the
 * §4.4 degrade paths, and the error-mapping choke point — pinned against the
 * REAL thredz-mcp v0.2.0 contract (`present()` error shapes; plus a guarded
 * integration test that spawns the actual published server.ts read-only).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writersOf } from "@crewhaus/continuity-store";
import { McpHost } from "@crewhaus/mcp-host";
import { ToolCatalog } from "@crewhaus/tool-catalog";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { THREDZ_WIKI_TOOL_NAMES } from "@crewhaus/tool-wiki";
import {
  BACKEND_MARKERS_FILE,
  THREDZ_ALIAS_TOOL_NAMES,
  THREDZ_GOAL_MAP_FILE,
  type ThredzCallResult,
  type ThredzClient,
  type WireMemoryDeps,
  _resetRecordedFallbacksForTest,
  classifyThredzFailure,
  connectThredz,
  extractThredzGoalId,
  memoryFragmentFromIr,
  parseThredzRecallLines,
  thredzTiers,
  wireContinuity,
  wireMemory,
  wireWiki,
} from "./index";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "memory-service-thredz-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// fixtures — the REAL v0.2.0 error text contract (present() shapes)
// ---------------------------------------------------------------------------

const QUOTA_402 =
  'goal_write failed (HTTP 402) — Thredz plan limit reached — the write was NOT saved. Upgrade the plan (or clear unused items) at https://thredz.crewhaus.ai:\n{"code":"quota_exceeded","message":"You\'ve reached your plan\'s goal limit (3). Upgrade to add more."}';
const DISABLED_403 =
  'wiki_stats failed (HTTP 403) — this Thredz API key is disabled — usually a lapsed subscription. Fix billing at https://thredz.crewhaus.ai (Account → Billing); the agent keeps running, but Thredz-backed memory is unavailable until the key is re-enabled:\n{"error":"API key is disabled"}';
const BAD_KEY_403 =
  'wiki_recall failed (HTTP 403) — Thredz rejected this API key — check THREDZ_API_KEY for typos or regenerate the key:\n{"error":"Invalid API key"}';
const NO_KEY_401 =
  'wiki_recall failed (HTTP 401) — no API key reached Thredz — set THREDZ_API_KEY in this MCP server\'s env:\n{"error":"API key required"}';
const RATE_429 =
  "wiki_recall failed (HTTP 429) — Thredz rate limit hit — retry after 30 seconds:\n{}";
const MISSING_KEY_LOCAL =
  'wiki_stats failed (HTTP 0):\n{"error":"THREDZ_API_KEY is not set — set it in your MCP client\'s env for this server"}';
const NETWORK_0 =
  'wiki_recall failed (HTTP 0):\n{"error":"network error reaching thredz.crewhaus.ai: fetch failed"}';

function fakeClient(
  impl: Partial<Record<string, (args: Record<string, unknown>) => ThredzCallResult>> = {},
): { client: ThredzClient; calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    client: {
      async callTool(name, args) {
        calls.push({ name, args });
        const fn = impl[name];
        if (fn !== undefined) return fn(args);
        return { content: `{"_id":"remote-${calls.length}"}`, isError: false };
      },
    },
  };
}

function deps(overrides: Partial<WireMemoryDeps> = {}): {
  deps: WireMemoryDeps;
  registered: RegisteredTool[];
  logs: string[];
} {
  const registered: RegisteredTool[] = [];
  const logs: string[] = [];
  return {
    registered,
    logs,
    deps: {
      catalog: {
        register: (t) => {
          registered.push(t);
        },
      },
      cwd: tmp,
      homeDir: join(tmp, "home"),
      log: (line) => {
        logs.push(line);
      },
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------
// the error-mapping choke point (§4.4/§4.6)
// ---------------------------------------------------------------------------

describe("classifyThredzFailure — status/code shapes, not prose", () => {
  test("maps the v0.2.0 contract onto the four classes", () => {
    expect(classifyThredzFailure(QUOTA_402)).toBe("thredz_quota");
    expect(classifyThredzFailure(DISABLED_403)).toBe("thredz_billing");
    expect(classifyThredzFailure(BAD_KEY_403)).toBe("thredz_auth");
    expect(classifyThredzFailure(NO_KEY_401)).toBe("thredz_auth");
    expect(classifyThredzFailure(RATE_429)).toBe("thredz_rate_limit");
    expect(classifyThredzFailure(MISSING_KEY_LOCAL)).toBe("thredz_auth");
    expect(classifyThredzFailure(NETWORK_0)).toBe("thredz_unavailable");
  });

  test("keys on status, not remediation wording — reworded prose keeps its class", () => {
    expect(classifyThredzFailure("x failed (HTTP 402) — totally new words:\n{}")).toBe(
      "thredz_quota",
    );
    expect(classifyThredzFailure("x failed (HTTP 429):\n{}")).toBe("thredz_rate_limit");
  });
});

describe("extractThredzGoalId", () => {
  test("reads _id from a bare document, a wrapped {goal}, and the single-element-array quirk", () => {
    expect(extractThredzGoalId('{"_id":"abc123","title":"t"}')).toBe("abc123");
    expect(extractThredzGoalId('{"goal":{"_id":"abc123"}}')).toBe("abc123");
    expect(extractThredzGoalId('[{"_id":"abc123"}]')).toBe("abc123");
    expect(extractThredzGoalId('{"id":"xyz"}')).toBe("xyz");
    expect(extractThredzGoalId("not json at all")).toBeUndefined();
  });
});

describe("parseThredzRecallLines — backend-invariant recall bundle shape", () => {
  test("renders [wiki:slug] title — excerpt lines from a results bundle", () => {
    const lines = parseThredzRecallLines(
      JSON.stringify({
        results: [
          {
            slug: "eu-csv",
            title: "EU CSV conventions",
            body: "Semicolon-delimited in most EU locales.",
          },
          { slug: "vat", title: "VAT rates", summary: "Reduced rates vary." },
        ],
      }),
      6,
    );
    expect(lines).toEqual([
      "[wiki:eu-csv] EU CSV conventions — Semicolon-delimited in most EU locales.",
      "[wiki:vat] VAT rates — Reduced rates vary.",
    ]);
  });

  test("caps at k and degrades non-JSON bodies to one excerpt line", () => {
    const many = JSON.stringify({
      articles: [1, 2, 3].map((i) => ({ slug: `s${i}`, title: `t${i}` })),
    });
    expect(parseThredzRecallLines(many, 2)).toHaveLength(2);
    expect(parseThredzRecallLines("plain text bundle", 6)).toEqual([
      "[thredz:wiki] plain text bundle",
    ]);
    expect(parseThredzRecallLines("", 6)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// tool routing (§4.3): local twins absent, recall through the client
// ---------------------------------------------------------------------------

describe("wireMemory with a live thredz connection", () => {
  test("local wiki tools are NOT registered — the alias surface owns the vocabulary; local stores stay untouched", async () => {
    const { client } = fakeClient();
    const { deps: d, registered, logs } = deps({ thredz: { client } });
    const wired = await wireMemory(
      {
        specName: "thredz-on",
        memory: { backend: "thredz", wiki: {} },
        continuity: {},
        thredz: { goals: true, visibility: "private" },
      },
      d,
    );
    const names = registered.map((t) => t.name);
    for (const wikiTool of THREDZ_WIKI_TOOL_NAMES) {
      expect(names).not.toContain(wikiTool);
    }
    // No local wiki store constructed — nothing under .crewhaus/wiki.
    expect(wired.stores.wiki).toBeUndefined();
    expect(existsSync(join(tmp, ".crewhaus", "wiki"))).toBe(false);
    expect(logs.join("")).toContain("[memory] wiki on — thredz backend");
  });

  test("wiki autoRecall fuses thredz wiki_recall lines into the recall seam (same bundle shape)", async () => {
    const { client, calls } = fakeClient({
      wiki_recall: () => ({
        content: JSON.stringify({
          results: [{ slug: "eu-csv", title: "EU CSV", body: "semicolons" }],
        }),
        isError: false,
      }),
    });
    const { deps: d } = deps({ thredz: { client } });
    const wired = await wireMemory(
      {
        specName: "thredz-recall",
        memory: { backend: "thredz", autoRecall: true, wiki: { autoRecall: true, recallK: 3 } },
        thredz: { goals: false },
      },
      d,
    );
    const lines = await wired.options.memory?.recall?.("csv delimiters", 4);
    expect(lines).toContain("[wiki:eu-csv] EU CSV — semicolons");
    expect(calls.some((c) => c.name === "wiki_recall" && c.args["limit"] === 3)).toBe(true);
  });

  test("a Thredz wiki line's item names its slug when the slug fits a ref, and no ref otherwise", async () => {
    const { client } = fakeClient({
      wiki_recall: () => ({
        content: JSON.stringify({
          results: [
            { slug: "eu-csv", title: "EU CSV", body: "semicolons" },
            { slug: "has spaces and <b>markup</b>", title: "Odd", body: "x" },
          ],
        }),
        isError: false,
      }),
    });
    const { deps: d } = deps({ thredz: { client } });
    const wired = await wireMemory(
      {
        specName: "thredz-items",
        memory: { backend: "thredz", wiki: { autoRecall: true, recallK: 3 } },
        thredz: { goals: false },
      },
      d,
    );
    const seam = wired.options.memory;
    const lines = (await seam?.recall?.("csv", 4)) ?? [];
    const items = (await seam?.recallItems?.("csv", 4)) ?? [];
    expect(items.map((i) => i.text)).toEqual(lines);
    expect(items.map((i) => i.ref)).toEqual([
      { store: "wiki", backend: "thredz", localId: "eu-csv" },
      null,
    ]);
  });

  test("a failing thredz recall degrades to an empty contribution with a classified warning", async () => {
    const { client } = fakeClient({
      wiki_recall: () => ({ content: DISABLED_403, isError: true }),
    });
    const { deps: d, logs } = deps({ thredz: { client } });
    const wired = await wireMemory(
      {
        specName: "thredz-recall-fail",
        memory: { backend: "thredz", wiki: { autoRecall: true } },
        thredz: { goals: false },
      },
      d,
    );
    const lines = await wired.options.memory?.recall?.("anything", 4);
    expect(lines).toEqual([]);
    expect(logs.join("")).toContain("wiki recall failed (thredz_billing)");
  });
});

// ---------------------------------------------------------------------------
// §4.4 degrade: thredz configured, no connection
// ---------------------------------------------------------------------------

describe("offline / boot-failure degrade (§4.4)", () => {
  test("thredz configured but deps.thredz null → local backend with ONE warning; the promised wiki surface stays (local tools)", async () => {
    const { deps: d, registered, logs } = deps({ thredz: null });
    const wired = await wireMemory(
      { specName: "thredz-degrade", continuity: {}, thredz: { goals: true } },
      d,
    );
    expect(logs.join("")).toContain("[thredz] unavailable — memory degraded to the local backend");
    // The wiki vocabulary the spec promised is still there — local twins.
    const names = registered.map((t) => t.name);
    for (const wikiTool of THREDZ_WIKI_TOOL_NAMES) {
      expect(names).toContain(wikiTool);
    }
    expect(wired.stores.wiki).toBeDefined();
  });

  test("connectThredz returns null (mcp_boot degrade) when the server cannot boot", async () => {
    const host = new McpHost();
    host.addServer("thredz", {
      transport: "stdio",
      command: "/nonexistent-crewhaus-thredz-test-binary",
      args: [],
    });
    const logs: string[] = [];
    const conn = await connectThredz(host, new ToolCatalog(), {
      log: (l) => {
        logs.push(l);
      },
    });
    expect(conn).toBeNull();
    expect(logs.join("")).toContain("[thredz] boot failed (mcp_boot)");
    await host.disconnectAll();
  });
});

// ---------------------------------------------------------------------------
// goal mirror (§4.4, resolved decision 5)
// ---------------------------------------------------------------------------

describe("goal mirror — spec scope only, local write authoritative", () => {
  test("the store under the mirror notes the conversation of the call", async () => {
    const { client } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-1"}', isError: false }),
      goal_update: () => ({ content: '{"_id":"tz-goal-1"}', isError: false }),
    });
    const { deps: d } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-writers", continuity: {}, thredz: { goals: true } },
      d,
    );
    const dir = wired?.store.dir() ?? "";
    const call = (name: string, input: object, session: string) =>
      wired?.tools
        .find((tool) => tool.name === name)
        ?.execute(input, { bridge: { runContext: { sessionId: session } } } as never);
    await call("GoalWrite", { title: "ship" }, "sess_00000000000000a1");
    expect(writersOf(dir, "goals")).toEqual(["sess_00000000000000a1"]);
    await call("GoalUpdate", { goalId: "goal-0001", title: "ship it" }, "sess_00000000000000b2");
    expect(writersOf(dir, "goals")).toEqual(["sess_00000000000000a1", "sess_00000000000000b2"]);
  });

  test("happy path: writeGoal mirrors goal_write (idempotency key, redacted title), updateGoal mirrors goal_update via the id map", async () => {
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-1","title":"ship"}', isError: false }),
      goal_update: () => ({ content: '{"_id":"tz-goal-1"}', isError: false }),
    });
    const { deps: d } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-spec", continuity: {}, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");

    const goal = await wired.store.writeGoal({ title: "ship the release", target: 3 });
    expect(goal.id).toMatch(/^goal-/);
    const write = calls.find((c) => c.name === "goal_write");
    expect(write?.args["title"]).toBe("ship the release");
    expect(write?.args["targetValue"]).toBe(3);
    expect(write?.args["idempotencyKey"]).toBe(`crewhaus:mirror-spec:${goal.id}`);

    // The id map landed inside the store's own scoped dir.
    const map = JSON.parse(
      readFileSync(join(wired.store.dir(), THREDZ_GOAL_MAP_FILE), "utf-8"),
    ) as Record<string, string>;
    expect(map[goal.id]).toBe("tz-goal-1");

    await wired.store.updateGoal(goal.id, { current: 2 });
    const update = calls.find((c) => c.name === "goal_update");
    expect(update?.args["id"]).toBe("tz-goal-1");
    expect(update?.args["currentValue"]).toBe(2);
  });

  test("a proven goal completes its mirror (currentValue reaches targetValue)", async () => {
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-2"}', isError: false }),
    });
    const { deps: d } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-prove", continuity: {}, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const goal = await wired.store.writeGoal({ title: "one-shot", target: 5 });
    // `claimed` is free (§2.4) — proven would need evidence; claim then check
    // the mirror carries the ladder move as a plain update.
    await wired.store.updateGoal(goal.id, { current: 5 });
    const update = calls.find((c) => c.name === "goal_update");
    expect(update?.args["currentValue"]).toBe(5);
  });

  test("quota (3 goals, free tier): a clear thredz_quota warning — the local write NEVER fails", async () => {
    const { client } = fakeClient({
      goal_write: () => ({ content: QUOTA_402, isError: true }),
    });
    const { deps: d, logs } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-quota", continuity: {}, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const goal = await wired.store.writeGoal({ title: "fourth goal" });
    // Local store is authoritative — the goal exists locally.
    expect((await wired.store.listGoals()).map((g) => g.id)).toContain(goal.id);
    const log = logs.join("");
    expect(log).toContain("goal mirror goal_write skipped (thredz_quota)");
    expect(log).toContain("plan limit");
    // A later update warns-and-skips (no mirrored id), still never throws.
    await wired.store.updateGoal(goal.id, { current: 1 });
    expect(logs.join("")).toContain("has no mirrored Thredz id");
  });

  test("a thrown client error (network death mid-run) also degrades to skip + warn", async () => {
    const client: ThredzClient = {
      async callTool() {
        throw new Error("socket hang up");
      },
    };
    const { deps: d, logs } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-net", continuity: {}, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const goal = await wired.store.writeGoal({ title: "still lands locally" });
    expect((await wired.store.listGoals()).map((g) => g.id)).toContain(goal.id);
    expect(logs.join("")).toContain("goal mirror goal_write skipped (thredz_unavailable)");
  });

  test("session scope NEVER mirrors (resolved decision 5)", async () => {
    const { client, calls } = fakeClient();
    const { deps: d } = deps({ thredz: { client }, sessionScope: "sess_0123456789abcdef" });
    const wired = wireContinuity(
      {
        specName: "mirror-session",
        continuity: { scope: "session" },
        thredz: { goals: true },
      },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    await wired.store.writeGoal({ title: "per-conversation goal" });
    expect(calls).toEqual([]);
  });

  test("a link planted at the id map is neither followed on write nor read (C070)", async () => {
    // The map lives under .crewhaus/, which any agent with a write tool can
    // reach. writeFileSync followed a link there, so one mirrored goal_write
    // truncated and overwrote the file the link named.
    const outside = join(tmp, "outside-rc");
    writeFileSync(outside, "ORIGINAL OPERATOR FILE\n");
    const { client } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-9"}', isError: false }),
      goal_update: () => ({ content: '{"_id":"tz-goal-9"}', isError: false }),
    });
    const { deps: d, logs } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-planted", continuity: {}, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    mkdirSync(wired.store.dir(), { recursive: true });
    symlinkSync(outside, join(wired.store.dir(), THREDZ_GOAL_MAP_FILE));

    const goal = await wired.store.writeGoal({ title: "ship it" });
    expect(readFileSync(outside, "utf-8")).toBe("ORIGINAL OPERATOR FILE\n");
    // The local goal is authoritative and still lands.
    expect((await wired.store.listGoals()).map((g) => g.id)).toContain(goal.id);
    const log = logs.join("");
    expect(log).toContain(`goal mirror map ${THREDZ_GOAL_MAP_FILE} not written`);
    expect(log).toContain(`goal mirror map ${THREDZ_GOAL_MAP_FILE} not read`);
    // The outside file's content is never read as the map either.
    writeFileSync(outside, JSON.stringify({ [goal.id]: "attacker-chosen-id" }));
    await wired.store.updateGoal(goal.id, { current: 1 });
    expect(logs.join("")).toContain("has no mirrored Thredz id");
    // Each refusal is logged once, not on every mirror call.
    const reads = logs.join("").split(`${THREDZ_GOAL_MAP_FILE} not read`).length - 1;
    expect(reads).toBe(1);
  });

  test("a link at the id map to a file inside the store is not read as the map either", async () => {
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: "no id here", isError: false }),
      goal_update: () => ({ content: "{}", isError: false }),
    });
    const { deps: d } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-inlink", continuity: {}, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const goal = await wired.store.writeGoal({ title: "ship it" });
    const decoy = join(wired.store.dir(), "decoy.json");
    writeFileSync(decoy, JSON.stringify({ [goal.id]: "attacker-chosen-id" }));
    symlinkSync(decoy, join(wired.store.dir(), THREDZ_GOAL_MAP_FILE));
    await wired.store.updateGoal(goal.id, { current: 1 });
    expect(calls.filter((c) => c.name === "goal_update")).toEqual([]);
  });

  test("the id map is created owner-only", async () => {
    const { client } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-10"}', isError: false }),
    });
    const { deps: d } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-mode", continuity: {}, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    await wired.store.writeGoal({ title: "private" });
    expect(statSync(join(wired.store.dir(), THREDZ_GOAL_MAP_FILE)).mode & 0o777).toBe(0o600);
  });

  test("goals: false turns the mirror off", async () => {
    const { client, calls } = fakeClient();
    const { deps: d } = deps({ thredz: { client } });
    const wired = wireContinuity(
      { specName: "mirror-off", continuity: {}, thredz: { goals: false } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    await wired.store.writeGoal({ title: "not mirrored" });
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// wireWiki granular + fragment threading
// ---------------------------------------------------------------------------

describe("wireWiki backend selection", () => {
  test("thredz active → backend thredz, no store, no tools", () => {
    const { client } = fakeClient();
    const { deps: d } = deps({ thredz: { client } });
    const wired = wireWiki({ specName: "ww-thredz", thredz: {} }, d);
    expect(wired?.backend).toBe("thredz");
    expect(wired?.store).toBeNull();
    expect(wired?.tools).toEqual([]);
  });

  test("explicit wiki.enabled false wins even on thredz", () => {
    const { client } = fakeClient();
    const { deps: d } = deps({ thredz: { client } });
    expect(
      wireWiki({ specName: "ww-off", memory: { wiki: { enabled: false } }, thredz: {} }, d),
    ).toBeNull();
  });

  test("local path still returns store + tools + recall lines", async () => {
    const { deps: d } = deps();
    const wired = wireWiki({ specName: "ww-local", memory: { wiki: {} } }, d);
    expect(wired?.backend).toBe("file");
    await wired?.store?.write({ slug: "hello", title: "Hello", body: "A body of knowledge." });
    const lines = await wired?.recall("knowledge", 3);
    expect(lines?.[0]).toContain("[wiki:hello] Hello");
  });
});

describe("memoryFragmentFromIr carries the thredz slice", () => {
  test("goals/visibility/agentName carried; credential fields never enter the fragment", () => {
    const fragment = memoryFragmentFromIr({
      name: "frag",
      thredz: { goals: true, visibility: "private", agentName: "my-expert" },
    });
    expect(fragment.thredz).toEqual({ goals: true, visibility: "private", agentName: "my-expert" });
    expect(JSON.stringify(fragment)).not.toContain("apiKey");
  });
});

// ---------------------------------------------------------------------------
// the REAL published server (thredz-mcp v0.2.0) — guarded, read-only, no
// network: with an empty THREDZ_API_KEY every tool call short-circuits
// before any fetch, so this pins the actual wire contract (handshake, the
// 25-tool list, the missing-key error text) without touching the API.
// ---------------------------------------------------------------------------

const REAL_SERVER_CANDIDATES = [
  // sibling checkout of a normal factory clone: <parent>/thredz-mcp
  resolve(import.meta.dir, "../../../..", "thredz-mcp", "server.ts"),
  // sibling checkout when factory runs from a .claude worktree
  resolve(import.meta.dir, "../../../../../../..", "thredz-mcp", "server.ts"),
];
const REAL_SERVER = REAL_SERVER_CANDIDATES.find((p) => existsSync(p));

describe.skipIf(REAL_SERVER === undefined)("real thredz-mcp v0.2.0 contract (read-only)", () => {
  test("connectThredz registers all 16 aliases against the published tool list; missing-key errors classify thredz_auth", async () => {
    if (REAL_SERVER === undefined) throw new Error("unreachable (skipIf)");
    const host = new McpHost();
    host.addServer("thredz", {
      transport: "stdio",
      command: "bun",
      args: [REAL_SERVER],
      env: { THREDZ_API_KEY: "" },
    });
    const catalog = new ToolCatalog();
    const logs: string[] = [];
    try {
      const conn = await connectThredz(host, catalog, {
        log: (l) => {
          logs.push(l);
        },
      });
      expect(conn).not.toBeNull();
      // Every alias name the wiring pins is advertised by the real server.
      for (const name of THREDZ_ALIAS_TOOL_NAMES) {
        expect(catalog.has(name)).toBe(true);
      }
      expect(logs.join("")).not.toContain("does not advertise");
      // Messaging tools are never exposed by the memory knob.
      expect(catalog.has("message_send")).toBe(false);
      expect(catalog.has("thredz__message_send")).toBe(false);
      // The pre-flight missing-key error is the real contract text and
      // classifies as auth — no network involved.
      const res = await conn?.client.callTool("wiki_stats", {});
      expect(res?.isError).toBe(true);
      expect(classifyThredzFailure(res?.content ?? "")).toBe("thredz_auth");
    } finally {
      await host.disconnectAll();
    }
  }, 20000);
});

// ---------------------------------------------------------------------------
// design/0.8.0 §6.3 — the mirror forwards the proof options
// ---------------------------------------------------------------------------

describe("goal mirror × continuity.proof", () => {
  test("off: a goal proven by assertion passes through the mirror unverified and completes the remote goal", async () => {
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-off"}', isError: false }),
    });
    const { deps: d } = deps({
      thredz: { client, serverName: "thredz" },
      sessionScope: "sess_0123456789abcdef",
    });
    const wired = wireContinuity(
      { specName: "mirror-off", continuity: { proof: "off" }, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const goalWrite = wired.tools.find((t) => t.name === "GoalWrite");
    const goalUpdate = wired.tools.find((t) => t.name === "GoalUpdate");
    await goalWrite?.execute({ title: "ship", target: 2 });
    // No session log exists: had the wrapper dropped the proof options, this
    // would verify and fail with "no verified evidence".
    expect(
      await goalUpdate?.execute({
        goalId: "goal-0001",
        status: "proven",
        evidence: [{ toolUseId: "tu_said" }],
      }),
    ).toContain("[proven (unverified)] ship");
    const [goal] = await wired.store.listGoals();
    expect(goal?.unverified?.[0]?.toolUseId).toBe("tu_said");
    const update = calls.find((c) => c.name === "goal_update");
    expect(update?.args).toEqual({ id: "tz-goal-off", targetValue: 2, currentValue: 2 });
  });

  test("require: progress that would complete the remote goal never reaches the mirror", async () => {
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-req"}', isError: false }),
    });
    const { deps: d } = deps({ thredz: { client, serverName: "thredz" } });
    const wired = wireContinuity(
      { specName: "mirror-require", continuity: { proof: "require" }, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const goalWrite = wired.tools.find((t) => t.name === "GoalWrite");
    const goalUpdate = wired.tools.find((t) => t.name === "GoalUpdate");
    await goalWrite?.execute({ title: "ship", target: 2 });
    await expect(goalUpdate?.execute({ goalId: "goal-0001", current: 2 })).rejects.toThrow(
      "goal-0001 is open, not proven",
    );
    expect(calls.some((c) => c.name === "goal_update")).toBe(false);
  });

  test("the mirror forwards the store guard: a refusal under the lock never reaches Thredz", async () => {
    // require's at-target check runs as a store guard (under the lock, on
    // the record as written). A wrapper that dropped it would let a racing
    // session complete the remote goal.
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-guard"}', isError: false }),
    });
    const { deps: d } = deps({ thredz: { client, serverName: "thredz" } });
    const wired = wireContinuity(
      { specName: "mirror-guard", continuity: { proof: "require" }, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    await wired.store.writeGoal({ title: "ship", target: 2 });
    const seen: number[] = [];
    await expect(
      wired.store.updateGoal(
        "goal-0001",
        { current: 2 },
        {
          guard: (next) => {
            seen.push(next.current ?? -1);
            throw new Error("refused under the lock");
          },
        },
      ),
    ).rejects.toThrow("refused under the lock");
    expect(seen).toEqual([2]);
    expect((await wired.store.listGoals())[0]?.current).toBeUndefined();
    expect(calls.some((c) => c.name === "goal_update")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// design/0.8.0 §6.3 — under require the mirror completes only a VERIFIED goal
// ---------------------------------------------------------------------------

describe("goal mirror × continuity.proof: require completes only a verified goal", () => {
  const SESS = "sess_0123456789abcdef";

  /** Wire continuity over the same `tmp` store; `down` makes goal_update 503. */
  function wire(proof: "off" | "require" | "ladder", state: { down: boolean }) {
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-1"}', isError: false }),
      goal_update: () =>
        state.down
          ? { content: "goal_update failed (HTTP 503) — Service Unavailable", isError: true }
          : { content: '{"_id":"tz-goal-1"}', isError: false },
    });
    const { deps: d } = deps({ thredz: { client, serverName: "thredz" }, sessionScope: SESS });
    const wired = wireContinuity(
      { specName: "mirror-proof", continuity: { proof }, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const tool = (name: string): RegisteredTool => {
      const found = wired.tools.find((t) => t.name === name);
      if (found === undefined) throw new Error(`${name} not registered`);
      return found;
    };
    return { wired, calls, tool };
  }

  const updates = (calls: ReturnType<typeof fakeClient>["calls"]) =>
    calls.filter((c) => c.name === "goal_update").map((c) => c.args);

  test("a goal proven by assertion (off run, Thredz down) is never completed by a later require update", async () => {
    const state = { down: false };
    const off = wire("off", state);
    await off.tool("GoalWrite").execute({ title: "ship 10 releases", target: 10 });
    state.down = true; // the off run's completing mirror update never lands
    await off.tool("GoalUpdate").execute({
      goalId: "goal-0001",
      status: "proven",
      evidence: [{ toolUseId: "tu_said" }],
    });
    state.down = false;

    const req = wire("require", state);
    await expect(
      req.tool("GoalUpdate").execute({ goalId: "goal-0001", current: 10 }),
    ).rejects.toThrow("goal-0001 is proven (unverified)");
    // Progress below the target is allowed, and mirrors as progress.
    expect(await req.tool("GoalUpdate").execute({ goalId: "goal-0001", current: 3 })).toContain(
      "[proven (unverified)] ship 10 releases (3/10)",
    );
    // A title edit mirrors as a title edit.
    await req.tool("GoalUpdate").execute({ goalId: "goal-0001", title: "ship ten releases" });
    expect(updates(req.calls)).toEqual([
      { id: "tz-goal-1", currentValue: 3 },
      { id: "tz-goal-1", title: "ship ten releases" },
    ]);
  });

  test("a goal hand-edited to proven with no proof completes nothing remote under require", async () => {
    const state = { down: false };
    const req = wire("require", state);
    await req.tool("GoalWrite").execute({ title: "ship", target: 10 });
    const goalsPath = join(req.wired.store.dir(), "goals.yaml");
    writeFileSync(
      goalsPath,
      readFileSync(goalsPath, "utf8").replace("status: open", "status: proven"),
    );
    expect((await req.wired.store.listGoals())[0]?.status).toBe("proven");
    await req.tool("GoalUpdate").execute({ goalId: "goal-0001", title: "ship it" });
    expect(updates(req.calls)).toEqual([{ id: "tz-goal-1", title: "ship it" }]);
  });

  test("a goal proven with VERIFIED evidence still completes its mirror under require", async () => {
    const dir = join(tmp, ".crewhaus", "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${SESS}.jsonl`),
      `${JSON.stringify({ ts: 1, version: 1, kind: "tool_use", payload: { id: "tu_rel", name: "Bash", input: { cmd: "release" } } })}\n` +
        `${JSON.stringify({ ts: 2, version: 1, kind: "tool_result", payload: { toolUseId: "tu_rel", content: "10 shipped", isError: false } })}\n`,
    );
    const req = wire("require", { down: false });
    await req.tool("GoalWrite").execute({ title: "ship", target: 10 });
    await req.tool("GoalUpdate").execute({
      goalId: "goal-0001",
      current: 10,
      status: "proven",
      evidence: [{ toolUseId: "tu_rel" }],
    });
    expect(updates(req.calls)).toEqual([{ id: "tz-goal-1", targetValue: 10, currentValue: 10 }]);
  });

  test("ladder: the same hand-edited proven goal completes its mirror, as before 0.8.0", async () => {
    const lad = wire("ladder", { down: false });
    await lad.tool("GoalWrite").execute({ title: "ship", target: 10 });
    const goalsPath = join(lad.wired.store.dir(), "goals.yaml");
    writeFileSync(
      goalsPath,
      readFileSync(goalsPath, "utf8").replace("status: open", "status: proven"),
    );
    await lad.tool("GoalUpdate").execute({ goalId: "goal-0001", title: "ship it" });
    expect(updates(lad.calls)).toEqual([
      { id: "tz-goal-1", title: "ship it", targetValue: 10, currentValue: 10 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Under require a goal's frozen proofs are read again from their logs before
// the mirror completes the remote goal.
// ---------------------------------------------------------------------------

describe("goal mirror × require rechecks frozen proofs", () => {
  const SESS = "sess_0123456789abcdef";

  function wire(proof: "require" | "ladder") {
    const { client, calls } = fakeClient({
      goal_write: () => ({ content: '{"_id":"tz-goal-1"}', isError: false }),
      goal_update: () => ({ content: '{"_id":"tz-goal-1"}', isError: false }),
    });
    const { deps: d } = deps({ thredz: { client, serverName: "thredz" }, sessionScope: SESS });
    const wired = wireContinuity(
      { specName: "mirror-recheck", continuity: { proof }, thredz: { goals: true } },
      d,
    );
    if (wired === null) throw new Error("continuity not wired");
    const tool = (name: string): RegisteredTool => {
      const found = wired.tools.find((t) => t.name === name);
      if (found === undefined) throw new Error(`${name} not registered`);
      return found;
    };
    const updates = () => calls.filter((c) => c.name === "goal_update").map((c) => c.args);
    return { wired, tool, updates };
  }

  /** Rewrite goals.yaml with goal-0001 proven by a frozen proof no log holds (JSON is YAML). */
  function handProve(storeDir: string): void {
    writeFileSync(
      join(storeDir, "goals.yaml"),
      JSON.stringify({
        version: 1,
        goals: [
          {
            id: "goal-0001",
            title: "ship",
            status: "proven",
            target: 10,
            current: 2,
            proofs: [
              {
                toolUseId: "tu_made_up",
                sessionId: SESS,
                toolName: "Bash",
                inputHash: "sha256:00",
                resultDigest: "10 shipped",
                verifiedAt: "2026-07-13T00:00:00.000Z",
              },
            ],
            createdAt: "2026-07-13T00:00:00.000Z",
            updatedAt: "2026-07-13T00:00:00.000Z",
          },
        ],
      }),
    );
  }

  test("a hand-proved goal never sends currentValue = targetValue", async () => {
    const req = wire("require");
    await req.tool("GoalWrite").execute({ title: "ship", target: 10 });
    handProve(req.wired.store.dir());
    await req.tool("GoalUpdate").execute({ goalId: "goal-0001", title: "ship it" });
    expect(req.updates()).toEqual([{ id: "tz-goal-1", title: "ship it" }]);
  });

  test("the ladder completes the same goal, reading no log", async () => {
    const lad = wire("ladder");
    await lad.tool("GoalWrite").execute({ title: "ship", target: 10 });
    handProve(lad.wired.store.dir());
    await lad.tool("GoalUpdate").execute({ goalId: "goal-0001", title: "ship it" });
    expect(lad.updates()).toEqual([
      { id: "tz-goal-1", title: "ship it", targetValue: 10, currentValue: 10 },
    ]);
  });

  test("the wrapped store carries the new store methods through its spread", () => {
    const req = wire("require");
    const store = req.wired.store;
    expect(typeof store.planClear).toBe("function");
    expect(typeof store.listScopes).toBe("function");
    expect(typeof store.storeFiles).toBe("function");
    expect(typeof store.recheckProofs).toBe("function");
    expect(store.storeFiles()).toContain(join(store.dir(), "goals.yaml"));
  });

  test("wireContinuity's seam carries the store's files", () => {
    const req = wire("require");
    const files = req.wired.continuity.storeFiles ?? [];
    const spec = join(tmp, ".crewhaus", "state", "mirror-recheck");
    expect(files).toEqual(
      [
        "focus.md",
        "goals.yaml",
        "plans",
        "handoff.md",
        "sessions",
        "thredz-goals.json",
        "writers.jsonl",
        ".lock",
      ].map((n) => join(spec, n)),
    );
  });
});

describe("a declared Thredz backend that falls back is recorded", () => {
  beforeEach(() => _resetRecordedFallbacksForTest());

  const markersOf = (): Array<Record<string, unknown>> => {
    const file = join(tmp, BACKEND_MARKERS_FILE);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  };

  test("no connection: one marker per tier the fragment routes there, 0600, ids and closed codes only", async () => {
    const { deps: d, logs } = deps();
    await wireMemory(
      {
        specName: "fallback-spec",
        memory: { backend: "thredz", wiki: {} },
        continuity: {},
        thredz: { goals: true },
      },
      d,
    );
    const markers = markersOf();
    expect(markers.map((m) => m["tier"])).toEqual(["wiki", "goals"]);
    for (const m of markers) {
      expect(m).toEqual({
        v: 1,
        at: expect.any(String),
        pid: process.pid,
        spec: "fallback-spec",
        tier: m["tier"],
        declared: "thredz",
        effective: "local",
        cause: "unavailable",
      });
    }
    expect(statSync(join(tmp, BACKEND_MARKERS_FILE)).mode & 0o777).toBe(0o600);
    // The degrade line stays.
    expect(logs.join("")).toContain("[thredz] unavailable");
  });

  test("a wiki turned off writes no wiki marker; a declared learning block adds one for learning", async () => {
    const { deps: d } = deps();
    await wireMemory(
      {
        specName: "fallback-spec",
        memory: { wiki: { enabled: false } },
        thredz: { goals: false },
        learning: {},
      },
      d,
    );
    expect(markersOf().map((m) => m["tier"])).toEqual(["gaps"]);
    expect(thredzTiers({ specName: "s", thredz: {}, continuity: { scope: "session" } })).toEqual([
      "wiki",
    ]);
  });

  test("two wireMemory calls in one process write one line per tier; another spec, or another directory, its own", async () => {
    const fragment = {
      specName: "fallback-spec",
      memory: { backend: "thredz" as const, wiki: {} },
      continuity: {},
      thredz: { goals: true },
    };
    for (let i = 0; i < 3; i += 1) await wireMemory(fragment, deps().deps);
    expect(markersOf().map((m) => m["tier"])).toEqual(["wiki", "goals"]);
    await wireMemory({ ...fragment, specName: "other-spec" }, deps().deps);
    expect(markersOf().map((m) => `${m["spec"]}/${m["tier"]}`)).toEqual([
      "fallback-spec/wiki",
      "fallback-spec/goals",
      "other-spec/wiki",
      "other-spec/goals",
    ]);
    // A tier that joins later is written then, and only it.
    await wireMemory({ ...fragment, learning: {} }, deps().deps);
    expect(
      markersOf()
        .slice(4)
        .map((m) => m["tier"]),
    ).toEqual(["gaps"]);
    // The same directory under another name is the same harness.
    const alias = join(dirname(tmp), `${basename(tmp)}-alias`);
    symlinkSync(tmp, alias);
    try {
      await wireMemory(fragment, { ...deps().deps, cwd: alias });
      expect(markersOf()).toHaveLength(5);
    } finally {
      rmSync(alias);
    }
  });

  test("a marker that could not be written is tried again", async () => {
    const fragment = {
      specName: "fallback-spec",
      memory: { backend: "thredz" as const, wiki: {} },
    };
    mkdirSync(join(tmp, BACKEND_MARKERS_FILE), { recursive: true });
    const { deps: d, logs } = deps();
    await wireMemory(fragment, d);
    expect(logs.join("")).toContain("backend fallback not recorded");
    rmSync(join(tmp, BACKEND_MARKERS_FILE), { recursive: true });
    await wireMemory(fragment, deps().deps);
    expect(markersOf().map((m) => m["tier"])).toEqual(["wiki"]);
  });

  test("a live connection writes none", async () => {
    const { client } = fakeClient();
    const { deps: d } = deps({ thredz: { client } });
    await wireMemory(
      {
        specName: "live-spec",
        memory: { backend: "thredz", wiki: {} },
        continuity: {},
        thredz: { goals: true },
      },
      d,
    );
    expect(markersOf()).toEqual([]);
  });
});

describe("the continuity seam names what its tail rendered", () => {
  test("tailRefs lists the focus, the active plan and each open goal of the last render, with spec and partition", async () => {
    const { deps: d } = deps();
    const wired = wireContinuity({ specName: "tail-spec", continuity: {} }, d);
    if (wired === null) throw new Error("continuity was not wired");
    const seam = wired.continuity;
    expect(await seam.tailRefs?.()).toEqual([]);
    const plan = await wired.store.createPlan({ title: "Ship", steps: ["draft", "send"] });
    await wired.store.setActivePlan(plan.id);
    await wired.store.writeFocus("ship the report");
    const goal = await wired.store.writeGoal({ title: "Report sent" });
    const text = await seam.loadPlan();
    expect(text).toContain("ship the report");
    const where = { backend: "local", spec: "tail-spec", partition: "-" };
    expect(await seam.tailRefs?.()).toEqual([
      {
        store: "focus",
        ...where,
        localId: "focus",
        lines: [0, 1],
        units: [{ text: "ship the report", lines: [0, 1] }],
      },
      {
        store: "plan",
        ...where,
        localId: plan.id,
        lines: [2, 5],
        units: [
          { text: "Ship", lines: [2, 3] },
          { text: "draft", lines: [3, 4] },
          { text: "send", lines: [4, 5] },
        ],
      },
      {
        store: "goal",
        ...where,
        localId: goal.id,
        lines: [7, 8],
        units: [{ text: "Report sent", lines: [7, 8] }],
      },
    ]);
    expect(plan.id).toMatch(/^plan-\d{4}$/);
    expect(goal.id).toMatch(/^goal-\d{4}$/);
  });

  test("each ref's lines are the ones that render it, a focus over several lines included", async () => {
    const { deps: d } = deps();
    const wired = wireContinuity({ specName: "span-spec", continuity: {} }, d);
    if (wired === null) throw new Error("continuity was not wired");
    const plan = await wired.store.createPlan({ title: "Ship", steps: ["draft", "send"] });
    await wired.store.setActivePlan(plan.id);
    await wired.store.writeFocus("first line\n\nthird line");
    for (const title of ["Report sent", "Summary sent"]) await wired.store.writeGoal({ title });
    const lines = ((await wired.continuity.loadPlan()) ?? "").split("\n");
    const spans = (await wired.continuity.tailRefs?.()) ?? [];
    const textOf = (span: readonly [number, number] | undefined): string =>
      span === undefined ? "" : lines.slice(span[0], span[1]).join("\n");
    expect(spans.map((ref) => textOf(ref.lines))).toEqual([
      "focus: first line\n\nthird line",
      `${plan.id} — Ship\n1. [open] draft\n2. [open] send`,
      "- goal-0001 [open] Report sent",
      "- goal-0002 [open] Summary sent",
    ]);
    // Each unit is the text it renders, on the lines it is rendered on.
    for (const ref of spans) {
      for (const unit of ref.units ?? []) expect(textOf(unit.lines)).toContain(unit.text);
    }
    expect(spans.flatMap((ref) => (ref.units ?? []).map((unit) => unit.text))).toEqual([
      "first line\n\nthird line",
      "Ship",
      "draft",
      "send",
      "Report sent",
      "Summary sent",
    ]);
  });
});
