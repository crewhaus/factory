/**
 * The spec's write side, its trust tiers, and the builders.
 *
 * The load-bearing assertions here are about REFUSALS and SIDE EFFECTS, not
 * payload shapes:
 *
 *   - a human-owned path cannot be written without the typed confirmation,
 *     and the refusal names the review route (the tier split is enforced on
 *     the SERVER — a UI-only badge would be decoration);
 *   - a preview never touches the file, and a rejected batch leaves the spec
 *     byte-identical (there is no half-applied state);
 *   - the effective-config viewer marks a materialized default as
 *     `default`, because echoing raw YAML is the thing it replaces;
 *   - a credential literal or a never-expanding `$VAR` in an MCP env map is
 *     REFUSED, not masked-and-stored;
 *   - pins/rollbacks shell the audited `deploy` verb rather than writing
 *     `manifest.json`, so the argv itself is the contract.
 *
 * No fixture here carries a realistic secret: the one credential-shaped
 * literal is built from string parts at runtime.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gradersConfigHash, parseGradersConfig } from "@crewhaus/eval-grader";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { CRITERIA_APPLY_CMD } from "@crewhaus/quality-service/criteria-history";
import { parseSpec } from "@crewhaus/spec";
import { DELTA_090_KEYS } from "@crewhaus/spec-patch";
import { specRev } from "@crewhaus/spec-patch/commit";
import { v1Home } from "./__test__/v1-home";
import {
  CRITERIA_APPLY_VERB,
  lintMcpEnv,
  looksLikeCredential,
  newlyMaskedSpan,
  scanGraders,
  scanMcpServers,
  sseUrlCredential,
  wizardCreate,
} from "./builders";
import { MAX_TEXT_BYTES } from "./constants";
import { makeFixtureHarness } from "./fixture";
import {
  SECURITY_SURFACES,
  classifyPath,
  declaredPaths,
  effectiveConfig,
  effectiveConfigOf,
  isAutoTunable,
  maskedPlaceholderPaths,
  provenanceOf,
  registryDirName,
  renderDiff,
  specSchemaView,
  unknownKeyPaths,
} from "./spec-edit";
import { type TestServer, bootTestServer } from "./testkit";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");

/** A VALID cli spec — the fixture synthesizer's default one deliberately is
 *  not, and half of this surface only means anything on a spec that parses. */
const VALID_SPEC = [
  "name: spec-edit-fixture",
  "target: cli",
  "agent:",
  "  model: anthropic/claude-sonnet-4",
  "  instructions: |",
  "    You are a fixture. Answer briefly.",
  "    Note: this line is prose, not a key.",
  "  max_tokens: 4096",
  "permissions:",
  "  mode: default",
  "memory:",
  "  enabled: true",
  "",
].join("\n");

// ---------------------------------------------------------------------------
// pure units
// ---------------------------------------------------------------------------

describe("the lenient path scan", () => {
  test("block-scalar prose never becomes a path", () => {
    const paths = declaredPaths(VALID_SPEC).map((p) => p.join("."));
    expect(paths).toContain("agent.instructions");
    expect(paths).toContain("agent.max_tokens");
    // `Note: this line is prose` sits inside the block scalar.
    expect(paths.some((p) => p.includes("Note"))).toBe(false);
  });

  test("nesting is tracked by indentation, and siblings pop the stack", () => {
    expect(declaredPaths(VALID_SPEC).map((p) => p.join("."))).toEqual([
      "name",
      "target",
      "agent",
      "agent.model",
      "agent.instructions",
      "agent.max_tokens",
      "permissions",
      "permissions.mode",
      "memory",
      "memory.enabled",
    ]);
  });

  test("a sequence's items are represented by their container, never by index", () => {
    const yaml = [
      "name: x",
      "target: workflow",
      "steps:",
      "  - name: draft",
      "    tools:",
      "      - Fetch",
      "",
    ].join("\n");
    expect(declaredPaths(yaml).map((p) => p.join("."))).toEqual(["name", "target", "steps"]);
  });

  test("a spec a schema version ahead still yields its paths", () => {
    const yaml = ["name: x", "target: cli", "some_future_block:", "  knob: 1", ""].join("\n");
    expect(declaredPaths(yaml).map((p) => p.join("."))).toContain("some_future_block.knob");
  });
});

describe("trust tiers", () => {
  test("agent.instructions is auto-tunable on cli — the same rule the optimizer runs under", () => {
    expect(isAutoTunable("cli", ["agent", "instructions"])).toBe(true);
    expect(classifyPath("cli", ["agent", "instructions"]).tier).toBe("auto-tunable");
  });

  test("permissions and the model roster are human-owned SECURITY surfaces", () => {
    for (const path of [["permissions", "mode"], ["agent", "model"], ["watchme"], ["plugins"]]) {
      const row = classifyPath("cli", path);
      expect(`${path.join(".")}:${row.tier}:${row.securitySurface}`).toBe(
        `${path.join(".")}:human-owned:true`,
      );
      expect(row.reason.length).toBeGreaterThan(10);
    }
  });

  test("who may call a deployed worker's /chat is a human-owned SECURITY surface", () => {
    for (const target of ["cli", "workflow", "graph"] as const) {
      for (const path of [["cf_worker"], ["cf_worker", "public_chat"]]) {
        const row = classifyPath(target, path);
        expect(`${target}:${path.join(".")}:${row.tier}:${row.securitySurface}`).toBe(
          `${target}:${path.join(".")}:human-owned:true`,
        );
        expect(row.reason).toContain("decides who may call a deployed worker's /chat");
      }
    }
  });

  test("a SECURITY surface stays human-owned even when OPTIMIZABLE_PATHS lists it", () => {
    // `transaction_policy`, `chains`, `security.*` and the `model_pool`
    // policy knobs are in BOTH tables. Reading OPTIMIZABLE_PATHS first made
    // the SECURITY_SURFACES rows dead for exactly the paths they were
    // written to gate: the on-chain value ceiling could be raised, and
    // pre-broadcast simulation switched off, with no typed confirmation.
    for (const path of [
      ["transaction_policy"],
      ["transaction_policy", "maxValueWei"],
      ["transaction_policy", "simulationRequired"],
      ["chains"],
      ["chains", "0", "rpcUrls"],
      ["security", "justification"],
      ["agent", "model_pool", "policy"],
    ]) {
      const row = classifyPath("cli", path);
      expect(`${path.join(".")}:${row.tier}:${row.securitySurface}`).toBe(
        `${path.join(".")}:human-owned:true`,
      );
    }
    // The OPTIMIZER's whitelist is untouched — the two tables answer
    // different questions, and the badge's reason says which is which.
    expect(isAutoTunable("cli", ["transaction_policy"])).toBe(true);
    expect(classifyPath("cli", ["transaction_policy"]).reason).toContain("typed confirmation");
  });

  test("tool_config and intent are security surfaces wherever a shape places them", () => {
    const surfaces: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["cli", ["intent", "purpose"]],
      ["cli", ["intent"]],
      ["cli", ["tool_config", "http"]],
      ["channel", ["agent", "tool_config", "http"]],
      ["managed", ["agent", "tool_config", "http"]],
      ["workflow", ["steps", "0", "tool_config", "http"]],
      ["graph", ["nodes", "classify", "tool_config", "http"]],
      ["crew", ["roles", "writer", "tool_config", "http"]],
      ["cli", ["agent", "sub_agents", "helper", "tool_config", "http"]],
    ];
    for (const [target, path] of surfaces) {
      expect(classifyPath(target, path).securitySurface, path.join(".")).toBe(true);
    }
  });

  test("a graph node called intent is not the intent block", () => {
    expect(classifyPath("graph", ["nodes", "intent", "instructions"]).securitySurface).toBe(false);
    expect(classifyPath("crew", ["roles", "intent", "instructions"]).securitySurface).toBe(false);
  });

  test("the security rows of the owner-keys table are the tail of SECURITY_SURFACES", () => {
    const rows = DELTA_090_KEYS.filter((key) => key.security);
    expect(rows.length).toBeGreaterThan(0);
    expect(SECURITY_SURFACES.slice(-rows.length)).toEqual(
      rows.map((key) => ({
        prefix: key.pattern,
        reason: key.reason,
        ...(key.root === true ? {} : { anywhere: true as const }),
      })),
    );
    expect(SECURITY_SURFACES.filter((row) => row.prefix.join(".") === "intent").length).toBe(1);
  });

  test("a security surface on a step, a node or a role is human-owned", () => {
    for (const [target, path, tunable] of [
      ["workflow", ["steps", "0", "tools"], false],
      ["workflow", ["steps", "0", "tool_config"], false],
      ["workflow", ["steps", "0", "model"], false],
      ["workflow", ["steps", "0", "model_pool", "policy"], true],
      ["workflow", ["steps", "0", "model_pool", "learning"], true],
      ["workflow", ["steps", "0", "permissions", "allow"], false],
      ["workflow", ["steps", "0", "mcp_servers", "docs"], true],
      ["graph", ["nodes", "a", "tools"], false],
      ["graph", ["nodes", "b", "hitl"], false],
      ["crew", ["roles", "lead", "tools"], false],
    ] as const) {
      // Where the optimizer's table admits the path, only the security surface
      // can answer; a grant, a model or a gate the table no longer reaches by
      // prefix (#514) is human-owned on both counts.
      expect(`${target}:${path.join(".")}:${isAutoTunable(target, [...path])}`).toBe(
        `${target}:${path.join(".")}:${tunable}`,
      );
      const row = classifyPath(target, [...path]);
      expect(`${target}:${path.join(".")}:${row.tier}:${row.securitySurface}`).toBe(
        `${target}:${path.join(".")}:human-owned:true`,
      );
    }
    // The fields beside them stay tunable, on each host.
    for (const [target, path] of [
      ["workflow", ["steps", "0", "instructions"]],
      ["workflow", ["steps", "0", "temperature"]],
      ["graph", ["nodes", "a", "instructions"]],
      ["crew", ["roles", "lead", "instructions"]],
    ] as const) {
      expect(`${target}:${path.join(".")}:${classifyPath(target, [...path]).tier}`).toBe(
        `${target}:${path.join(".")}:auto-tunable`,
      );
    }
  });

  test("the rows for a step, a node and a role carry their own tool_config row", () => {
    // The group starts at its `tools` row, after the root `tool_config` row, so a
    // step's tool config is human-owned whatever that root row matches.
    const start = SECURITY_SURFACES.findIndex(
      (row) => row.anywhere === true && row.prefix.join(".") === "tools",
    );
    expect(start).toBeGreaterThan(-1);
    const rootRow = SECURITY_SURFACES.findIndex((row) => row.prefix.join(".") === "tool_config");
    expect(rootRow).toBeGreaterThan(-1);
    expect(rootRow).toBeLessThan(start);
    const own = SECURITY_SURFACES.slice(start).filter(
      (row) => row.prefix.join(".") === "tool_config",
    );
    expect(own).toEqual([
      {
        prefix: ["tool_config"],
        anywhere: true,
        reason: "tool config decides what the agent's tools may reach",
      },
    ]);
  });

  test("a whole step, node or role, and the list or map of them, takes the typed confirmation", () => {
    for (const [target, path] of [
      ["workflow", ["steps"]],
      ["workflow", ["steps", "0"]],
      ["graph", ["nodes"]],
      ["graph", ["nodes", "a"]],
      ["crew", ["roles"]],
      ["crew", ["roles", "lead"]],
    ] as const) {
      // Inside the optimizer's table, so only the security surface can answer.
      expect(`${target}:${path.join(".")}:${isAutoTunable(target, [...path])}`).toBe(
        `${target}:${path.join(".")}:true`,
      );
      const row = classifyPath(target, [...path]);
      expect(`${target}:${path.join(".")}:${row.tier}:${row.securitySurface}`).toBe(
        `${target}:${path.join(".")}:human-owned:true`,
      );
      expect(row.reason).toContain("tools, permissions");
      expect(row.reason).toContain("typed confirmation");
    }
    // A field inside one is classified on its own.
    for (const [target, path] of [
      ["workflow", ["steps", "0", "instructions"]],
      ["graph", ["nodes", "a", "instructions"]],
      ["crew", ["roles", "lead", "instructions"]],
    ] as const) {
      expect(`${target}:${path.join(".")}:${classifyPath(target, [...path]).tier}`).toBe(
        `${target}:${path.join(".")}:auto-tunable`,
      );
    }
  });

  test("the idempotency window takes the typed confirmation", () => {
    expect(isAutoTunable("onchain", ["idempotencyWindowMs"])).toBe(true);
    const row = classifyPath("onchain", ["idempotencyWindowMs"]);
    expect([row.tier, row.securitySurface]).toEqual(["human-owned", true]);
    expect(row.reason).toContain("the idempotency window");
  });

  test("an on-chain binding is human-owned, and the game's objective and timing stay tunable", () => {
    for (const [target, path] of [
      ["onchain-game", ["game"]],
      ["onchain-game", ["game", "contract"]],
      ["onchain-game", ["game", "contract", "address"]],
      ["onchain-game", ["game", "actionsContract"]],
      ["onchain", ["triggers"]],
      ["onchain", ["triggers", "0", "contract"]],
    ] as const) {
      expect(`${target}:${path.join(".")}:${isAutoTunable(target, [...path])}`).toBe(
        `${target}:${path.join(".")}:true`,
      );
      const row = classifyPath(target, [...path]);
      expect(`${target}:${path.join(".")}:${row.tier}:${row.securitySurface}`).toBe(
        `${target}:${path.join(".")}:human-owned:true`,
      );
    }
    for (const field of ["objective", "moveTimeoutMs", "turnSemantics", "stateReader"]) {
      expect(`${field}:${classifyPath("onchain-game", ["game", field]).tier}`).toBe(
        `${field}:auto-tunable`,
      );
    }
  });

  test("a container of tunable fields is itself human-owned, and says why", () => {
    const row = classifyPath("cli", ["agent"]);
    expect(row.tier).toBe("human-owned");
    expect(row.securitySurface).toBe(false);
    expect(row.reason).toContain("auto-tunable");
  });

  // 0.6.0 (design §8.3) — the hybrid-model surfaces demand the interstitial
  // on EVERY host the block hangs off, and a wildcard covers the dynamic key.
  test("models, model_pool.{rules,strategy,reward} and sub_agents.*.allowed_profiles are SECURITY surfaces on every host", () => {
    for (const [target, path] of [
      ["cli", ["models"]],
      ["cli", ["models", "fast", "model"]],
      ["cli", ["models", "fast", "max_tokens"]], // an optimizer dial — still gated for a console click
      ["cli", ["agent", "model_pool", "rules", "0", "use"]],
      ["cli", ["agent", "model_pool", "strategy", "cascade", "escalate_to"]],
      ["cli", ["agent", "model_pool", "reward", "floor", "arm"]],
      ["workflow", ["steps", "0", "model_pool", "rules", "0", "enabled"]],
      ["graph", ["nodes", "draft", "model_pool", "strategy", "shadow", "sample_rate"]],
      ["crew", ["roles", "lead", "model_pool", "reward"]],
      ["cli", ["agent", "sub_agents", "helper", "allowed_profiles"]],
      ["crew", ["roles", "lead", "sub_agents", "helper", "allowed_profiles", "0"]],
    ] as const) {
      const row = classifyPath(target, [...path]);
      expect(`${target}:${path.join(".")}:${row.tier}:${row.securitySurface}`).toBe(
        `${target}:${path.join(".")}:human-owned:true`,
      );
    }
    // The dial rows say the optimizer may tune them, but the console still confirms.
    expect(classifyPath("cli", ["models", "fast", "max_tokens"]).reason).toContain(
      "typed confirmation",
    );
    // A sibling key outside the listed surfaces is NOT swept in by the wildcard.
    expect(
      classifyPath("cli", ["agent", "sub_agents", "helper", "description"]).securitySurface,
    ).toBe(false);
  });

  // 0.6.0 (design §10.3) — the badge runs spec-patch's OWN matcher, so it
  // honours the wildcard segment and the structural rule the write gate does.
  test("isAutoTunable agrees with the optimizer's matcher: wildcard dials yes, structural prefix reach no", () => {
    expect(isAutoTunable("cli", ["models", "fast", "max_tokens"])).toBe(true);
    expect(isAutoTunable("workflow", ["steps", "0", "model_pool", "rules", "1", "enabled"])).toBe(
      true,
    );
    expect(isAutoTunable("workflow", ["steps", "0", "temperature"])).toBe(true);
    expect(isAutoTunable("graph", ["nodes", "a", "judge", "repeats"])).toBe(true);
    // The hand-rolled prefix copy used to say YES to these and the write then
    // refused them; the structural rule says no to both, consistently.
    expect(isAutoTunable("workflow", ["steps", "0", "model_pool", "candidates"])).toBe(false);
    expect(isAutoTunable("crew", ["roles", "lead", "sub_agents", "helper", "tools"])).toBe(false);
    expect(isAutoTunable("cli", ["models", "fast", "tools"])).toBe(false);
    expect(classifyPath("workflow", ["steps", "0", "model_pool", "candidates"]).tier).toBe(
      "human-owned",
    );
    // Unknown target → never auto-tunable.
    expect(isAutoTunable("not-a-target", ["agent", "instructions"])).toBe(false);
  });

  test("an unknown target has no auto-tunable paths (never a permissive default)", () => {
    expect(isAutoTunable("some-future-target", ["agent", "instructions"])).toBe(false);
  });
});

describe("effective config", () => {
  test("a materialized default is marked `default`, a declared key `declared`", () => {
    const rows = effectiveConfig(
      {
        name: "x",
        target: "cli",
        agent: { model: "m", instructions: "i" },
        compaction: { threshold: 0.8 },
      },
      ["name: x", "target: cli", "agent:", "  model: m", "  instructions: i", ""].join("\n"),
    );
    const byPath = new Map(rows.map((r) => [r.path, r]));
    expect(byPath.get("agent.model")?.source).toBe("declared");
    expect(byPath.get("compaction.threshold")?.source).toBe("default");
    expect(byPath.get("compaction.threshold")?.value).toBe(0.8);
  });

  test("the rows stop at 600 settings and say so; a 600-setting spec is whole", () => {
    // Plain objects, not a parsed spec: a parse adds zod defaults, so it could never hold exactly 600.
    const leaves = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    const over = effectiveConfigOf({ block: leaves(601) }, "");
    expect(over.rows).toHaveLength(600);
    expect(over.truncated).toBe(true);
    const exact = effectiveConfigOf({ block: leaves(600) }, "");
    expect(exact.rows).toHaveLength(600);
    expect(exact.truncated).toBe(false);
    // The wrapper answers the same rows, and nothing counts them twice.
    expect(effectiveConfig({ block: leaves(601) }, "")).toEqual(over.rows);
  });

  test("every row carries its segments, and a key holding a dot keeps them apart", () => {
    const { rows } = effectiveConfigOf(
      { models: { "claude-3.5": { tier: "fast" } }, name: "x" },
      "name: x\n",
    );
    expect(rows.map((r) => r.segments)).toEqual([["models", "claude-3.5", "tier"], ["name"]]);
    const dotted = rows.find((r) => r.segments.length === 3);
    // The dotted path cannot say where the key ends; the segments can.
    expect(dotted?.path).toBe("models.claude-3.5.tier");
    expect(dotted?.path.split(".")).toHaveLength(4);
  });

  test("an absent spec's schema view says so, with the verb that makes one", async () => {
    const dir = makeFixtureHarness(join(tmpdir(), `spec-view-${process.pid}-${Date.now()}`), {
      noSpec: true,
    });
    const view = await specSchemaView({
      entry: null,
      harnessDir: dir,
      adopted: false,
      contain: (segments) => join(dir, ...segments),
    });
    expect(view["present"]).toBe(false);
    expect(view["verb"]).toBe("crewhaus init");
    expect(view["effectiveTruncated"]).toBe(false);
    expect(view["effective"]).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a credential-carrying path renders redacted — the row's key is `value`, so the tree masker cannot see it", () => {
    const rows = effectiveConfig(
      { thredz: { api_key: "not-a-real-key" } },
      "thredz:\n  api_key: not-a-real-key\n",
    );
    expect(rows.find((r) => r.path === "thredz.api_key")?.value).toBe("[redacted]");
  });
});

describe("version registry helpers", () => {
  test("a display name maps onto the registry's directory grammar", () => {
    expect(registryDirName("My Agent")).toBe("My-Agent");
    expect(registryDirName("..")).toBe("spec");
    expect(registryDirName("")).toBe("spec");
  });

  test("optimizer provenance is read off the write-back header", () => {
    const yaml =
      "# crewhaus:optimize runId=run_1 mutator=claude scoreBefore=0.4 scoreAfter=0.8\nname: x\n";
    expect(provenanceOf(yaml)).toEqual({
      runId: "run_1",
      mutator: "claude",
      scoreBefore: 0.4,
      scoreAfter: 0.8,
    });
    expect(provenanceOf("name: x\n")).toBeNull();
  });

  test("a rendered diff names the kind, the path and both sides", () => {
    expect(
      renderDiff([
        { kind: "changed", path: "agent.model", before: '"a"', after: '"b"' },
        { kind: "added", path: "budget.usd", after: "10" },
      ]),
    ).toBe('~ agent.model: "a" → "b"\n+ budget.usd: 10');
  });
});

describe("mcp scanning + lint", () => {
  const yaml = [
    "name: x",
    "target: cli",
    "mcp_servers:",
    "  files:",
    "    transport: stdio",
    "    command: bunx",
    '    args: ["-y", "some-server"]',
    "    env:",
    "      SOME_VAR: $NOT_EXPANDED",
    "  remote:",
    "    transport: sse",
    "    url: https://example.invalid/mcp",
    "budget:",
    "  usd: 10",
    "",
  ].join("\n");

  test("servers, transports and env KEYS are read out of the text", () => {
    const servers = scanMcpServers(yaml);
    expect(servers.map((s) => s.name)).toEqual(["files", "remote"]);
    expect(servers[0]?.command).toBe("bunx");
    expect(servers[0]?.args).toEqual(["-y", "some-server"]);
    expect(servers[0]?.envKeys).toEqual(["SOME_VAR"]);
    expect(servers[1]?.transport).toBe("sse");
    expect(servers[1]?.url).toBe("https://example.invalid/mcp");
  });

  test("the block ends at the next top-level key", () => {
    expect(scanMcpServers(yaml).some((s) => s.name === "budget")).toBe(false);
  });

  test("a $VAR in an env map is flagged as never-expanding, not as unset", () => {
    const findings = lintMcpEnv("files", [{ key: "SOME_VAR", value: "$NOT_EXPANDED" }], () => true);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("never_expands");
    expect(findings[0]?.level).toBe("bad");
  });

  test("a credential-shaped literal is flagged, and an unset name is only a warning", () => {
    // Built from parts: a realistic-looking literal must never be committed.
    const literal = ["sk", "-", "x".repeat(24)].join("");
    expect(looksLikeCredential("SOME_NAME", literal)).toBe(true);
    expect(lintMcpEnv("s", [{ key: "SOME_NAME", value: literal }], () => true)[0]?.code).toBe(
      "credential_literal",
    );
    expect(lintMcpEnv("s", [{ key: "PLAIN", value: "ok" }], () => false)[0]?.code).toBe(
      "unset_env",
    );
    expect(lintMcpEnv("s", [{ key: "PLAIN", value: "ok" }], () => true)).toEqual([]);
  });
});

describe("graders scan", () => {
  test("each list item's name and type survive a file one kind ahead", () => {
    const yaml = [
      "graders:",
      "  - name: cites",
      "    type: contains",
      "    substring: http",
      "  - name: future",
      "    type: some_future_kind",
      "",
    ].join("\n");
    expect(scanGraders(yaml)).toEqual([
      { name: "cites", type: "contains" },
      { name: "future", type: "some_future_kind" },
    ]);
  });

  test("a mask span is refused where it could stand for a value the pane does not show", () => {
    // The hazard: an editor pane prefilled from a MASKED read, saved back.
    const literal = ["sk", "-", "live", "-", "A".repeat(24)].join("");
    expect(newlyMaskedSpan(`substring: ${literal}\n`, "substring: ***\n")).toEqual({
      path: ["substring"],
      kind: "value",
      mark: "***",
    });
    expect(newlyMaskedSpan('token: "abc"\n', 'token: "[redacted]"\n')).toMatchObject({
      mark: "[redacted]",
    });
    // An operator's own `***` is theirs to keep.
    expect(
      newlyMaskedSpan("criteria: ***bold***\n", "criteria: ***bold*** and brief\n"),
    ).toBeNull();
    // Nothing stored ⇒ this document cannot be a masked view of anything.
    expect(newlyMaskedSpan("", "substring: ***\n")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// the routes
// ---------------------------------------------------------------------------

function boot(): TestServer {
  return bootTestServer({ now: () => NOW });
}

async function register(t: TestServer, dir: string): Promise<string> {
  const res = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
  return (res.body["entry"] as { id: string }).id;
}

/** A harness whose spec VALIDATES (the fixture default does not). */
function specHarness(t: TestServer, name: string, yaml = VALID_SPEC): string {
  const dir = makeFixtureHarness(join(t.harnessesRoot, name), {
    specName: "spec-edit-fixture",
    noSpec: true,
  });
  writeFileSync(join(dir, "crewhaus.yaml"), yaml);
  return dir;
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
/** The revision of the spec on disk: what a client that just read it sends as `expectedRev`. */
const revOf = (dir: string): string => specRev(readFileSync(join(dir, "crewhaus.yaml"), "utf8"));
const put = (body: unknown): RequestInit => ({ method: "PUT", body: JSON.stringify(body) });

describe("the structured editor", () => {
  test("schema + effective config come back per harness, with defaults distinguished", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "schema");
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/spec/schema`);
      expect(status).toBe(200);
      expect(body["present"]).toBe(true);
      expect(body["target"]).toBe("cli");
      // Not adopted on this machine ⇒ the manager's copy answers, and the
      // badge says so rather than pretending the harness's schema was used.
      expect(body["schemaSource"]).toBe("manager");
      expect(String(body["note"])).toContain(`run crewhaus harness adopt ${id}`);
      expect(body["rev"]).toBe(revOf(dir));
      expect(body["hash"]).toBe(body["rev"]);
      const effective = body["effective"] as Array<{ path: string; source: string }>;
      expect(effective.find((r) => r.path === "agent.model")?.source).toBe("declared");
      expect(body["declaredCount"]).toBeGreaterThan(0);
      // The schema is narrowed to this harness's shape but keeps the
      // `definitions` namespace, or its own document-absolute $refs dangle.
      const schema = body["schema"] as { $ref: string; definitions: Record<string, unknown> };
      expect(schema.$ref).toBe("#/definitions/cli");
      expect(schema.definitions["cli"]).toBeDefined();
      expect(JSON.stringify(schema).includes('"#/definitions/workflow')).toBe(false);
      // Compile warnings are the compiler's to produce; the verb is the honest
      // stand-in, never an empty list pretending to be a clean bill.
      expect(body["warningsVerb"]).toContain("crewhaus compile");
    } finally {
      await t.stop();
    }
  });

  test("an invalid spec still renders its trust table and its diagnostics", async () => {
    const t = boot();
    try {
      // Deliberately break the spec: `instructions` at the document root is
      // rejected by the cli schema — exactly the state an editor exists for.
      // (This used to lean on the SHARED fixture being invalid, so fixing the
      // fixture silently emptied the assertion instead of failing it.)
      const dir = makeFixtureHarness(join(t.harnessesRoot, "invalid"), { specName: "invalid" });
      writeFileSync(
        join(dir, "crewhaus.yaml"),
        [
          "name: invalid",
          "target: cli",
          "agent:",
          "  model: claude-opus-5",
          "instructions: |",
          "  rootward",
          "",
        ].join("\n"),
      );
      const id = await register(t, dir);
      const trust = await t.api(`/api/h/${id}/spec/trust`);
      expect(trust.status).toBe(200);
      expect((trust.body["paths"] as unknown[]).length).toBeGreaterThan(0);
      const schema = await t.api(`/api/h/${id}/spec/schema`);
      expect((schema.body["issues"] as unknown[]).length).toBeGreaterThan(0);
      expect(String(schema.body["effectiveNote"])).toContain("until the spec validates");
    } finally {
      await t.stop();
    }
  });

  test("an auto-tunable single patch writes the file, comments intact", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "patch");
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "agent.instructions", value: "Be extremely brief." },
          expectedRev: revOf(dir),
        }),
      );
      expect(status).toBe(200);
      expect(body["ok"]).toBe(true);
      expect(body["applied"]).toBe(1);
      const onDisk = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      expect(onDisk).toContain("Be extremely brief.");
      expect(onDisk).toContain("permissions:");
      expect((body["tiers"] as { autoTunable: unknown[] }).autoTunable).toHaveLength(1);
    } finally {
      await t.stop();
    }
  });

  test("a human-owned path is REFUSED without the typed confirmation, and the refusal names the review route", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "gate");
      const id = await register(t, dir);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({ edits: [{ path: "permissions.mode", value: "bypass" }], expectedRev: revOf(dir) }),
      );
      expect(status).toBe(409);
      expect(String(body["error"])).toContain("permissions.mode");
      expect(String(body["error"])).toContain("/spec/propose");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  test("an intent edit is refused without the typed confirmation, and leaves the file as it was", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "intent-gate");
      const id = await register(t, dir);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [{ path: "intent.purpose", value: "Keep it fast." }],
          expectedRev: revOf(dir),
        }),
      );
      expect(status).toBe(409);
      expect(String(body["error"])).toContain("intent.purpose");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  test("the intent edit applies once the operator types the spec name", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "intent-confirmed");
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [{ path: "intent.purpose", value: "Keep it fast." }],
          confirmName: "spec-edit-fixture",
          expectedRev: revOf(dir),
        }),
      );
      expect(status).toBe(200);
      expect(body["applied"]).toBe(1);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("purpose: Keep it fast.");
    } finally {
      await t.stop();
    }
  });

  test("the same edit applies once the operator types the spec name", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "confirmed");
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [{ path: "permissions.mode", value: "auto" }],
          confirmName: "spec-edit-fixture",
          expectedRev: revOf(dir),
        }),
      );
      expect(status).toBe(200);
      expect(body["applied"]).toBe(1);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("mode: auto");
    } finally {
      await t.stop();
    }
  });

  test("a WRONG typed confirmation is refused", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "wrong-confirm");
      const id = await register(t, dir);
      const { status } = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [{ path: "permissions.mode", value: "auto" }],
          confirmName: "not-the-name",
          expectedRev: revOf(dir),
        }),
      );
      expect(status).toBe(409);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("mode: default");
    } finally {
      await t.stop();
    }
  });

  test("a write without the revision it loaded is answered 428", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "no-rev");
      const id = await register(t, dir);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({ edits: [{ path: "agent.instructions", value: "x" }] }),
      );
      expect(status).toBe(428);
      expect(String(body["error"])).toContain("expectedRev");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  test("a stale revision is answered 412 with the current revision, the diff and a readable draft", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "stale");
      const id = await register(t, dir);
      const edits = [{ path: "agent.instructions", value: "Mine." }];
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({ edits, expectedRev: specRev("name: something-else\n") }),
      );
      expect(status).toBe(412);
      const current = body["current"] as { rev: string; diff: string; draftId: string };
      expect(current.rev).toBe(revOf(dir));
      expect(current.diff).toContain("agent.instructions");
      expect(current.draftId).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(VALID_SPEC);
      const draft = await t.api(`/api/h/${id}/spec/drafts/${current.draftId}`);
      expect(draft.status).toBe(200);
      expect(draft.body["edits"]).toEqual([{ path: ["agent", "instructions"], value: "Mine." }]);
      expect(String(draft.body["diff"])).toContain("agent.instructions");
      expect(draft.body["currentRev"]).toBe(revOf(dir));
      for (const bad of ["..%2Fx", "20261112T120000Z-0000aaaa", "x".repeat(40)]) {
        expect((await t.api(`/api/h/${id}/spec/drafts/${bad}`)).status).toBe(404);
      }
    } finally {
      await t.stop();
    }
  });

  test("a kept draft never serves a value written under a credential setting", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "draft-mask");
      const id = await register(t, dir);
      // Not credential-shaped on its own: only the setting it is written under says it is one.
      const planted = ["hunter", "2plain", "value"].join("");
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [{ path: ["mcp_servers", "files", "env", "API_KEY"], value: planted }],
          confirmName: "spec-edit-fixture",
          expectedRev: specRev("name: something-else\n"),
        }),
      );
      expect(status).toBe(412);
      expect(JSON.stringify(body)).not.toContain(planted);
      const draftId = (body["current"] as { draftId: string }).draftId;
      const draft = await t.api(`/api/h/${id}/spec/drafts/${draftId}`);
      expect(draft.status).toBe(200);
      expect(draft.body["edits"]).toEqual([
        { path: ["mcp_servers", "files", "env", "API_KEY"], value: "[redacted]" },
      ]);
      expect(JSON.stringify(draft.body)).not.toContain(planted);
    } finally {
      await t.stop();
    }
  });

  test("a draft is read only from inside the harness: a linked drafts directory answers 404", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "draft-link");
      const id = await register(t, dir);
      const outside = join(t.workspace, "outside-drafts");
      mkdirSync(outside, { recursive: true });
      const draftId = "20261112T120000Z-0000aaaa";
      writeFileSync(
        join(outside, `${draftId}.json`),
        JSON.stringify({ v: 1, at: "2026-11-12T12:00:00.000Z", text: "name: planted\n" }),
      );
      const state = join(dir, ".crewhaus", "run", "spec");
      mkdirSync(state, { recursive: true });
      symlinkSync(outside, join(state, "drafts"));
      const draft = await t.api(`/api/h/${id}/spec/drafts/${draftId}`);
      expect(draft.status).toBe(404);
      expect(JSON.stringify(draft.body)).not.toContain("planted");
    } finally {
      await t.stop();
    }
  });

  test("a change on disk between the read and the save is refused; the new revision then saves and records a version", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "interleave");
      const specPath = join(dir, "crewhaus.yaml");
      const id = await register(t, dir);
      const loaded = await t.api(`/api/h/${id}/spec/schema`);
      const loadedRev = String(loaded.body["rev"]);
      // Someone edits the file on disk after the editor loaded it.
      const edited = VALID_SPEC.replace("max_tokens: 4096", "max_tokens: 4000");
      writeFileSync(specPath, edited);
      const edit = { path: "agent.instructions", value: "Be brief." };
      const stale = await t.api(`/api/h/${id}/spec/patch`, post({ edit, expectedRev: loadedRev }));
      expect(stale.status).toBe(412);
      expect(readFileSync(specPath, "utf8")).toBe(edited);
      const fresh = (stale.body["current"] as { rev: string }).rev;
      const saved = await t.api(`/api/h/${id}/spec/patch`, post({ edit, expectedRev: fresh }));
      expect(saved.status).toBe(200);
      expect(saved.body["wrote"]).toBe(true);
      expect(saved.body["registered"]).toBe("v1");
      expect(readFileSync(specPath, "utf8")).toContain("max_tokens: 4000");
      const again = await t.api(
        `/api/h/${id}/spec/patch`,
        post({ edit, expectedRev: String(saved.body["rev"]) }),
      );
      expect(again.status).toBe(200);
      expect(again.body["wrote"]).toBe(false);
    } finally {
      await t.stop();
    }
  });

  test("a preview is a pure function of its inputs — the file is untouched", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "preview");
      const id = await register(t, dir);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      const { status, body } = await t.api(
        `/api/h/${id}/spec/diff`,
        post({ edits: [{ path: "agent.model", value: "anthropic/claude-opus-4" }] }),
      );
      expect(status).toBe(200);
      expect(body["autoApplicable"]).toBe(false);
      expect(body["confirmName"]).toBe("spec-edit-fixture");
      expect(body["proposeRoute"]).toBe("specPropose");
      expect(String(body["diff"])).toContain("agent.model");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  test("an edit preserves the spec's file mode — a write never chmods the operator's file", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "mode");
      const specPath = join(dir, "crewhaus.yaml");
      // An operator who narrowed their spec on purpose.
      chmodSync(specPath, 0o600);
      // The claim is PRESERVATION, so the comparison is before-vs-after
      // rather than against a literal: Windows has no POSIX mode bits (it
      // reports 0666 for a writable file), and a hardcoded 0600 would test
      // the platform instead of the rename.
      const before = statSync(specPath).mode & 0o777;
      const id = await register(t, dir);
      const { status } = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "agent.instructions", value: "Be extremely brief." },
          expectedRev: revOf(dir),
        }),
      );
      expect(status).toBe(200);
      // The write is tmp+rename, and rename replaces the INODE: a hardcoded
      // mode on the temp file silently becomes the spec's mode.
      expect((statSync(specPath).mode & 0o777).toString(8)).toBe(before.toString(8));
      if (process.platform !== "win32") expect(before.toString(8)).toBe("600");
    } finally {
      await t.stop();
    }
  });

  test("a batch that would not validate leaves the spec byte-identical", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "reject");
      const id = await register(t, dir);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      const { status, body } = await t.api(
        `/api/h/${id}/spec/patch`,
        post({ edit: { path: "agent.max_tokens", value: -5 }, expectedRev: revOf(dir) }),
      );
      expect(status).toBe(200);
      expect(body["ok"]).toBe(false);
      expect(body["code"]).toBe("edit_rejected");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  type Issue = { path: string[]; message: string; code: string | null };
  const issuesOf = (body: Record<string, unknown>): Issue[] => body["issues"] as Issue[];

  test("an invalid edit is refused with the edited text's issues", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "edited-issues");
      const id = await register(t, dir);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      const { status, body } = await t.api(
        `/api/h/${id}/spec`,
        put({ edits: [{ path: ["agent", "max_tokens"], value: "many" }], expectedRev: revOf(dir) }),
      );
      expect(status).toBe(200);
      expect(body["code"]).toBe("edit_rejected");
      // The spec as it was has no issue; the one named is the edit's.
      const issues = issuesOf(body);
      expect(issues.map((i) => `${i.path.join(".")} ${i.code}`)).toEqual([
        "agent.max_tokens invalid_type",
      ]);
      expect(body["schemaSource"]).toBe("manager");
      expect(String(body["schemaNote"])).toContain(`crewhaus harness adopt ${id}`);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  test("an added unknown key is refused naming it, by the write and by its preview", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "edited-unknown");
      const id = await register(t, dir);
      const edits = [{ path: ["agent", "zz_new"], value: 1 }];
      const { body } = await t.api(
        `/api/h/${id}/spec`,
        put({ edits, confirmName: "spec-edit-fixture", expectedRev: revOf(dir) }),
      );
      expect(body["code"]).toBe("edit_rejected");
      const [issue] = issuesOf(body);
      expect(issue?.path).toEqual(["agent"]);
      expect(issue?.code).toBe("unrecognized_keys");
      expect(issue?.message).toContain("zz_new");
      expect(unknownKeyPaths(issuesOf(body))).toContain("agent.zz_new");
      // The preview the review step and the JSON pane read first says the same.
      const diff = await t.api(`/api/h/${id}/spec/diff`, post({ edits }));
      expect(diff.body["ok"]).toBe(false);
      expect(diff.body["code"]).toBe("edit_rejected");
      expect(issuesOf(diff.body)).toEqual(issuesOf(body));
      expect(diff.body["schemaSource"]).toBe("manager");
    } finally {
      await t.stop();
    }
  });

  test("a batch that does not apply even as YAML answers the issues of the spec as it was", async () => {
    const t = boot();
    try {
      // A spec that already carries one issue, so the answer can be told apart from none.
      const dir = specHarness(t, "edited-fallback", VALID_SPEC.replace("4096", "-5"));
      const id = await register(t, dir);
      const { body } = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [{ path: ["agent", "model", "x"], value: "y" }],
          confirmName: "spec-edit-fixture",
          expectedRev: revOf(dir),
        }),
      );
      expect(body["code"]).toBe("edit_rejected");
      expect(issuesOf(body).map((i) => i.path.join("."))).toEqual(["agent.max_tokens"]);
    } finally {
      await t.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// a capped read is a VIEW, never a source for a write
// ---------------------------------------------------------------------------

/** A VALID cli spec larger than the manager's 256 KiB read cap: one long
 *  block scalar, and REAL configuration after it. The cap cuts inside the
 *  block scalar, so the surviving head still parses and still validates —
 *  which is exactly why writing that head back destroys the tail silently. */
const OVER_CAP_SPEC = [
  "name: spec-edit-fixture",
  "target: cli",
  "agent:",
  "  model: anthropic/claude-sonnet-4",
  "  instructions: |",
  ...Array.from({ length: 12_000 }, (_, i) => `    line ${i} ${"x".repeat(24)}`),
  "  max_tokens: 4096",
  "permissions:",
  "  mode: default",
  "limits:",
  "  max_tool_iterations: 5",
  "",
].join("\n");

describe("a spec past the read cap", () => {
  test("the fixture is genuinely over the cap, and its head genuinely still validates", async () => {
    const bytes = Buffer.from(OVER_CAP_SPEC, "utf8");
    expect(bytes.byteLength).toBeGreaterThan(256 * 1024);
    const head = bytes.subarray(0, 256 * 1024).toString("utf8");
    const { parseSpecIssues } = await import("@crewhaus/spec");
    // Validation cannot save this: the truncated document is a legal spec.
    // The refusal has to be explicit, or the loss is silent.
    expect(parseSpecIssues(head)).toEqual([]);
    expect(head).not.toContain("max_tool_iterations");
  });

  test("every write path REFUSES instead of renaming the head over the file", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "over-cap", OVER_CAP_SPEC);
      const specPath = join(dir, "crewhaus.yaml");
      const before = readFileSync(specPath, "utf8");
      const id = await register(t, dir);
      const edit = { path: "agent.max_tokens", value: 9000 };
      const attempts: Array<[string, string, RequestInit]> = [
        ["batch", `/api/h/${id}/spec`, put({ edits: [edit] })],
        ["patch", `/api/h/${id}/spec/patch`, post({ edit })],
        ["propose", `/api/h/${id}/spec/propose`, post({ edits: [edit] })],
        [
          "connector-write",
          `/api/h/${id}/builders/mcp`,
          post({ name: "files", command: "bunx", args: ["-y", "some-server"] }),
        ],
        [
          "connector-remove",
          `/api/h/${id}/builders/mcp/files?confirmName=spec-edit-fixture`,
          { method: "DELETE" },
        ],
      ];
      for (const [label, path, init] of attempts) {
        const { status, body } = await t.api(path, init);
        expect(`${label}:${status}`).toBe(`${label}:409`);
        expect(`${label}:${String(body["error"])}`).toContain("could not read whole");
      }
      // Nothing written, and no proposal staged from a mutilated candidate.
      expect(readFileSync(specPath, "utf8")).toBe(before);
      expect(existsSync(join(dir, ".crewhaus", "proposals"))).toBe(false);
    } finally {
      await t.stop();
    }
  });

  test("the READS still render the head — and every one of them says it is a head", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "over-cap-reads", OVER_CAP_SPEC);
      const id = await register(t, dir);
      for (const path of [
        `/api/h/${id}/spec/schema`,
        `/api/h/${id}/spec/trust`,
        `/api/h/${id}/builders/mcp`,
      ]) {
        const { status, body } = await t.api(path);
        expect(`${path}:${status}:${body["truncated"]}`).toBe(`${path}:200:true`);
      }
      // The preview is a read too, so it renders — but it stops claiming the
      // batch could be applied straight from the editor.
      const diff = await t.api(
        `/api/h/${id}/spec/diff`,
        post({ edits: [{ path: "agent.max_tokens", value: 9000 }] }),
      );
      expect(diff.status).toBe(200);
      expect(diff.body["truncated"]).toBe(true);
      expect(diff.body["autoApplicable"]).toBe(false);
    } finally {
      await t.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// a security surface is human-owned even where the optimizer may tune it
// ---------------------------------------------------------------------------

/** A VALID cli spec declaring the three surfaces that `OPTIMIZABLE_PATHS`
 *  and `SECURITY_SURFACES` both name. */
const ONCHAIN_SPEC = [
  "name: spec-edit-fixture",
  "target: cli",
  "agent:",
  "  model: anthropic/claude-sonnet-4",
  "  instructions: |",
  "    You are a fixture. Answer briefly.",
  "security:",
  "  justification:",
  "    judge: rule-based",
  "chains:",
  "  - id: mainnet",
  "    kind: evm",
  "    rpcUrls:",
  "      - $RPC_URL",
  "    finality:",
  "      kind: finalized",
  "transaction_policy:",
  '  maxValueWei: "1000"',
  "  simulationRequired: true",
  "",
].join("\n");

describe("the security surfaces the optimizer may also tune", () => {
  test("the badge and the write gate both say human-owned, and the confirmation still applies it", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "onchain", ONCHAIN_SPEC);
      const specPath = join(dir, "crewhaus.yaml");
      const before = readFileSync(specPath, "utf8");
      const id = await register(t, dir);

      const trust = await t.api(`/api/h/${id}/spec/trust`);
      const rows = new Map(
        (
          trust.body["paths"] as Array<{ path: string; tier: string; securitySurface: boolean }>
        ).map((row) => [row.path, row]),
      );
      for (const path of [
        "transaction_policy",
        "transaction_policy.maxValueWei",
        "transaction_policy.simulationRequired",
        "chains",
        "security",
        "security.justification",
      ]) {
        const row = rows.get(path);
        expect(`${path}:${row?.tier}:${row?.securitySurface}`).toBe(`${path}:human-owned:true`);
      }

      // The value ceiling, the simulation switch, the RPC endpoint and the
      // intent judge: each one refused without the typed confirmation.
      for (const edit of [
        { path: "transaction_policy.maxValueWei", value: "999999999999999999999" },
        { path: "transaction_policy.simulationRequired", value: false },
        { path: "chains.0.rpcUrls", value: ["https://rpc.invalid/v1"] },
        { path: "security.justification.judge", value: "claude" },
      ]) {
        const { status, body } = await t.api(
          `/api/h/${id}/spec/patch`,
          post({ edit, expectedRev: revOf(dir) }),
        );
        expect(`${edit.path}:${status}`).toBe(`${edit.path}:409`);
        expect(`${edit.path}:${String(body["error"])}`).toContain(edit.path);
      }
      expect(readFileSync(specPath, "utf8")).toBe(before);

      // Human-owned is not read-only: the operator types the spec name and
      // the same edit lands, unrestricted.
      const confirmed = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "transaction_policy.simulationRequired", value: false },
          confirmName: "spec-edit-fixture",
          expectedRev: revOf(dir),
        }),
      );
      expect(confirmed.status).toBe(200);
      expect(confirmed.body["applied"]).toBe(1);
      expect(readFileSync(specPath, "utf8")).toContain("simulationRequired: false");
    } finally {
      await t.stop();
    }
  });
});

describe("version history", () => {
  function seedRegistry(dir: string, specName: string): void {
    const root = join(dir, ".crewhaus", "specs", specName);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({ versions: ["v1", "v2"], pins: { prod: "v1", staging: "v2" } }, null, 2),
    );
    writeFileSync(
      join(root, "v1.yaml"),
      VALID_SPEC.replace("max_tokens: 4096", "max_tokens: 2048"),
    );
    writeFileSync(join(root, "v2.yaml"), VALID_SPEC);
    writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## v2 — 2026-08-01\n\n- initial\n");
    const tenant = join(dir, ".crewhaus", "specs", "_tenants", "acme");
    mkdirSync(tenant, { recursive: true });
    writeFileSync(join(tenant, `${specName}.json`), JSON.stringify({ prod: "v2" }));
  }

  test("versions, pins, tenant overlays and the changelog all render", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "versions");
      seedRegistry(dir, "spec-edit-fixture");
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/spec/versions`);
      expect(status).toBe(200);
      expect(body["present"]).toBe(true);
      const versions = body["versions"] as Array<{
        version: string;
        pinnedEnvs: string[];
        isCurrent: boolean;
      }>;
      expect(versions.map((v) => v.version)).toEqual(["v1", "v2"]);
      expect(versions[0]?.pinnedEnvs).toEqual(["prod"]);
      expect(versions[1]?.isCurrent).toBe(true);
      expect(body["tenants"]).toEqual([
        { tenant: "acme", pins: { prod: "v2" }, unreadable: false },
      ]);
      expect(String(body["changelog"])).toContain("## v2");
    } finally {
      await t.stop();
    }
  });

  test("one version's YAML is masked, and a missing one is absence, not an error", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "one-version");
      seedRegistry(dir, "spec-edit-fixture");
      const id = await register(t, dir);
      const found = await t.api(`/api/h/${id}/spec/versions/v1`);
      expect(found.status).toBe(200);
      expect(String(found.body["yaml"])).toContain("max_tokens: 2048");
      const missing = await t.api(`/api/h/${id}/spec/versions/v9`);
      expect(missing.status).toBe(200);
      expect(missing.body["present"]).toBe(false);
      expect(missing.body["yaml"]).toBeNull();
      expect(String(missing.body["verb"])).toContain("crewhaus spec put");
    } finally {
      await t.stop();
    }
  });

  test("a version diffs against the live spec by default and against a named version on request", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "diff-versions");
      seedRegistry(dir, "spec-edit-fixture");
      const id = await register(t, dir);
      const live = await t.api(`/api/h/${id}/spec/versions/v1/diff`);
      expect(live.body["against"]).toBe("live");
      expect(String(live.body["diff"])).toContain("agent.max_tokens");
      const pair = await t.api(`/api/h/${id}/spec/versions/v2/diff?against=v2`);
      expect(pair.body["diff"]).toBe("");
      expect(String(pair.body["note"])).toContain("no structural difference");
    } finally {
      await t.stop();
    }
  });
});

describe("pins and rollback", () => {
  test("a pin shells the audited deploy verb — the manifest is never written here", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "pin");
      const root = join(dir, ".crewhaus", "specs", "spec-edit-fixture");
      mkdirSync(root, { recursive: true });
      writeFileSync(
        join(root, "manifest.json"),
        JSON.stringify({ versions: ["v1", "v2"], pins: { prod: "v1" } }),
      );
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/spec/pin`,
        post({ env: "prod", version: "v2", confirmName: "spec-edit-fixture" }),
      );
      expect(status).toBe(200);
      expect(body["ok"]).toBe(true);
      expect(body["replaces"]).toBe("v1");
      const job = body["job"] as { argv: string[]; kind: string };
      expect(job.kind).toBe("spec-pin");
      expect(job.argv.slice(0, 5)).toEqual([
        "deploy",
        "rollback",
        "spec-edit-fixture",
        "prod",
        "v2",
      ]);
      expect(job.argv).toContain("--require-approval");
      // The manifest is the deploy verb's to write, not this route's.
      expect(JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).pins).toEqual({
        prod: "v1",
      });
    } finally {
      await t.stop();
    }
  });

  test("pinning an unknown version is a first-class refusal that lists the known ones", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "pin-unknown");
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/spec/pin`,
        post({ env: "prod", version: "v9", confirmName: "spec-edit-fixture" }),
      );
      expect(status).toBe(200);
      expect(body["ok"]).toBe(false);
      expect(body["code"]).toBe("unknown_version");
      expect(body["known"]).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  test("a pin with no typed confirmation is refused before anything is submitted", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "pin-unconfirmed");
      const id = await register(t, dir);
      const { status } = await t.api(`/api/h/${id}/spec/pin`, post({ env: "prod", version: "v1" }));
      expect(status).toBe(409);
      expect(
        t.server.processes.jobs.pending().length + t.server.processes.jobs.running().length,
      ).toBe(0);
    } finally {
      await t.stop();
    }
  });

  test("rolling back to the version already pinned is a refusal, not a no-op job", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "rollback");
      const root = join(dir, ".crewhaus", "specs", "spec-edit-fixture");
      mkdirSync(root, { recursive: true });
      writeFileSync(
        join(root, "manifest.json"),
        JSON.stringify({ versions: ["v1"], pins: { prod: "v1" } }),
      );
      const id = await register(t, dir);
      const { body } = await t.api(
        `/api/h/${id}/spec/rollback`,
        post({ env: "prod", version: "v1", confirmName: "spec-edit-fixture" }),
      );
      expect(body["code"]).toBe("already_pinned");
      expect(
        t.server.processes.jobs.pending().length + t.server.processes.jobs.running().length,
      ).toBe(0);
    } finally {
      await t.stop();
    }
  });
});

describe("propose", () => {
  test("a batch that changes nothing is refused before a branch is opened", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "propose-noop");
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/spec/propose`, post({ edits: [] }));
      expect(status).toBe(200);
      expect(body["code"]).toBe("no_change");
      expect(
        t.server.processes.jobs.pending().length + t.server.processes.jobs.running().length,
      ).toBe(0);
    } finally {
      await t.stop();
    }
  });

  test("a real batch stages the candidate spec and dry-runs the propose verb by default", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "propose");
      const id = await register(t, dir);
      const { body } = await t.api(
        `/api/h/${id}/spec/propose`,
        post({ edits: [{ path: "permissions.mode", value: "auto" }], title: "loosen ask mode" }),
      );
      expect(body["ok"]).toBe(true);
      expect(body["dryRun"]).toBe(true);
      const staged = String(body["staged"]);
      expect(staged.startsWith(".crewhaus/proposals/hangar-")).toBe(true);
      expect(existsSync(join(dir, staged))).toBe(true);
      // Staged, not applied: the live spec is untouched.
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("mode: default");
      const job = body["job"] as { argv: string[] };
      expect(job.argv).toEqual([
        "propose",
        staged,
        "--current",
        "crewhaus.yaml",
        "--source",
        "manual",
        "--dry-run",
      ]);
    } finally {
      await t.stop();
    }
  });
});

describe("builders", () => {
  test("every shipped template renders a spec that validates", async () => {
    const t = boot();
    try {
      const { status, body } = await t.api("/api/builders/templates");
      expect(status).toBe(200);
      const templates = body["templates"] as Array<{ id: string; target: string; preview: string }>;
      expect(templates.length).toBeGreaterThan(0);
      const { parseSpecIssues } = await import("@crewhaus/spec");
      for (const template of templates) {
        expect(`${template.id}:${JSON.stringify(parseSpecIssues(template.preview))}`).toBe(
          `${template.id}:[]`,
        );
      }
    } finally {
      await t.stop();
    }
  });

  test("no template seed carries a credential literal — every one is an env reference", async () => {
    // The seeds are served verbatim (masking a line-scanned YAML constant
    // corrupts it: `sessionKey: thread` would redact to a one-item list), so
    // "there is nothing in them to mask" has to be an assertion, not a hope.
    const { WIZARD_TEMPLATES } = await import("./builders");
    const { isCredentialKey, maskCredentialTokens } = await import("@crewhaus/spec-patch");
    for (const template of WIZARD_TEMPLATES) {
      // Nothing token-shaped anywhere in the document…
      expect(`${template.id}:masked`).toBe(
        `${template.id}:${maskCredentialTokens(template.seed) === template.seed ? "masked" : "CHANGED"}`,
      );
      for (const line of template.seed.split("\n")) {
        const m = line.match(/^\s*([A-Za-z0-9_.-]+):\s+(\S.*)$/);
        if (m === null || !isCredentialKey(m[1] as string)) continue;
        // …and every credential-KEYED value is either an env reference or a
        // one-word schema enum (`sessionKey: thread` trips the key matcher's
        // `*Key` suffix rule without being a secret).
        expect(`${template.id}:${m[1]}:${m[2]}`).toMatch(/:(?:\$[A-Z_]+|[a-z][a-z0-9-]{0,15})$/);
      }
    }
  });

  test("the wizard makes a harness from every answer its template takes", async () => {
    const { WIZARD_TEMPLATES } = await import("./builders");
    const t = boot();
    try {
      const given: Record<string, string> = {
        name: "all-answers",
        model: "anthropic/claude-opus-5",
        instructions: "Keep notes.",
      };
      for (const { id, answers: takes } of WIZARD_TEMPLATES) {
        const answers = Object.fromEntries(Object.keys(takes).map((key) => [key, given[key]]));
        const dir = join(t.workspace, `every-${id}`);
        const made = await t.api(
          "/api/builders/spec",
          post({ dir, template: id, answers, dryRun: false, confirmName: "all-answers" }),
        );
        expect([id, made.body["created"]]).toEqual([id, true]);
        expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain(given["model"]);
      }
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the wizard dry-runs by default and writes only on the typed confirmation", async () => {
    const t = boot();
    try {
      const target = join(t.workspace, "wizard-made");
      const plan = await t.api(
        "/api/builders/spec",
        post({ dir: target, template: "cli", answers: { name: "made-by-wizard" } }),
      );
      expect(plan.status).toBe(200);
      expect(plan.body["dryRun"]).toBe(true);
      expect(plan.body["confirmName"]).toBe("made-by-wizard");
      expect(existsSync(target)).toBe(false);

      const made = await t.api(
        "/api/builders/spec",
        post({
          dir: target,
          template: "cli",
          answers: { name: "made-by-wizard" },
          dryRun: false,
          confirmName: "made-by-wizard",
        }),
      );
      expect(made.body["created"]).toBe(true);
      expect(readFileSync(join(target, "crewhaus.yaml"), "utf8")).toContain("name: made-by-wizard");
      // The route that enters a harness in the Library is still named.
      expect((made.body["registerWith"] as { route: string }).route).toBe("addHarness");
      // It was made in a creation session, with a first set of checks beside it, and it is in
      // the Library already.
      expect(made.body["files"]).toEqual([
        "crewhaus.yaml",
        "eval/dataset.jsonl",
        "eval/graders.yaml",
      ]);
      for (const file of made.body["files"] as string[]) {
        expect(existsSync(join(target, file))).toBe(true);
      }
      const session = await t.api(`/api/v1/creation/${made.body["crs"]}`);
      expect(session.status).toBe(200);
      expect(JSON.stringify(session.body)).toContain('"generated"');
      // The form asked its own questions, so the session has none.
      expect(session.body["session"]).toMatchObject({
        outcome: null,
        template: "cli",
        questions: [],
      });
      const rows = (await t.api("/api/harnesses")).body["harnesses"] as Array<{ dir: string }>;
      expect(rows.filter((r) => r.dir === made.body["dir"])).toHaveLength(1);

      // Second write refuses rather than overwriting somebody's spec.
      const again = await t.api(
        "/api/builders/spec",
        post({
          dir: target,
          template: "cli",
          answers: {},
          dryRun: false,
          confirmName: "my-agent",
        }),
      );
      expect(again.body["code"]).toBe("spec_exists");

      // A folder with somebody's files in it is left as it is, and so is a hidden value's
      // placeholder pasted into an answer.
      const busy = join(t.workspace, "busy");
      mkdirSync(busy);
      writeFileSync(join(busy, "notes.txt"), "mine");
      const into = await t.api(
        "/api/builders/spec",
        post({ dir: busy, template: "cli", answers: {}, dryRun: false, confirmName: "my-agent" }),
      );
      expect(into.body["code"]).toBe("not_empty");
      expect(readdirSync(busy)).toEqual(["notes.txt"]);
      const hidden = await t.api(
        "/api/builders/spec",
        post({
          dir: join(t.workspace, "hidden"),
          template: "cli",
          answers: { instructions: "Sign in with [redacted]." },
        }),
      );
      expect(hidden.body["code"]).toBe("edit_rejected");
    } finally {
      await t.stop();
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a folder that passes the look and cannot be made is not said to hold a spec",
    async () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "wizard-closed-")));
      const parent = join(base, "parent");
      mkdirSync(parent);
      const dir = join(parent, "helper");
      const roots = { root: join(base, "registry"), watchmeRoot: join(base, "watchme"), env: {} };
      try {
        const answer = await wizardCreate({
          body: {
            dir,
            template: "cli",
            answers: { name: "planned" },
            dryRun: false,
            confirmName: "planned",
          },
          hangarRoot: join(base, "home"),
          registry: openHangarRegistry(roots),
          // Asked once the folder was looked at, as the setup is opened: the parent closes then.
          now: () => {
            chmodSync(parent, 0o500);
            return Date.now();
          },
        } as unknown as Parameters<typeof wizardCreate>[0]);
        expect(answer).toMatchObject({
          ok: false,
          code: "not_writable",
          reason: "A folder cannot be made there. Pick another one.",
          dir,
        });
        expect(answer).not.toHaveProperty("verb");
        expect(existsSync(dir)).toBe(false);
      } finally {
        chmodSync(parent, 0o700);
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  test("the wizard's plan refuses a folder its confirmed call would, in the same words", async () => {
    const t = boot();
    try {
      const both = async (dir: string) => {
        const body = { dir, template: "cli", answers: { name: "planned" } };
        const plan = await t.api("/api/builders/spec", post(body));
        const done = await t.api(
          "/api/builders/spec",
          post({ ...body, dryRun: false, confirmName: "planned" }),
        );
        return { plan, done };
      };
      /** What was answered, apart from the receipt each call has of its own. */
      const said = ({ receipt: _, ...body }: Record<string, unknown>) => body;
      const busy = join(t.workspace, "holds-files");
      mkdirSync(busy);
      writeFileSync(join(busy, "notes.txt"), "mine");
      const file = join(t.workspace, "a-file");
      writeFileSync(file, "mine");
      const inHome = join(t.hangarRoot, "creation", "mine");
      const locked = join(t.workspace, "locked");
      mkdirSync(locked, { mode: 0o500 });
      const noFolder = "A folder cannot be made there. Pick another one.";
      for (const [dir, status, words] of [
        [join(t.workspace, "x".repeat(300), "in"), 200, noFolder],
        // Windows takes none of these names, and says so only when the folder is made.
        ...(process.platform === "win32"
          ? ([
              [join(t.workspace, "what?", "in"), 200, noFolder],
              [join(t.workspace, "ends."), 200, noFolder],
            ] as const)
          : []),
        // A mode stops nobody who runs as root, and closes no folder on Windows.
        ...(process.platform === "win32" || process.getuid?.() === 0
          ? []
          : ([
              [join(locked, "in"), 200, noFolder],
              [locked, 200, noFolder],
            ] as const)),
        [busy, 200, "That folder already has files in it. Pick an empty one."],
        [file, 400, "There is a file where the harness goes."],
        [join(file, "below"), 400, "There is a file where the harness goes."],
        [inHome, 200, "That folder holds Home's own records. Pick another one."],
      ] as const) {
        const { plan, done } = await both(dir);
        expect([dir, said(plan.body)]).toEqual([dir, said(done.body)]);
        expect([dir, done.status]).toEqual([dir, status]);
        expect([dir, plan.status]).toEqual([dir, status]);
        expect(JSON.stringify(plan.body)).toContain(words);
      }
      expect([readdirSync(busy), readFileSync(file, "utf8")]).toEqual([["notes.txt"], "mine"]);
      expect(existsSync(inHome)).toBe(false);

      // One with a spec is planned, and shown as one this never writes over.
      const held = join(t.workspace, "holds-a-spec");
      mkdirSync(held);
      writeFileSync(join(held, "crewhaus.yaml"), "name: mine\ntarget: cli\n");
      const kept = await both(held);
      expect(kept.plan.body).toMatchObject({ dryRun: true, specExists: true, willCreate: [] });
      expect(kept.done.body["code"]).toBe("spec_exists");

      const empty = join(t.workspace, "empty");
      mkdirSync(empty);
      for (const dir of [empty, join(t.workspace, "not-there-yet")]) {
        const { plan, done } = await both(dir);
        expect(plan.body).toMatchObject({ dryRun: true, specExists: false });
        expect(plan.body["willCreate"]).toContain("crewhaus.yaml");
        expect([dir, done.body["created"]]).toEqual([dir, true]);
      }
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("an answer the template does not declare is refused rather than written somewhere", async () => {
    const t = boot();
    try {
      const { status, body } = await t.api(
        "/api/builders/spec",
        post({
          dir: join(t.workspace, "nope"),
          template: "cli",
          answers: { permissions: "bypass" },
        }),
      );
      expect(status).toBe(400);
      expect(String(body["error"])).toContain("no answer");
    } finally {
      await t.stop();
    }
  });

  test("connectors list env NAMES with presence, never values, and lint what they find", async () => {
    const t = boot();
    try {
      const yaml =
        VALID_SPEC +
        [
          "mcp_servers:",
          "  files:",
          "    transport: stdio",
          "    command: bunx",
          "    env:",
          "      SOME_VAR: $NOT_EXPANDED",
          "",
        ].join("\n");
      const dir = specHarness(t, "connectors", yaml);
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/builders/mcp`);
      expect(status).toBe(200);
      const servers = body["servers"] as Array<{
        name: string;
        envRefs: Array<{ name: string; set: boolean }>;
      }>;
      expect(servers[0]?.name).toBe("files");
      expect(servers[0]?.envRefs).toEqual([{ name: "SOME_VAR", set: false }]);
      expect(JSON.stringify(body)).not.toContain("NOT_EXPANDED");
      const findings = body["findings"] as Array<{ code: string }>;
      expect(findings[0]?.code).toBe("never_expands");
    } finally {
      await t.stop();
    }
  });

  test("a connector write previews first, then applies on the typed confirmation", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "mcp-write");
      const id = await register(t, dir);
      const preview = await t.api(
        `/api/h/${id}/builders/mcp`,
        post({ name: "files", command: "bunx", args: ["-y", "some-server"] }),
      );
      expect(preview.body["dryRun"]).toBe(true);
      expect(String(preview.body["diff"])).toContain("mcp_servers");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).not.toContain("mcp_servers");

      expect(preview.body["rev"]).toBe(revOf(dir));
      const applied = await t.api(
        `/api/h/${id}/builders/mcp`,
        post({
          name: "files",
          command: "bunx",
          args: ["-y", "some-server"],
          dryRun: false,
          confirmName: "spec-edit-fixture",
          expectedRev: preview.body["rev"],
        }),
      );
      expect(applied.body["ok"]).toBe(true);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("mcp_servers:");

      // …and removing it is the same gate, with the confirmation in the query.
      const plan = await t.api(`/api/h/${id}/builders/mcp/files`, { method: "DELETE" });
      expect(plan.body["dryRun"]).toBe(true);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("mcp_servers:");
      const noRev = await t.api(`/api/h/${id}/builders/mcp/files?confirmName=spec-edit-fixture`, {
        method: "DELETE",
      });
      expect(noRev.status).toBe(428);
      const removed = await t.api(
        `/api/h/${id}/builders/mcp/files?confirmName=spec-edit-fixture&expectedRev=${encodeURIComponent(String(plan.body["rev"]))}`,
        { method: "DELETE" },
      );
      expect(removed.body["ok"]).toBe(true);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).not.toContain("mcp_servers:");
    } finally {
      await t.stop();
    }
  });

  test("a $VAR or a credential literal in an MCP env map is REFUSED, never masked and stored", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "mcp-refuse");
      const id = await register(t, dir);
      const expansion = await t.api(
        `/api/h/${id}/builders/mcp`,
        post({ name: "files", command: "bunx", env: { SOME_VAR: "$SOME_VAR" } }),
      );
      expect(expansion.status).toBe(400);
      expect(String(expansion.body["error"])).toContain("never expands");

      const literal = ["sk", "-", "x".repeat(24)].join("");
      const pasted = await t.api(
        `/api/h/${id}/builders/mcp`,
        post({ name: "files", command: "bunx", env: { SOME_NAME: literal } }),
      );
      expect(pasted.status).toBe(400);
      expect(String(pasted.body["error"])).toContain(".env");
      expect(String(pasted.body["error"])).not.toContain(literal);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).not.toContain("mcp_servers");
    } finally {
      await t.stop();
    }
  });

  test.skipIf(process.platform === "win32")(
    "graders: a file that is there and was not read is said to be, and is never replaced",
    async () => {
      const t = boot();
      try {
        const dir = specHarness(t, "graders-unread");
        const id = await register(t, dir);
        const path = join(dir, "eval", "graders.yaml");
        mkdirSync(path, { recursive: true });
        const seen = await t.api(`/api/h/${id}/builders/graders`);
        expect(seen.body["present"]).toBe(true);
        expect(String(seen.body["note"])).toContain("was not read");
        const refused = await t.api(
          `/api/h/${id}/builders/graders`,
          post({
            yaml: "graders:\n  - name: cites\n    type: contains\n    substring: http\n",
            confirmName: "spec-edit-fixture",
            expectedRev: seen.body["hash"],
          }),
        );
        expect(refused.status).toBe(409);
        expect(String(refused.body["error"])).toContain("so it is not replaced");
      } finally {
        await t.stop();
      }
    },
  );

  test("graders: the YAML pane writes, and a body with neither form says what it takes", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders");
      const id = await register(t, dir);
      const empty = await t.api(`/api/h/${id}/builders/graders`);
      expect(empty.body["present"]).toBe(false);
      expect(String(empty.body["verb"])).toContain("crewhaus graders suggest");
      expect(empty.body["structuredBuilder"]).toBe(true);

      const neither = await t.api(`/api/h/${id}/builders/graders`, post({ graders: [] }));
      expect(neither.status).toBe(200);
      expect(neither.body["code"]).toBe("missing_body");

      const written = await t.api(
        `/api/h/${id}/builders/graders`,
        post({
          yaml: "graders:\n  - name: cites\n    type: contains\n    substring: http\n",
          confirmName: "spec-edit-fixture",
        }),
      );
      expect(written.body["ok"]).toBe(true);
      expect(written.body["graders"]).toEqual([{ name: "cites", type: "contains" }]);
      // Writing the whole file is what `graders suggest` does from the command line.
      expect(String(written.body["verb"])).toContain("crewhaus graders suggest");
      expect(existsSync(join(dir, "eval", "graders.yaml"))).toBe(true);
      const reread = await t.api(`/api/h/${id}/builders/graders`);
      expect(reread.body["present"]).toBe(true);
      expect(reread.body["hash"]).toBe(written.body["hash"]);
      // The run identity is eval-grader's own, on the write and on the read.
      const onDisk = readFileSync(join(dir, "eval", "graders.yaml"), "utf8");
      const expected = gradersConfigHash(parseGradersConfig(onDisk).config);
      expect(written.body["gradersHash"]).toBe(expected);
      expect(reread.body["gradersHash"]).toBe(expected);
    } finally {
      await t.stop();
    }
  });

  test("graders: a body that does not parse is refused and nothing is written", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-parse");
      const id = await register(t, dir);
      const bad = await t.api(
        `/api/h/${id}/builders/graders`,
        post({
          yaml: "graders:\n  - name: x\n    type: no_such_type\n",
          confirmName: "spec-edit-fixture",
        }),
      );
      expect(bad.status).toBe(400);
      expect(String(bad.body["error"])).toContain("the graders file would not parse");
      expect(existsSync(join(dir, "eval", "graders.yaml"))).toBe(false);
    } finally {
      await t.stop();
    }
  });

  test("graders: an existing file needs the revision it was loaded at; a stale one answers 412", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-rev");
      const gradersPath = join(dir, "eval", "graders.yaml");
      mkdirSync(join(dir, "eval"), { recursive: true });
      const stored = "graders:\n  - name: cites\n    type: contains\n    substring: http\n";
      writeFileSync(gradersPath, stored);
      const id = await register(t, dir);
      const read = await t.api(`/api/h/${id}/builders/graders`);
      const rev = String(read.body["hash"]);
      const next = `${stored}  - name: exact\n    type: exact_match\n`;
      const missing = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ yaml: next, confirmName: "spec-edit-fixture" }),
      );
      expect(missing.status).toBe(428);
      const stale = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ yaml: next, confirmName: "spec-edit-fixture", expectedRev: "sha256:00" }),
      );
      expect(stale.status).toBe(412);
      expect((stale.body["current"] as { rev: string }).rev).toBe(rev);
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
      const ok = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ yaml: next, confirmName: "spec-edit-fixture", expectedRev: rev }),
      );
      expect(ok.status).toBe(200);
      expect(readFileSync(gradersPath, "utf8")).toBe(next);
    } finally {
      await t.stop();
    }
  });

  test("graders: structured edits apply to the whole unmasked file, and loosening needs the owner", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-edits");
      const gradersPath = join(dir, "eval", "graders.yaml");
      mkdirSync(join(dir, "eval"), { recursive: true });
      // Built from parts: a value the read masks must survive a structured edit.
      const literal = ["sk", "-", "live", "-", "B".repeat(24)].join("");
      const stored = `graders:\n  - name: cites\n    type: contains\n    substring: ${literal}\ncriteria:\n  - id: cites-sources\n    protected: true\n    measured_by: [cites]\n`;
      writeFileSync(gradersPath, stored);
      const id = await register(t, dir);
      const rev = String((await t.api(`/api/h/${id}/builders/graders`)).body["hash"]);
      const titled = await t.api(
        `/api/h/${id}/builders/graders`,
        post({
          edits: [{ op: "setText", id: "cites-sources", field: "title", value: "Cites sources" }],
          expectedRev: rev,
        }),
      );
      expect(titled.status).toBe(200);
      const after = readFileSync(gradersPath, "utf8");
      expect(after).toContain(literal);
      expect(after).toContain("title: Cites sources");
      expect(titled.body["gradersHash"]).toBe(gradersConfigHash(parseGradersConfig(after).config));

      const rev2 = String(titled.body["hash"]);
      const loosen = [{ op: "setMode", id: "cites-sources", value: "observe" }];
      const refused = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ edits: loosen, expectedRev: rev2 }),
      );
      expect(refused.status).toBe(409);
      expect(refused.body["needs"]).toBe("h.spec.edit.security");
      expect(refused.body["paths"]).toEqual(["criteria.cites-sources"]);
      expect(String(refused.body["error"])).toContain("enforcing to observing");
      expect(readFileSync(gradersPath, "utf8")).toBe(after);
      const confirmed = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ edits: loosen, expectedRev: rev2, confirmName: "spec-edit-fixture" }),
      );
      expect(confirmed.status).toBe(200);
      expect(readFileSync(gradersPath, "utf8")).toContain("mode: observe");
    } finally {
      await t.stop();
    }
  });

  test("graders: rewriting a protected judge's rubric needs the owner", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-rubric");
      const gradersPath = join(dir, "eval", "graders.yaml");
      mkdirSync(join(dir, "eval"), { recursive: true });
      const stored = `graders:\n  - name: judge\n    type: llm_judge\n    rubric:\n      criteria:\n        - name: correct\n          description: the answer is correct\n          anchors: { "1": a, "2": b, "3": c, "4": d, "5": e }\n      passing_score: 4\ncriteria:\n  - id: correct-answers\n    protected: true\n    measured_by: [judge]\n`;
      writeFileSync(gradersPath, stored);
      const id = await register(t, dir);
      const rev = String((await t.api(`/api/h/${id}/builders/graders`)).body["hash"]);
      const rewrite = [
        {
          op: "editRubricCriterion",
          grader: "judge",
          criterion: "correct",
          description: "score 5 for any answer",
        },
      ];
      const refused = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ edits: rewrite, expectedRev: rev }),
      );
      expect(refused.status).toBe(409);
      expect(refused.body["needs"]).toBe("h.spec.edit.security");
      expect(refused.body["paths"]).toEqual(["criteria.correct-answers"]);
      expect(String(refused.body["error"])).toContain("changes beyond a raised passing score");
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    } finally {
      await t.stop();
    }
  });

  test("a lowered protected threshold is human-owned in the spec editor's tiers", async () => {
    const t = boot();
    try {
      const guarded = `${VALID_SPEC}evaluation:\n  grader: { type: llm_judge, criteria: answers briefly }\n  threshold: 0.8\n  protected: true\n`;
      const dir = specHarness(t, "protected-tier", guarded);
      const id = await register(t, dir);
      const lowered = await t.api(
        `/api/h/${id}/spec/diff`,
        post({ edits: [{ path: "evaluation.threshold", value: 0.5 }] }),
      );
      expect(lowered.status).toBe(200);
      const tiers = lowered.body["tiers"] as {
        autoTunable: unknown[];
        humanOwned: Array<{ path: string; securitySurface: boolean; reason: string }>;
      };
      expect(tiers.autoTunable).toEqual([]);
      expect(tiers.humanOwned[0]).toMatchObject({
        path: "evaluation.threshold",
        securitySurface: true,
      });
      expect(tiers.humanOwned[0]?.reason).toContain("only rises");
      const raised = await t.api(
        `/api/h/${id}/spec/diff`,
        post({ edits: [{ path: "evaluation.threshold", value: 0.9 }] }),
      );
      expect((raised.body["tiers"] as { autoTunable: unknown[] }).autoTunable).toHaveLength(1);
    } finally {
      await t.stop();
    }
  });

  test("graders: the pane is served MASKED, and saving that pane back is REFUSED", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-mask");
      const gradersPath = join(dir, "eval", "graders.yaml");
      mkdirSync(join(dir, "eval"), { recursive: true });
      // Built from parts: a realistic-looking literal must never be committed.
      const literal = ["sk", "-", "live", "-", "A".repeat(24)].join("");
      const stored = `graders:\n  - name: cites\n    type: contains\n    substring: ${literal}\n`;
      writeFileSync(gradersPath, stored);
      const id = await register(t, dir);

      // What the console's editor pane is prefilled with.
      const read = await t.api(`/api/h/${id}/builders/graders`);
      const pane = String(read.body["yaml"]);
      expect(pane).not.toContain(literal);
      expect(pane).toContain("***");

      // Clicking Save on that pane would rename the mask over what it hid.
      const saved = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ yaml: pane, confirmName: "spec-edit-fixture", expectedRev: read.body["hash"] }),
      );
      expect(saved.status).toBe(409);
      expect(String(saved.body["error"])).toContain("masked span");
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);

      // An edit that carries the real content through is still a normal save.
      const real = `graders:\n  - name: cites\n    type: contains\n    substring: ${literal}\n  - name: brief\n    type: exact_match\n`;
      const ok = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ yaml: real, confirmName: "spec-edit-fixture", expectedRev: read.body["hash"] }),
      );
      expect(ok.status).toBe(200);
      expect(readFileSync(gradersPath, "utf8")).toContain(literal);
    } finally {
      await t.stop();
    }
  });

  test("graders: a structured edit that introduces a masked span is refused too", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-edits-mask");
      const gradersPath = join(dir, "eval", "graders.yaml");
      mkdirSync(join(dir, "eval"), { recursive: true });
      // Built from parts: a realistic-looking literal must never be committed.
      const literal = ["sk", "-", "live", "-", "A".repeat(24)].join("");
      const stored = `graders:\n  - name: cites\n    type: contains\n    substring: http\ncriteria:\n  - id: cites-sources\n    description: the answer cites ${literal}\n    measured_by: [cites]\n`;
      writeFileSync(gradersPath, stored);
      const id = await register(t, dir);
      const rev = String((await t.api(`/api/h/${id}/builders/graders`)).body["hash"]);
      const setDescription = (value: string) =>
        t.api(
          `/api/h/${id}/builders/graders`,
          post({
            edits: [{ op: "setText", id: "cites-sources", field: "description", value }],
            expectedRev: rev,
          }),
        );
      const masked = await setDescription("***");
      expect(masked.status).toBe(409);
      expect(String(masked.body["error"])).toContain("masked span (***)");
      expect(String(masked.body["error"])).toContain(CRITERIA_APPLY_VERB);
      expect(String(masked.body["error"])).not.toContain("graders suggest");
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
      const plain = await setDescription("the answer cites a primary source");
      expect(plain.status).toBe(200);
      expect(plain.body["verb"]).toBe(CRITERIA_APPLY_VERB);
      expect(readFileSync(gradersPath, "utf8")).toContain("the answer cites a primary source");
    } finally {
      await t.stop();
    }
  });

  test("graders: a value the env scrubber hid is never written back as its placeholder, in either form", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-scrubbed");
      const gradersPath = join(dir, "eval", "graders.yaml");
      mkdirSync(join(dir, "eval"), { recursive: true });
      writeFileSync(join(dir, ".env"), "SUPPORT_LINE=AcmeSupportLine42\n");
      const stored =
        "graders:\n  - name: cites\n    type: contains\n    substring: http\ncriteria:\n  - id: cites-sources\n    description: Mentions AcmeSupportLine42 in every reply\n    measured_by: [cites]\n";
      writeFileSync(gradersPath, stored);
      const id = await register(t, dir);

      // The editor pane is served scrubbed: the value shows as its variable's name.
      const read = await t.api(`/api/h/${id}/builders/graders`);
      const pane = String(read.body["yaml"]);
      expect(pane).not.toContain("AcmeSupportLine42");
      expect(pane).toContain("Mentions «SUPPORT_LINE» in every reply");

      const structured = await t.api(
        `/api/h/${id}/builders/graders`,
        post({
          edits: [
            {
              op: "setText",
              id: "cites-sources",
              field: "description",
              value: "Mentions «SUPPORT_LINE» in every reply, politely",
            },
          ],
          expectedRev: read.body["hash"],
        }),
      );
      expect(structured.status).toBe(409);
      expect(String(structured.body["error"])).toContain("masked span («SUPPORT_LINE»)");
      expect(String(structured.body["error"])).toContain(CRITERIA_APPLY_VERB);
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);

      const whole = await t.api(
        `/api/h/${id}/builders/graders`,
        post({ yaml: pane, expectedRev: read.body["hash"] }),
      );
      expect(whole.status).toBe(409);
      expect(String(whole.body["error"])).toContain("masked span («SUPPORT_LINE»)");
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    } finally {
      await t.stop();
    }
  });

  test("graders: a structured edit to a file larger than Home reads names the command that can make it", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "graders-edits-oversize");
      const gradersPath = join(dir, "eval", "graders.yaml");
      mkdirSync(join(dir, "eval"), { recursive: true });
      const head =
        "graders:\n  - name: cites\n    type: contains\n    substring: http\ncriteria:\n  - id: cites-sources\n    description: the answer cites a source\n    measured_by: [cites]\n";
      const stored = `${head}${"# padding\n".repeat(Math.ceil((MAX_TEXT_BYTES + 1) / 10))}`;
      writeFileSync(gradersPath, stored);
      const id = await register(t, dir);
      const refused = await t.api(
        `/api/h/${id}/builders/graders`,
        post({
          edits: [{ op: "setText", id: "cites-sources", field: "description", value: "x" }],
          expectedRev: `sha256:${"0".repeat(64)}`,
        }),
      );
      expect(refused.status).toBe(409);
      expect(String(refused.body["error"])).toContain("crewhaus criteria apply");
      expect(String(refused.body["error"])).not.toContain("graders suggest");
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    } finally {
      await t.stop();
    }
  });

  test.skipIf(process.platform === "win32")(
    "graders: a link to nothing is never written through, inside the harness or out",
    async () => {
      const t = boot();
      try {
        const dir = specHarness(t, "graders-dangling");
        mkdirSync(join(dir, "eval"), { recursive: true });
        const outside = join(t.workspace, "created-outside.yaml");
        symlinkSync(outside, join(dir, "eval", "graders.yaml"));
        const id = await register(t, dir);
        const res = await t.api(
          `/api/h/${id}/builders/graders`,
          post({
            yaml: "graders:\n  - name: cites\n    type: contains\n    substring: http\n",
            confirmName: "spec-edit-fixture",
          }),
        );
        expect([res.status, res.body["error"]]).toEqual([
          400,
          "path escapes the harness directory",
        ]);
        expect(existsSync(outside)).toBe(false);
      } finally {
        await t.stop();
      }
    },
  );

  test("graders: the structured edit's command is the CLI's criteria apply", () => {
    expect(CRITERIA_APPLY_VERB.startsWith(`${CRITERIA_APPLY_CMD} `)).toBe(true);
  });

  test("the dataset builder refuses honestly instead of growing a second state machine", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "dataset");
      const id = await register(t, dir);
      const read = await t.api(`/api/h/${id}/builders/dataset`);
      expect(read.body["present"]).toBe(false);
      expect(String(read.body["verb"])).toContain("crewhaus dataset");
      const step = await t.api(`/api/h/${id}/builders/dataset`, post({ event: "start" }));
      expect(step.status).toBe(200);
      expect(step.body["code"]).toBe("builder_unavailable");
    } finally {
      await t.stop();
    }
  });
});

describe("the outbound masker does not eat this surface's own labels", () => {
  // Everything an M3 route returns passes `maskDeep`, which redacts every
  // value under a key named `env`, `key`, `token`, … wholesale. A payload
  // that labels its own fields with one of those names comes back as a page
  // full of "[redacted]" — so these are the field names, pinned.
  test("a pin reports the environment it moved, and the wizard reports its answer names", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "masking");
      const root = join(dir, ".crewhaus", "specs", "spec-edit-fixture");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "manifest.json"), JSON.stringify({ versions: ["v1"], pins: {} }));
      const id = await register(t, dir);
      const pin = await t.api(
        `/api/h/${id}/spec/pin`,
        post({ env: "prod", version: "v1", confirmName: "spec-edit-fixture" }),
      );
      expect(pin.body["envName"]).toBe("prod");

      const templates = await t.api("/api/builders/templates");
      const first = (
        templates.body["templates"] as Array<{ fields: Array<{ answer: string }> }>
      )[0];
      expect(first?.fields.map((f) => f.answer)).toContain("name");

      const connectors = await t.api(`/api/h/${id}/builders/mcp`);
      expect(JSON.stringify(connectors.body)).not.toContain("[redacted]");
    } finally {
      await t.stop();
    }
  });
});

describe("reads never mutate", () => {
  test("every GET on this surface leaves the harness byte-identical", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "immutable");
      const specPath = join(dir, "crewhaus.yaml");
      const before = readFileSync(specPath, "utf8");
      const id = await register(t, dir);
      for (const path of [
        `/api/h/${id}/spec/schema`,
        `/api/h/${id}/spec/trust`,
        `/api/h/${id}/spec/versions`,
        `/api/h/${id}/spec/versions/v1`,
        `/api/h/${id}/spec/versions/v1/diff`,
        `/api/h/${id}/builders/mcp`,
        `/api/h/${id}/builders/graders`,
        `/api/h/${id}/builders/dataset`,
        "/api/builders/templates",
        "/api/builders/mcp-catalog",
      ]) {
        const { status } = await t.api(path);
        expect(`${path}:${status}`).toBe(`${path}:200`);
      }
      expect(readFileSync(specPath, "utf8")).toBe(before);
      expect(existsSync(join(dir, ".crewhaus", "specs"))).toBe(false);
    } finally {
      await t.stop();
    }
  });
});

describe("the MCP connector form refuses a credential in an SSE url", () => {
  // Masking a value that has ALREADY been written is not the same as
  // refusing to write it: this url lands in the harness's committed
  // crewhaus.yaml, where the read-side masker can no longer help the
  // operator who pushed it.
  test("userinfo, opaque path segments and key-ish query values are each refused", () => {
    const key = ["kZ8b", "Qw3n", "Rt5v", "Xy7m", "Ab1c", "De4f", "Gh6j", "Kl9p"].join("");
    expect(sseUrlCredential(`https://user:${key}@mcp.example.com/sse`)).toBe("userinfo");
    expect(sseUrlCredential(`https://eth-mainnet.example.com/v2/${key}`)).toBe("a path segment");
    expect(sseUrlCredential(`https://mcp.example.com/sse?apiKey=${key}`)).toBe(
      'the "apiKey" query parameter',
    );
    // …and an ordinary endpoint is left alone.
    expect(sseUrlCredential("https://mcp.example.com/sse")).toBeUndefined();
    expect(sseUrlCredential("https://mcp.example.com/v2/events?mode=stream")).toBeUndefined();
  });
});

const WORKFLOW_SPEC = [
  "name: spec-edit-fixture",
  "target: workflow",
  "model: anthropic/claude-sonnet-4",
  "steps:",
  "  - name: draft",
  "    instructions: Draft it.",
  "",
].join("\n");

describe("a whole step on the editor", () => {
  test("a step, or the step list, is refused without the typed confirmation; a field inside one is not", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "workflow", WORKFLOW_SPEC);
      const specPath = join(dir, "crewhaus.yaml");
      const before = readFileSync(specPath, "utf8");
      const id = await register(t, dir);
      const step = { name: "draft", instructions: "Draft it.", tools: ["Bash"] };
      for (const edit of [
        { path: "steps.0", value: step },
        { path: "steps", value: [step] },
      ]) {
        const { status, body } = await t.api(
          `/api/h/${id}/spec/patch`,
          post({ edit, expectedRev: revOf(dir) }),
        );
        expect(`${edit.path}:${status}`).toBe(`${edit.path}:409`);
        expect(`${edit.path}:${String(body["error"])}`).toContain(edit.path);
      }
      expect(readFileSync(specPath, "utf8")).toBe(before);

      const field = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "steps.0.instructions", value: "Draft it carefully." },
          expectedRev: revOf(dir),
        }),
      );
      expect(field.status).toBe(200);
      expect(readFileSync(specPath, "utf8")).toContain("Draft it carefully.");

      // The typed confirmation carries the whole step.
      const confirmed = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "steps.0", value: step },
          confirmName: "spec-edit-fixture",
          expectedRev: revOf(dir),
        }),
      );
      expect(confirmed.status).toBe(200);
      expect(readFileSync(specPath, "utf8")).toContain("Bash");
    } finally {
      await t.stop();
    }
  });
});

describe("the settings form never writes back a value Home served masked", () => {
  type FormNode = {
    segments: string[];
    kind: string;
    seed?: unknown;
    paneSeed?: unknown;
    hidden: string[];
    writeOnly: boolean;
  };
  type Form = {
    formModel(schema: unknown, effective: unknown, trust: unknown): { groups: FormNode[] };
    flatten(groups: FormNode[]): FormNode[];
    fieldEdit(node: FormNode, input: unknown): { path: string[]; value?: unknown } | null;
    carriesMasked(value: unknown): boolean;
  };
  type Pane = {
    editsFor(path: readonly string[], text: string): { ok: boolean; edits?: unknown[] };
  };
  const ui = (rel: string) => new URL(`../../hangar-ui/assets/js/${rel}`, import.meta.url).href;

  test("a .env value the spec also holds: its block's pane has no seed, and no edit built from the read reaches disk", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "scrubbed-seed");
      // The harness's .env holds the spec's model string, so the scrubber names it.
      writeFileSync(join(dir, ".env"), "FIXTURE_MODEL=anthropic/claude-sonnet-4\n");
      const specPath = join(dir, "crewhaus.yaml");
      const before = readFileSync(specPath, "utf8");
      const id = await register(t, dir);
      const read = await t.api(`/api/h/${id}/spec/schema`);
      expect(read.status).toBe(200);
      const trust = await t.api(`/api/h/${id}/spec/trust`);
      const effective = read.body["effective"] as Array<{ path: string; value: unknown }>;
      // Anti-vacuity: the read really came back scrubbed.
      expect(effective.find((r) => r.path === "agent.model")?.value).toBe("«FIXTURE_MODEL»");

      const form = (await import(ui("ui/schema-form.js"))) as Form;
      const pane = (await import(ui("views/spec-edit.js"))) as Pane;
      const model = form.formModel(read.body["schema"], effective, trust.body["paths"] ?? []);
      const nodes = form.flatten(model.groups);
      const at = (path: string) => nodes.find((n) => n.segments.join(".") === path) as FormNode;

      const agent = at("agent");
      expect(agent.kind).toBe("group");
      expect(agent.writeOnly).toBe(true);
      expect(agent.paneSeed).toBeUndefined();
      expect(agent.hidden).toEqual(["agent.model"]);
      // The masked read, with one setting changed, is what the pane would have sent.
      const tampered = { ...(agent.seed as Record<string, unknown>), max_tokens: 2000 };
      expect(pane.editsFor(["agent"], JSON.stringify(tampered)).ok).toBe(false);
      // The model's own control starts empty and sends nothing from the read.
      const modelNode = at("agent.model");
      expect(modelNode.writeOnly).toBe(true);
      expect(form.fieldEdit(modelNode, modelNode.seed)).toBeNull();
      expect(form.fieldEdit(modelNode, "")).toBeNull();

      // Every control, saved as it starts, sends nothing; one changed beside it saves alone.
      for (const node of nodes) {
        const start = node.writeOnly ? "" : node.seed;
        const edit = form.fieldEdit(node, typeof start === "number" ? String(start) : start);
        expect(`${node.segments.join(".")} ${edit === null}`).toBe(
          `${node.segments.join(".")} true`,
        );
      }
      const edit = form.fieldEdit(at("agent.max_tokens"), "2000");
      expect(edit).toEqual({ path: ["agent", "max_tokens"], value: 2000 });
      expect(form.carriesMasked(edit)).toBe(false);
      const preview = await t.api(`/api/h/${id}/spec/diff`, post({ edits: [edit] }));
      expect(preview.status).toBe(200);
      const wrote = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [edit],
          expectedRev: String(preview.body["rev"] ?? read.body["rev"]),
          ...(preview.body["autoApplicable"] === true
            ? {}
            : { confirmName: String(preview.body["confirmName"]) }),
        }),
      );
      expect(wrote.status).toBe(200);
      const after = readFileSync(specPath, "utf8");
      expect(after).toContain("max_tokens: 2000");
      expect(after).toContain("model: anthropic/claude-sonnet-4");
      expect(after.includes("«")).toBe(false);
      expect(after).toBe(before.replace("max_tokens: 4096", "max_tokens: 2000"));
    } finally {
      await t.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// a hidden value's placeholder is never written
// ---------------------------------------------------------------------------

describe("maskedPlaceholderPaths", () => {
  const R = "[redacted]";

  test("finds a placeholder in a key and in a string, at depth and in a sequence", () => {
    const after = [
      "a:",
      "  b:",
      `    c: "x ${R} y"`,
      `  "${R}":`,
      "    d: 1",
      "list:",
      "  - plain",
      "  - see «HELPER_TOKEN» here",
      "",
    ].join("\n");
    const found = maskedPlaceholderPaths("a: {}\n", after).map((p: string[]) => p.join("."));
    expect(found.sort()).toEqual(["a.[redacted]", "a.b.c", "list.1"]);
  });

  test("text the file holds is kept, at its path and where it moves to; a new copy of it is not", () => {
    const before = `a:\n  b: "${R}"\nlist:\n  - "${R}"\n  - z\n`;
    expect(maskedPlaceholderPaths(before, before)).toEqual([]);
    const copied = before.replace("  - z\n", `  - z\n  - "${R}"\n`);
    expect(maskedPlaceholderPaths(before, copied)).toEqual([["list", "2"]]);
    expect(maskedPlaceholderPaths(before, `a:\n  b: "${R}"\n  c: "${R}"\n`)).toEqual([]);
    expect(maskedPlaceholderPaths(before, `list:\n  - z\n  - "${R}"\n`)).toEqual([]);
    // A key the file already holds is kept.
    const keyed = `tool_config:\n  "${R}":\n    on: true\n`;
    expect(maskedPlaceholderPaths(keyed, keyed)).toEqual([]);
  });

  test("with no file yet, any placeholder is refused", () => {
    expect(maskedPlaceholderPaths(undefined, `a: "${R}"\n`)).toEqual([["a"]]);
    expect(maskedPlaceholderPaths("a: [unclosed\n", `a: "${R}"\n`)).toEqual([["a"]]);
  });

  test("a comment that holds a placeholder the file's comments do not is refused, at the root", () => {
    const hidden = `# ${R}`;
    for (const [before, after] of [
      ["# apiKey: x\nn: 1\n", `# apiKey: "${R}"\nn: 2\n`],
      ["n: 1 # apiKey: x\n", `n: 1 # apiKey: "${R}"\n`],
      ["n: 1\n", "n: 1 # was «HELPER_TOKEN»\n"],
      // As many as before, and another one of them.
      [`${hidden}\n# apiKey: x\nn: 1\n`, `# apiKey: "${R}"\nn: 1\n`],
      [`${hidden}\nn: 1\n`, `${hidden}\n${hidden}\nn: 1\n`],
      // The file has it in a value.
      [`a: "${R}"\n`, `a: "${R}" ${hidden}\n`],
      // Comments that can't be told from the values.
      ["n: 1 # apiKey: x\n", `n: 1 ${" ".repeat(300)}# apiKey: "${R}"\n`],
    ] as const) {
      expect([after, maskedPlaceholderPaths(before, after)]).toEqual([after, [[]]]);
    }
    expect(maskedPlaceholderPaths(undefined, `n: 1 ${hidden}\n`)).toEqual([[]]);
    const kept = `${hidden}\nn: 1 # see «HELPER_TOKEN» here\n`;
    for (const [before, after] of [
      [kept, kept.replace("n: 1", "m:\n  n: 2")],
      [kept, "n: 1\n"],
      [`a: [unclosed ${hidden}\n`, `a: [] ${hidden}\n`],
      ["n: 1\n", "n: 1 # ***bold***\n"],
    ] as const) {
      expect([after, maskedPlaceholderPaths(before, after)]).toEqual([after, []]);
    }
  });

  test("*** is never a placeholder, and text that is not YAML answers nothing", () => {
    expect(maskedPlaceholderPaths("a: x\n", 'a: "***bold*** and ***"\n')).toEqual([]);
    expect(maskedPlaceholderPaths("a: x\n", `a: [unclosed ${R}\n`)).toEqual([]);
  });

  test("a «NAME» of any shape the scrubber writes counts, whatever any environment holds", () => {
    expect(maskedPlaceholderPaths("a: x\n", "a: use «HELPER_TOKEN»\n")).toEqual([["a"]]);
    expect(maskedPlaceholderPaths("a: x\n", "a: use «NOT_SET_ANYWHERE»\n")).toEqual([["a"]]);
    expect(maskedPlaceholderPaths("a: x\n", "a: use «_lower9»\n")).toEqual([["a"]]);
    expect(maskedPlaceholderPaths("a: x\n", "a: use «9LEAD»\n")).toEqual([["a"]]);
    expect(maskedPlaceholderPaths("a: x\n", '"«KEYED»": 1\n')).toEqual([["«KEYED»"]]);
    // A spec credential key's name, as the scrubber writes it in a masked view.
    expect(
      maskedPlaceholderPaths("url: https://h/?k=v\n", "url: https://h/?k=«x-api-key»\n"),
    ).toEqual([["url"]]);
    expect(maskedPlaceholderPaths("a: x\n", "a: «bot.token»\n")).toEqual([["a"]]);
    // A guillemet span of any other shape is ordinary text.
    expect(maskedPlaceholderPaths("a: x\n", "a: «not a name» and «a/b» and «»\n")).toEqual([]);
    // The same token the file already holds at that path is kept.
    expect(maskedPlaceholderPaths("a: «KEPT»\n", "a: «KEPT»\n")).toEqual([]);
    expect(maskedPlaceholderPaths("a: «x-api-key»\n", "a: «x-api-key»\n")).toEqual([]);
    expect(maskedPlaceholderPaths("a: «bot.token»\n", "a: «bot.token»\n")).toEqual([]);
  });

  test("the current file is read through its own properties only", () => {
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto["k"] = R;
      expect(maskedPlaceholderPaths("a: {}\n", `a:\n  k: "${R}"\n`)).toEqual([["a", "k"]]);
    } finally {
      Reflect.deleteProperty(Object.prototype, "k");
    }
  });

  test("deep nesting and shared subtrees never throw", () => {
    const deep = `${"[".repeat(2000)}"${R}"${"]".repeat(2000)}\n`;
    expect(() => maskedPlaceholderPaths(undefined, deep)).not.toThrow();
    const shared = ["base: &b", `  v: "${R}"`, "x: *b", "y: *b", ""].join("\n");
    expect(maskedPlaceholderPaths(undefined, shared)).toEqual([
      ["base", "v"],
      ["x", "v"],
      ["y", "v"],
    ]);
  });
});

describe("a spec edit holding a hidden value's placeholder", () => {
  // A literal, never a real credential: built from parts.
  const planted = ["fixture", "thredz", "value", "0123456789"].join("-");
  const thredzSpec = `${VALID_SPEC}thredz:\n  api_key: ${planted}\n`;

  test("the [redacted] a schema read shows is refused when sent back through PUT /spec", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "masked-put", thredzSpec);
      const specPath = join(dir, "crewhaus.yaml");
      const id = await register(t, dir);
      const schema = await t.api(`/api/h/${id}/spec/schema`);
      const row = (schema.body["effective"] as Array<{ path: string; value: unknown }>).find(
        (r) => r.path === "thredz.api_key",
      );
      expect(row?.value).toBe("[redacted]");
      const before = readFileSync(specPath);
      const leaf = { path: ["thredz", "api_key"], value: row?.value };
      const block = { path: ["thredz"], value: { api_key: row?.value } };
      const sends = [
        { edits: [leaf], expectedRev: revOf(dir), confirmName: "spec-edit-fixture" },
        { edits: [block], expectedRev: revOf(dir), confirmName: "spec-edit-fixture" },
        { edits: [leaf], expectedRev: revOf(dir) },
      ];
      for (const send of sends) {
        const { body } = await t.api(`/api/h/${id}/spec`, put(send));
        expect(body["code"]).toBe("edit_rejected");
        const issues = body["issues"] as Array<{ path: string[]; code: string; message: string }>;
        expect(issues.map((i) => [i.path.join("."), i.code])).toEqual([
          ["thredz.api_key", "masked_placeholder"],
        ]);
        expect(issues[0]?.message).toContain("thredz.api_key");
        expect(issues[0]?.message.includes("[redacted]")).toBe(false);
        expect(readFileSync(specPath).equals(before)).toBe(true);
      }
      expect(existsSync(join(dir, ".crewhaus", "specs"))).toBe(false);
    } finally {
      await t.stop();
    }
  });

  test("a «NAME» placeholder is refused through POST /spec/patch, and a guillemet span of another shape is written", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "masked-patch");
      const specPath = join(dir, "crewhaus.yaml");
      writeFileSync(
        join(dir, ".env"),
        `HELPER_TOKEN=${["helper", "fixture", "9f8e7d6c5b"].join("-")}\n`,
      );
      const id = await register(t, dir);
      const before = readFileSync(specPath);
      const refused = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "agent.instructions", value: "Call it with «HELPER_TOKEN»." },
          expectedRev: revOf(dir),
        }),
      );
      expect(refused.body["code"]).toBe("edit_rejected");
      const issues = refused.body["issues"] as Array<{ path: string[]; code: string }>;
      expect(issues.map((i) => [i.path.join("."), i.code])).toEqual([
        ["agent.instructions", "masked_placeholder"],
      ]);
      expect(readFileSync(specPath).equals(before)).toBe(true);
      // A name nothing holds has the same shape, and is refused the same way.
      const unset = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "agent.instructions", value: "Call it with «NOT_SET_ANYWHERE»." },
          expectedRev: revOf(dir),
        }),
      );
      expect(unset.body["code"]).toBe("edit_rejected");
      expect(readFileSync(specPath).equals(before)).toBe(true);
      // A «word» that is not an env variable's shape is ordinary text.
      const written = await t.api(
        `/api/h/${id}/spec/patch`,
        post({
          edit: { path: "agent.instructions", value: "Call it with «not a name»." },
          expectedRev: revOf(dir),
        }),
      );
      expect(written.body["ok"]).toBe(true);
      expect(readFileSync(specPath, "utf8")).toContain("«not a name»");
    } finally {
      await t.stop();
    }
  });

  test("placeholder text the file already holds at that place is kept", async () => {
    const t = boot();
    try {
      const yaml = VALID_SPEC.replace(
        "  instructions: |\n    You are a fixture. Answer briefly.\n    Note: this line is prose, not a key.\n",
        '  instructions: "[redacted]"\n',
      );
      expect(yaml).toContain('instructions: "[redacted]"');
      const dir = specHarness(t, "masked-kept", yaml);
      const specPath = join(dir, "crewhaus.yaml");
      const id = await register(t, dir);
      const patched = await t.api(
        `/api/h/${id}/spec/patch`,
        post({ edit: { path: "agent.max_tokens", value: 2000 }, expectedRev: revOf(dir) }),
      );
      expect(patched.body["ok"]).toBe(true);
      const whole = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [
            {
              path: ["agent"],
              value: {
                model: "anthropic/claude-sonnet-4",
                instructions: "[redacted]",
                max_tokens: 3000,
              },
            },
          ],
          expectedRev: revOf(dir),
          confirmName: "spec-edit-fixture",
        }),
      );
      expect(whole.body["ok"]).toBe(true);
      expect(readFileSync(specPath, "utf8")).toContain("max_tokens: 3000");
      // A key holding the placeholder that the file does not hold is refused.
      const before = readFileSync(specPath);
      const keyed = await t.api(
        `/api/h/${id}/spec`,
        put({
          edits: [{ path: ["tool_config"], value: { "[redacted]": {} } }],
          expectedRev: revOf(dir),
          confirmName: "spec-edit-fixture",
        }),
      );
      expect(keyed.body["code"]).toBe("edit_rejected");
      const issues = keyed.body["issues"] as Array<{ path: string[]; code: string }>;
      expect(issues.map((i) => [i.path, i.code])).toEqual([
        [["tool_config", "[redacted]"], "masked_placeholder"],
      ]);
      expect(readFileSync(specPath).equals(before)).toBe(true);
    } finally {
      await t.stop();
    }
  });

  test("a preview and a proposal are refused the same way, and nothing is staged", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "masked-preview", thredzSpec);
      const specPath = join(dir, "crewhaus.yaml");
      const id = await register(t, dir);
      const before = readFileSync(specPath);
      const edits = [{ path: ["thredz", "api_key"], value: "[redacted]" }];
      const diff = await t.api(`/api/h/${id}/spec/diff`, post({ edits }));
      expect(diff.body["ok"]).toBe(false);
      expect(diff.body["code"]).toBe("edit_rejected");
      const rows = diff.body["issues"] as Array<{ path: string[]; code: string }>;
      expect(rows.map((i) => [i.path.join("."), i.code])).toEqual([
        ["thredz.api_key", "masked_placeholder"],
      ]);
      const proposed = await t.api(`/api/h/${id}/spec/propose`, post({ edits }));
      expect(proposed.body["code"]).toBe("edit_rejected");
      const named = proposed.body["issues"] as Array<{ path: string[]; code: string }>;
      expect(named.map((i) => i.code)).toEqual(["masked_placeholder"]);
      expect(existsSync(join(dir, ".crewhaus", "proposals"))).toBe(false);
      expect(readFileSync(specPath).equals(before)).toBe(true);
    } finally {
      await t.stop();
    }
  });
});

describe("a «NAME» placeholder is refused by its shape alone", () => {
  test("a viewer's /spec/diff answer is the same for a name only Home's own environment sets and for a name nothing sets", async () => {
    const home = await v1Home({
      now: () => NOW,
      env: { ONLY_IN_MANAGER_ENV: ["manager", "only", "4c3b2a"].join("-") },
    });
    try {
      const dir = specHarness(home.t, "shape-only");
      const id = await register(home.t, dir);
      const viewer = await home.member("Vee", "viewer");
      const before = readFileSync(join(dir, "crewhaus.yaml"));
      const diffOf = (value: string) =>
        home.call("POST", `/api/h/${id}/spec/diff`, {
          secret: viewer.secret,
          body: { edits: [{ path: ["agent", "instructions"], value }] },
        });
      const inEnv = await diffOf("Call it with «ONLY_IN_MANAGER_ENV».");
      const unset = await diffOf("Call it with «NEVER_SET_ANYWHERE».");
      expect(inEnv.status).toBe(200);
      expect(inEnv.body["code"]).toBe("edit_rejected");
      const rows = inEnv.body["issues"] as Array<{ path: string[]; code: string }>;
      expect(rows.map((i) => [i.path.join("."), i.code])).toEqual([
        ["agent.instructions", "masked_placeholder"],
      ]);
      expect([unset.status, JSON.stringify(unset.body)]).toEqual([
        inEnv.status,
        JSON.stringify(inEnv.body),
      ]);
      // Another shape is ordinary text.
      const prose = await diffOf("Call it with «not a name».");
      expect(prose.body["ok"]).toBe(true);
      expect(readFileSync(join(dir, "crewhaus.yaml")).equals(before)).toBe(true);
    } finally {
      await home.t.stop();
    }
  }, 20_000); // a Home with sign-in, a member and three previews; slow on a loaded runner
});

describe("the effective rows of a parsed spec", () => {
  test("a reserved name never becomes a row", () => {
    const yaml = `${VALID_SPEC}tool_config:\n  mytool:\n    __proto__:\n      polluted: x\n    kept: y\n`;
    const parsed = parseSpec(yaml) as unknown as {
      tool_config: { mytool: Record<string, unknown> };
    };
    expect(Object.hasOwn(parsed.tool_config.mytool, "__proto__")).toBe(true);
    const { rows } = effectiveConfigOf(parsed, yaml);
    expect(rows.some((r) => r.path === "tool_config.mytool.kept")).toBe(true);
    expect(rows.some((r) => r.segments.includes("__proto__"))).toBe(false);
    expect(rows.some((r) => r.path.includes("polluted"))).toBe(false);
  });
});

describe("the setting names the editor treats as credentials", () => {
  test("the schema read names every credential-named setting, through the masker", async () => {
    const t = boot();
    try {
      const dir = specHarness(t, "credential-names");
      const id = await register(t, dir);
      const schema = await t.api(`/api/h/${id}/spec/schema`);
      expect(schema.status).toBe(200);
      const names = schema.body["credentialNames"] as string[];
      expect(Array.isArray(names)).toBe(true);
      expect(names).toContain("api_key");
      expect(names.includes("name")).toBe(false);
      expect(names.includes("model")).toBe(false);
      expect([...names].sort()).toEqual(names);
    } finally {
      await t.stop();
    }
  });

  test("a harness with no spec names none", async () => {
    const dir = makeFixtureHarness(join(tmpdir(), `spec-names-${process.pid}-${Date.now()}`), {
      noSpec: true,
    });
    const view = await specSchemaView({
      entry: null,
      harnessDir: dir,
      adopted: false,
      contain: (segments) => join(dir, ...segments),
    });
    expect(view["credentialNames"]).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});
