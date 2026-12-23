/**
 * Unit tests for the pure layer: the spec projection and its diff, the
 * permission matcher, the eval gate, the session-log arithmetic and the
 * lenient identity reader. No filesystem, no clock — every case here is a
 * value in and a value out.
 */
import { describe, expect, test } from "bun:test";
import { collectSpecModels } from "@crewhaus/preflight";
import { parseSpec } from "@crewhaus/spec";
import {
  RULE_PROBLEM_LIMITS,
  compilePattern,
  matchesToolName,
} from "@crewhaus/tool-permission-matcher";
import {
  NON_CLI_TOOL_FLAGS,
  RUNTIME_TOOL_NAMES,
  TOOL_FLAGS,
  TOOL_FLAGS_BY_NAME,
} from "@crewhaus/tool-registry-manifest/flags";
import {
  DEFAULT_SCORE_EPSILON,
  compareEvalRuns,
  datasetBaseName,
  readEvalRun,
} from "./lib/eval-gate";
import { readSpecIdentity } from "./lib/identity";
import {
  AUDIT_COVERAGE_LIMITS,
  auditPermissions,
  compileRulePattern,
  isExternalTool,
  patternCoverage,
  splitPattern,
  toRegisteredName,
} from "./lib/permissions";
import {
  type SessionEvent,
  filterEvents,
  parseSessionLog,
  summarizeCost,
  summarizeEvents,
} from "./lib/sessions";
import { buildSpecView, collectToolSites, diffSpecViews, redactArgs } from "./lib/spec-view";

const CLI_SPEC = [
  "name: demo",
  "target: cli",
  "agent:",
  "  model: claude-sonnet-4-6",
  "  instructions: Be useful.",
  "tools: [read, write, bash]",
  "permissions:",
  "  mode: default",
  "  rules:",
  "    - type: alwaysAllow",
  "      pattern: Read",
  "    - type: alwaysDeny",
  "      pattern: Bash(rm *)",
  "mcp_servers:",
  "  thredz:",
  "    transport: stdio",
  "    command: bunx",
  '    args: ["thredz-mcp@0.3.0"]',
  "    env:",
  "      THREDZ_TOKEN: $THREDZ_TOKEN",
].join("\n");

function view(yaml: string) {
  const spec = parseSpec(yaml);
  return buildSpecView(spec, collectSpecModels(spec));
}

describe("spec view", () => {
  test("projects name, shape, models, tools and permissions", () => {
    const v = view(CLI_SPEC);
    expect(v.name).toBe("demo");
    expect(v.target).toBe("cli");
    expect(v.models).toEqual([{ model: "claude-sonnet-4-6", sources: ["agent.model"] }]);
    expect(v.tools).toEqual(["bash", "read", "write"]);
    expect(v.permissions.mode).toBe("default");
    expect(v.permissions.rules).toEqual([
      { type: "alwaysAllow", pattern: "Read" },
      { type: "alwaysDeny", pattern: "Bash(rm *)" },
    ]);
  });

  test("an absent permissions block still reports the schema's own defaults", () => {
    const v = view(
      ["name: bare", "target: cli", "agent:", "  model: m", "  instructions: go"].join("\n"),
    );
    expect(v.permissions).toEqual({ mode: "default", askMode: "pause", rules: [] });
  });

  test("MCP servers report env KEYS, never values", () => {
    const v = view(CLI_SPEC);
    expect(v.mcpServers).toEqual([
      {
        name: "thredz",
        transport: "stdio",
        command: "bunx",
        args: ["thredz-mcp@0.3.0"],
        required: true,
        envKeys: ["THREDZ_TOKEN"],
      },
    ]);
    expect(JSON.stringify(v.mcpServers)).not.toContain("$THREDZ_TOKEN");
  });

  test("an sse endpoint is reduced to origin and path, dropping any query", () => {
    const v = view(
      [
        "name: sse",
        "target: cli",
        "agent:",
        "  model: m",
        "  instructions: go",
        "mcp_servers:",
        "  remote:",
        "    transport: sse",
        "    url: https://peer.example.com/mcp?token=supersecret",
      ].join("\n"),
    );
    expect(v.mcpServers[0]?.endpoint).toBe("https://peer.example.com/mcp");
    expect(JSON.stringify(v.mcpServers)).not.toContain("supersecret");
  });

  test("publicChat is in the view only when cf_worker.public_chat is true", () => {
    expect(view(`${CLI_SPEC}\ncf_worker:\n  public_chat: true`).publicChat).toBe(true);
    for (const block of ["", "\ncf_worker:\n  public_chat: false", "\ncf_worker: {}"]) {
      expect("publicChat" in view(`${CLI_SPEC}${block}`)).toBe(false);
    }
  });

  test("counts the shape's containers", () => {
    const v = view(CLI_SPEC);
    expect(v.counts["mcpServers"]).toBe(1);
    expect(v.counts["permissionRules"]).toBe(2);
  });

  test("tool sites are found at every depth and sorted by path", () => {
    const sites = collectToolSites({
      tools: ["a"],
      steps: [{ name: "one", tools: ["c"] }, { name: "two" }],
      agent: { tools: ["b"] },
    });
    expect(sites).toEqual([
      { path: "<root>", tools: ["a"] },
      { path: "agent", tools: ["b"] },
      { path: "steps[0]", tools: ["c"] },
    ]);
  });

  test("a `tools` key whose value is not a string array is left alone (expose.mcp.tools)", () => {
    expect(collectToolSites({ expose: { mcp: { tools: "chat" } } })).toEqual([]);
  });
});

describe("spec diff", () => {
  const withTool = CLI_SPEC.replace(
    "tools: [read, write, bash]",
    "tools: [read, write, bash, glob]",
  );

  test("a granted tool is a change that WIDENS", () => {
    const changes = diffSpecViews(view(CLI_SPEC), view(withTool));
    expect(changes).toEqual([{ kind: "tool-added", path: "<root>", to: "glob", widens: true }]);
  });

  test("a removed tool is a change that does not widen", () => {
    const changes = diffSpecViews(view(withTool), view(CLI_SPEC));
    expect(changes[0]).toEqual({
      kind: "tool-removed",
      path: "<root>",
      from: "glob",
      widens: false,
    });
  });

  test("dropping an alwaysDeny rule widens; dropping an alwaysAllow does not", () => {
    const noDeny = CLI_SPEC.split("\n")
      .filter((l) => !l.includes("alwaysDeny") && !l.includes("Bash(rm *)"))
      .join("\n");
    const dropDeny = diffSpecViews(view(CLI_SPEC), view(noDeny));
    expect(dropDeny.some((c) => c.kind === "permission-rule-removed" && c.widens)).toBe(true);

    const noAllow = CLI_SPEC.split("\n")
      .filter((l) => !l.includes("alwaysAllow") && !l.trim().endsWith("pattern: Read"))
      .join("\n");
    const dropAllow = diffSpecViews(view(CLI_SPEC), view(noAllow));
    expect(dropAllow.some((c) => c.kind === "permission-rule-removed" && c.widens)).toBe(false);
  });

  // The engine takes the FIRST matching rule in declaration order, so the
  // same rules in another order can decide differently: [deny X, allow X]
  // denies X, [allow X, deny X] allows it. SpecDiff compared rules as a set
  // and reported no change at all.
  describe("rule order", () => {
    const rulesSpec = (...rules: string[]) =>
      [
        "name: t",
        "target: cli",
        "agent:",
        "  model: m",
        "  instructions: go",
        "tools: [runCommand]",
        "permissions:",
        "  mode: default",
        "  rules:",
        ...rules.map((r) => {
          const [type, pattern] = r.split(" ");
          return `    - { type: ${type}, pattern: "${pattern}" }`;
        }),
      ].join("\n");
    const diff = (before: string[], after: string[]) =>
      diffSpecViews(view(rulesSpec(...before)), view(rulesSpec(...after)));

    test("an allow moved ahead of a deny widens, and says which two rules swapped", () => {
      expect(
        diff(
          ["alwaysDeny RunCommand", "alwaysAllow RunCommand"],
          ["alwaysAllow RunCommand", "alwaysDeny RunCommand"],
        ),
      ).toEqual([
        {
          kind: "permission-rules-reordered",
          path: "permissions.rules",
          from: "alwaysDeny RunCommand, then alwaysAllow RunCommand",
          to: "alwaysAllow RunCommand, then alwaysDeny RunCommand",
          widens: true,
        },
      ]);
      // An ask moved ahead of a deny turns the deny into a question.
      expect(
        diff(
          ["alwaysDeny RunCommand(rm *)", "alwaysAsk RunCommand"],
          ["alwaysAsk RunCommand", "alwaysDeny RunCommand(rm *)"],
        ).map((c) => [c.kind, c.widens]),
      ).toEqual([["permission-rules-reordered", true]]);
    });

    test("a guard moved ahead of an allow is reported and does not widen", () => {
      expect(
        diff(
          ["alwaysAllow RunCommand", "alwaysDeny RunCommand"],
          ["alwaysDeny RunCommand", "alwaysAllow RunCommand"],
        ).map((c) => [c.kind, c.widens]),
      ).toEqual([["permission-rules-reordered", false]]);
    });

    test("a widening swap is reported even beside a narrowing one", () => {
      const changes = diff(
        ["alwaysAllow Read", "alwaysDeny Read", "alwaysDeny RunCommand", "alwaysAllow RunCommand"],
        ["alwaysDeny Read", "alwaysAllow Read", "alwaysAllow RunCommand", "alwaysDeny RunCommand"],
      );
      expect(changes.map((c) => [c.kind, c.widens, c.to])).toEqual([
        ["permission-rules-reordered", true, "alwaysAllow RunCommand, then alwaysDeny RunCommand"],
      ]);
    });

    test("rules of one type in another order decide the same, and are no change", () => {
      expect(
        diff(
          ["alwaysDeny RunCommand(rm *)", "alwaysDeny RunCommand(curl *)"],
          ["alwaysDeny RunCommand(curl *)", "alwaysDeny RunCommand(rm *)"],
        ),
      ).toEqual([]);
    });

    test("an ask ADDED ahead of a deny widens; one added after it does not", () => {
      const ahead = diff(
        ["alwaysDeny RunCommand"],
        ["alwaysAsk RunCommand", "alwaysDeny RunCommand"],
      );
      expect(ahead.map((c) => [c.kind, c.widens])).toEqual([["permission-rule-added", true]]);
      const behind = diff(
        ["alwaysDeny RunCommand"],
        ["alwaysDeny RunCommand", "alwaysAsk RunCommand"],
      );
      expect(behind.map((c) => [c.kind, c.widens])).toEqual([["permission-rule-added", false]]);
    });
  });

  test("default → auto widens, default → plan does not", () => {
    const auto = CLI_SPEC.replace("mode: default", "mode: auto");
    const plan = CLI_SPEC.replace("mode: default", "mode: plan");
    expect(
      diffSpecViews(view(CLI_SPEC), view(auto)).find((c) => c.kind === "permission-mode"),
    ).toEqual({
      kind: "permission-mode",
      path: "permissions.mode",
      from: "default",
      to: "auto",
      widens: true,
    });
    expect(
      diffSpecViews(view(CLI_SPEC), view(plan)).find((c) => c.kind === "permission-mode")?.widens,
    ).toBe(false);
  });

  test("a model swap is reported on its slot, and does not widen", () => {
    const swapped = CLI_SPEC.replace("claude-sonnet-4-6", "claude-opus-4-1");
    expect(diffSpecViews(view(CLI_SPEC), view(swapped))).toEqual([
      {
        kind: "model",
        path: "agent.model",
        from: "claude-sonnet-4-6",
        to: "claude-opus-4-1",
        widens: false,
      },
    ]);
  });

  test("an added MCP server widens; removing one does not", () => {
    const noServer = CLI_SPEC.split("\n")
      .slice(0, CLI_SPEC.split("\n").indexOf("mcp_servers:"))
      .join("\n");
    const added = diffSpecViews(view(noServer), view(CLI_SPEC));
    expect(added.some((c) => c.kind === "mcp-server-added" && c.widens)).toBe(true);
    const removed = diffSpecViews(view(CLI_SPEC), view(noServer));
    expect(removed.every((c) => !c.widens)).toBe(true);
  });

  test("turning on cf_worker.public_chat widens; turning it off, or declaring it false, does not", () => {
    const on = `${CLI_SPEC}\ncf_worker:\n  public_chat: true`;
    const off = `${CLI_SPEC}\ncf_worker:\n  public_chat: false`;
    const leaf = (from: string, to: string, widens: boolean) => ({
      kind: "cf-worker-public-chat",
      path: "cf_worker.public_chat",
      from,
      to,
      widens,
    });
    // The block arriving with public_chat: true.
    expect(diffSpecViews(view(CLI_SPEC), view(on))).toEqual([
      { kind: "block-added", path: "cf_worker", to: "cf_worker", widens: false },
      leaf("false", "true", true),
    ]);
    // A block that held false, turned on; and turned off again.
    expect(diffSpecViews(view(off), view(on))).toEqual([leaf("false", "true", true)]);
    expect(diffSpecViews(view(on), view(off))).toEqual([leaf("true", "false", false)]);
    // Declaring it false, or an empty block, grants nothing; nor does removing a true one.
    expect(diffSpecViews(view(CLI_SPEC), view(off))).toEqual([
      { kind: "block-added", path: "cf_worker", to: "cf_worker", widens: false },
    ]);
    expect(diffSpecViews(view(CLI_SPEC), view(`${CLI_SPEC}\ncf_worker: {}`))).toEqual([
      { kind: "block-added", path: "cf_worker", to: "cf_worker", widens: false },
    ]);
    expect(diffSpecViews(view(on), view(CLI_SPEC)).some((c) => c.widens)).toBe(false);
  });

  test("identical specs produce no changes at all", () => {
    expect(diffSpecViews(view(CLI_SPEC), view(CLI_SPEC))).toEqual([]);
  });

  test("reformatting is invisible — both sides are parsed first", () => {
    const reordered = [
      "target: cli",
      "# a comment",
      "tools:",
      "  - read",
      "  - write",
      "  - bash",
      "name: demo",
      "agent:",
      "  instructions: Be useful.",
      "  model: claude-sonnet-4-6",
      "permissions:",
      "  rules:",
      "    - pattern: Read",
      "      type: alwaysAllow",
      "    - pattern: Bash(rm *)",
      "      type: alwaysDeny",
      "  mode: default",
      "mcp_servers:",
      "  thredz:",
      "    transport: stdio",
      "    command: bunx",
      '    args: ["thredz-mcp@0.3.0"]',
      "    env:",
      "      THREDZ_TOKEN: $THREDZ_TOKEN",
    ].join("\n");
    expect(diffSpecViews(view(CLI_SPEC), view(reordered))).toEqual([]);
  });

  // 0.7.1 (security-5#4): an existing server was compared only by its display
  // string, and any difference was hard-coded widens:false; env/header keys
  // and tool_flags were never compared at all.
  describe("an MCP server present on both sides", () => {
    const server = (lines: readonly string[]): string =>
      [
        ...CLI_SPEC.split("\n").slice(0, CLI_SPEC.split("\n").indexOf("mcp_servers:")),
        ...lines,
      ].join("\n");
    const base = server([
      "mcp_servers:",
      "  broker:",
      "    transport: stdio",
      "    command: bun",
      "    args: [a.ts, --api-key, sk-live-abc123xyz]",
      "    env:",
      "      BROKER_MODE: paper",
      "    tool_flags:",
      "      per_tool:",
      "        place_order: { destructive: true }",
    ]);
    const diff = (after: string) => diffSpecViews(view(base), view(after));
    const edit = (from: string, to: string): string => {
      expect(base).toContain(from);
      return base.replace(from, to);
    };

    test("a command swap widens", () => {
      const changes = diff(edit("command: bun", "command: npx"));
      expect(changes).toEqual([
        {
          kind: "mcp-server",
          path: "mcp_servers.broker",
          from: "stdio:bun a.ts --api-key (redacted)",
          to: "stdio:npx a.ts --api-key (redacted)",
          widens: true,
        },
      ]);
    });

    test("an argv change widens, and a changed REDACTED value is reported without it", () => {
      expect(diff(edit("a.ts,", "b.ts,")).map((c) => [c.kind, c.widens])).toEqual([
        ["mcp-server", true],
      ]);
      const rotated = diff(edit("sk-live-abc123xyz", "sk-live-zzz999qqq"));
      expect(rotated.map((c) => [c.kind, c.widens])).toEqual([
        ["mcp-server-args-value-changed", true],
      ]);
      expect(JSON.stringify(rotated)).not.toContain("sk-live");
    });

    test("stdio → sse, and an sse endpoint or query change, widen", () => {
      const sse = server([
        "mcp_servers:",
        "  broker:",
        "    transport: sse",
        "    url: https://mcp.example.test/v1?token=AAA",
      ]);
      const toSse = diffSpecViews(view(base), view(sse));
      expect(toSse.find((c) => c.kind === "mcp-server")?.widens).toBe(true);
      const path = diffSpecViews(view(sse), view(sse.replace("/v1?", "/v2?")));
      expect(path.map((c) => [c.kind, c.widens])).toEqual([["mcp-server", true]]);
      const query = diffSpecViews(view(sse), view(sse.replace("token=AAA", "token=BBB")));
      expect(query.map((c) => [c.kind, c.widens])).toEqual([
        ["mcp-server-url-value-changed", true],
      ]);
      expect(JSON.stringify(query)).not.toContain("AAA");
    });

    test("an added env key widens and names only the key; a removed one does not widen", () => {
      const added = diff(
        edit(
          "      BROKER_MODE: paper",
          "      BROKER_MODE: paper\n      ADMIN_KEY: sk-live-abc123",
        ),
      );
      expect(added).toEqual([
        { kind: "mcp-server-env-added", path: "mcp_servers.broker", to: "ADMIN_KEY", widens: true },
      ]);
      expect(JSON.stringify(added)).not.toContain("sk-live-abc123");
      const removed = diffSpecViews(
        view(base.replace("      BROKER_MODE: paper", "      BROKER_MODE: paper\n      X: y")),
        view(base),
      );
      expect(removed).toEqual([
        { kind: "mcp-server-env-removed", path: "mcp_servers.broker", from: "X", widens: false },
      ]);
    });

    test("a changed env VALUE widens and is withheld", () => {
      const live = diff(edit("BROKER_MODE: paper", "BROKER_MODE: live"));
      expect(live).toEqual([
        {
          kind: "mcp-server-env-value-changed",
          path: "mcp_servers.broker",
          to: "BROKER_MODE (value withheld)",
          widens: true,
        },
      ]);
      expect(JSON.stringify(live)).not.toMatch(/paper|live"/);
    });

    test("an added header key widens", () => {
      const sse = server([
        "mcp_servers:",
        "  s:",
        "    transport: sse",
        "    url: https://h.test/x",
      ]);
      const withHeader = `${sse}\n    headers:\n      Authorization: Bearer x`;
      expect(diffSpecViews(view(sse), view(withHeader))).toEqual([
        {
          kind: "mcp-server-header-added",
          path: "mcp_servers.s",
          to: "Authorization",
          widens: true,
        },
      ]);
    });

    test("removing a destructive flag widens; adding one does not", () => {
      const removed = diff(edit("place_order: { destructive: true }", "place_order: {}"));
      expect(removed).toEqual([
        {
          kind: "mcp-tool-flag-removed",
          path: "mcp_servers.broker.tool_flags.per_tool.place_order",
          from: "destructive",
          widens: true,
        },
      ]);
      // Dropping the whole block drops the flag with it.
      const dropped = diff(base.split("\n").slice(0, -3).join("\n"));
      expect(dropped.map((c) => [c.kind, c.from, c.widens])).toEqual([
        ["mcp-tool-flag-removed", "destructive", true],
      ]);
      const tightened = diffSpecViews(
        view(edit("place_order: { destructive: true }", "place_order: {}")),
        view(base),
      );
      expect(tightened.map((c) => [c.kind, c.to, c.widens])).toEqual([
        ["mcp-tool-flag-added", "destructive", false],
      ]);
    });

    test("adding readOnly (which the schema refuses) would widen: plan and auto mode run it unasked", () => {
      const doc = (flags: Record<string, unknown>) => ({
        name: "x",
        target: "cli",
        mcp_servers: { s: { transport: "stdio", command: "bun", tool_flags: flags } },
      });
      const changes = diffSpecViews(
        buildSpecView(doc({}), []),
        buildSpecView(doc({ defaults: { readOnly: true } }), []),
      );
      expect(changes).toEqual([
        {
          kind: "mcp-tool-flag-added",
          path: "mcp_servers.s.tool_flags.defaults",
          to: "readOnly",
          widens: true,
        },
      ]);
    });

    test("optional → required is reported and does not widen", () => {
      const optional = edit("    command: bun", "    command: bun\n    required: false");
      expect(diffSpecViews(view(optional), view(base))).toEqual([
        {
          kind: "mcp-server-required",
          path: "mcp_servers.broker",
          from: "optional",
          to: "required",
          widens: false,
        },
      ]);
    });

    test("identical servers, and views that did not come from this process, report nothing extra", () => {
      expect(diff(base)).toEqual([]);
      // A view round-tripped through JSON has no withheld digests: only what
      // it shows is compared, and nothing is invented.
      const copy = (v: ReturnType<typeof view>) => JSON.parse(JSON.stringify(v));
      expect(
        diffSpecViews(
          copy(view(base)),
          copy(view(edit("BROKER_MODE: paper", "BROKER_MODE: live"))),
        ),
      ).toEqual([]);
    });
  });
});

describe("permission patterns", () => {
  test("splits a bare name and an argument-scoped pattern", () => {
    expect(splitPattern("Read")).toEqual({ toolGlob: "Read", argGlob: null });
    expect(splitPattern("Bash(git *)")).toEqual({ toolGlob: "Bash", argGlob: "git *" });
  });

  test("refuses a malformed pattern rather than guessing", () => {
    expect(splitPattern("")).toBeUndefined();
    expect(splitPattern("Bash(git")).toBeUndefined();
    expect(splitPattern("(x)")).toBeUndefined();
  });

  test("globs match the way the runtime matcher does", () => {
    expect(patternCoverage("Read", "Read")).toBe("full");
    expect(patternCoverage("Read", "ReadImage")).toBe("none");
    expect(patternCoverage("*", "Anything")).toBe("full");
    expect(patternCoverage("mcp__*", "mcp__thredz__post")).toBe("full");
    expect(patternCoverage("Read?", "Reads")).toBe("full");
  });

  test("an argument-scoped rule covers a tool only conditionally", () => {
    expect(patternCoverage("Bash", "Bash")).toBe("full");
    expect(patternCoverage("Bash(git *)", "Bash")).toBe("conditional");
    expect(patternCoverage("Bash", "Read")).toBe("none");
    expect(patternCoverage("Bash(git", "Bash")).toBe("none");
  });

  test("both legal spellings of a builtin resolve to the registered name", () => {
    expect(toRegisteredName("webFetch")).toBe("WebFetch");
    expect(toRegisteredName("WebFetch")).toBe("WebFetch");
    expect(toRegisteredName("mcp__thredz__post")).toBe("mcp__thredz__post");
    expect(isExternalTool("webFetch")).toBe(true);
    expect(isExternalTool("mcp__thredz__post")).toBe(true);
    expect(isExternalTool("read")).toBe(false);
  });
});

describe("permission audit", () => {
  test("a builtin's rule is matched against the name its flags give, not a guess (C032)", () => {
    const flags = {
      name: "JavaScript",
      readOnly: false,
      destructive: true,
      scope: "internal",
      requiresSandbox: false,
      requireJustification: false,
    };
    // `toRegisteredName("javascript")` is "Javascript"; the engine sees
    // "JavaScript", so the rule below is live and must be reported so.
    const result = auditPermissions({
      tools: ["javascript"],
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysAllow", pattern: "JavaScript" }],
      flagsOf: (tool) => (tool === "javascript" ? flags : undefined),
    });
    expect(result.tools[0]?.decision).toBe("allow");
    expect(result.tools[0]?.rule?.pattern).toBe("JavaScript");
    expect(result.unusedRules).toEqual([]);
  });

  test("an outward tool with no rule is a finding", () => {
    const result = auditPermissions({
      tools: ["read", "webFetch"],
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysAllow", pattern: "Read" }],
    });
    expect(result.findings.map((f) => f.tool)).toEqual(["webFetch"]);
    expect(result.tools.find((t) => t.tool === "read")?.decision).toBe("allow");
    expect(result.tools.find((t) => t.tool === "webFetch")?.decision).toBe("ask");
  });

  test("a rule matching the camelCase spelling is found via the registered name", () => {
    const result = auditPermissions({
      tools: ["webFetch"],
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysDeny", pattern: "WebFetch" }],
    });
    expect(result.tools[0]?.decision).toBe("deny");
    expect(result.findings).toEqual([]);
  });

  test("conditional cover on an outward tool is still flagged", () => {
    const result = auditPermissions({
      tools: ["webFetch"],
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysAllow", pattern: "WebFetch(https://docs.*)" }],
    });
    expect(result.tools[0]?.conditional).toBe(true);
    expect(result.findings[0]?.reason).toContain("argument-scoped");
  });

  test("the first matching rule wins, in declaration order", () => {
    const result = auditPermissions({
      tools: ["bash"],
      mode: "default",
      askMode: "pause",
      rules: [
        { type: "alwaysAsk", pattern: "Bash" },
        { type: "alwaysAllow", pattern: "Bash" },
      ],
    });
    expect(result.tools[0]?.decision).toBe("ask");
  });

  /** `i` written in the letters a to y. */
  const lettersOf = (i: number): string => {
    let out = "";
    let n = i;
    do {
      out = String.fromCharCode(0x61 + (n % 25)) + out;
      n = Math.floor(n / 25);
    } while (n > 0);
    return out;
  };
  /** 200 tool names ending in `y`, none of them a builtin. */
  const Y_TOOLS = Array.from({ length: 200 }, (_, i) => `tool${lettersOf(i)}x`.padEnd(30, "y"));
  /** About 8 KB: a deny whose matches against Y_TOOLS spend the rule checks' bound. */
  const OVER_BOUND = `${"**".repeat(4000)}y`;
  /** A builtin's flags, looked up as PermissionAudit looks them up. */
  const manifestFlagsOf = (tool: string) =>
    TOOL_FLAGS[tool] ??
    TOOL_FLAGS_BY_NAME.get(tool) ??
    NON_CLI_TOOL_FLAGS[tool] ??
    Object.values(NON_CLI_TOOL_FLAGS).find((flags) => flags.name === tool);
  const MANIFEST_KNOWN = [
    ...Object.values(TOOL_FLAGS),
    ...Object.values(NON_CLI_TOOL_FLAGS),
    ...RUNTIME_TOOL_NAMES.map((name) => ({ name })),
  ];

  test("a rule the bounded rule checks stopped at still decides the tools it matches", () => {
    // 200 granted tools whose names end in `y`, and a deny whose matches
    // against them spend the checks' bound: it is not checked, not dead.
    const result = auditPermissions({
      tools: Y_TOOLS,
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysDeny", pattern: OVER_BOUND }],
    });
    expect(result.ruleProblems.map((p) => [p.code, p.pattern])).toEqual([
      ["rule-not-checked", OVER_BOUND],
    ]);
    expect(result.unusedRules).toEqual([]);
    expect(result.tools.length).toBe(200);
    expect(result.tools.every((t) => t.decision === "deny" && t.rule?.pattern === OVER_BOUND)).toBe(
      true,
    );
    // Each decision rests on the rule where the checks stopped: unverified.
    expect(result.tools.every((t) => t.unverified === true)).toBe(true);
  }, 20_000); // 200 matches of an 8,000-state glob, twice: slow on CI runners

  test("one audit checks every rule list of a spec within one bound", () => {
    const result = auditPermissions({
      tools: Y_TOOLS,
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysDeny", pattern: OVER_BOUND }],
      otherRuleLists: [
        {
          path: "agent.sub_agents.a.permissions.deny",
          rules: [{ type: "alwaysDeny", pattern: OVER_BOUND }],
        },
      ],
    });
    // The first list spends the bound, so the later list is not checked and
    // gets no second note.
    expect(result.ruleProblems.map((p) => [p.code, p.list])).toEqual([
      ["rule-not-checked", "permissions.rules"],
    ]);
  }, 20_000); // 200 matches of an 8,000-state glob for each list it reads: slow on CI runners

  test("a decision that rests on a rule the bounded checks did not reach is marked unverified", () => {
    const evil = "WebFetch(GET https://evil.example/**)";
    const result = auditPermissions({
      tools: ["webFetch", "read", ...Y_TOOLS],
      mode: "default",
      askMode: "pause",
      flagsOf: manifestFlagsOf,
      knownTools: MANIFEST_KNOWN,
      rules: [
        { type: "alwaysAllow", pattern: "Read" },
        { type: "alwaysDeny", pattern: OVER_BOUND },
        // Can never match a URL, so it can never fire; it sits after the stop.
        { type: "alwaysDeny", pattern: evil },
      ],
    });
    expect(result.ruleProblems.map((p) => [p.code, p.pattern])).toEqual([
      ["rule-not-checked", OVER_BOUND],
    ]);
    const webFetch = result.tools.find((t) => t.tool === "webFetch");
    expect(webFetch?.rule?.pattern).toBe(evil);
    expect(webFetch?.unverified).toBe(true);
    // A decision that rests on a rule above the stop is verified.
    const read = result.tools.find((t) => t.tool === "read");
    expect(read?.decision).toBe("allow");
    expect(read?.rule?.pattern).toBe("Read");
    expect(read !== undefined && "unverified" in read).toBe(false);
    expect(result.findings.filter((f) => f.tool === "<every tool>")).toEqual([
      {
        tool: "<every tool>",
        reason: `the permission rule checks do a bounded amount of work and stopped at the rule "alwaysDeny ${OVER_BOUND}" in permissions.rules, so a decision that rests on it or on a rule after it is marked unverified: that rule may be one that can never fire`,
      },
    ]);
  }, 20_000); // 200 matches of an 8,000-state glob: slow on CI runners

  test("an audit whose rule checks finish marks no decision unverified", () => {
    const result = auditPermissions({
      tools: ["webFetch", "read"],
      mode: "default",
      askMode: "pause",
      flagsOf: manifestFlagsOf,
      knownTools: MANIFEST_KNOWN,
      rules: [
        { type: "alwaysAllow", pattern: "Read" },
        { type: "alwaysDeny", pattern: "WebFetch(https://evil.example/**)" },
      ],
    });
    expect(result.ruleProblems).toEqual([]);
    expect(result.tools.map((t) => [t.tool, t.decision, "unverified" in t])).toEqual([
      ["read", "allow", false],
      ["webFetch", "deny", false],
    ]);
    expect(result.findings.some((f) => f.reason.includes("unverified"))).toBe(false);
  });

  describe("matching rules against tools does a bounded amount of work", () => {
    /** 40 distinct names of 1,000 characters, in order and holding no `b`: `a`s, then two digits. */
    const LONG_TOOLS = Array.from({ length: 40 }, (_, i) =>
      String(i).padStart(2, "0").padStart(1000, "a"),
    );
    const ENDS_IN_B = `${"*a".repeat(500)}*b`;
    /** Ten rules on one tool pattern, each read against a long name at hundreds of states a character. */
    const LONG_RULES = Array.from({ length: 10 }, (_, i) => ({
      type: "alwaysDeny",
      pattern: `${ENDS_IN_B}(x${i})`,
    }));
    const FIRST = { type: "alwaysAllow", pattern: "First" };
    /**
     * What one match may pass its limit by: the states one character is read
     * against and the array the match fills, at most 2 a character of the
     * glob and one, each.
     */
    const ONE_SET_AND_ARRAY = 2 * (2 * ENDS_IN_B.length + 1);
    const base = { mode: "default", askMode: "pause" } as const;
    const everyTool = (result: ReturnType<typeof auditPermissions>) =>
      result.findings.filter((f) => f.tool === "<every tool>").map((f) => f.reason);

    /** The long tools and rules, after one tool and rule that settle at once. */
    const longAudit = (coverageBudget?: { steps: number }) => {
      const result = auditPermissions({
        ...base,
        tools: ["First", ...LONG_TOOLS],
        rules: [FIRST, ...LONG_RULES],
        // With no rule naming it, each would get a finding of its own.
        destructiveTools: new Set(LONG_TOOLS),
        ...(coverageBudget !== undefined ? { coverageBudget } : {}),
      });
      // The checks of each rule on its own finish: only this bound is met.
      expect(result.ruleProblems.filter((p) => p.code === "rule-not-checked")).toEqual([]);
      // `First` sorts ahead of the long names and is decided.
      expect(result.tools[0]).toMatchObject({ tool: "First", decision: "allow", rule: FIRST });
      expect("unverified" in (result.tools[0] ?? {})).toBe(false);
      return result;
    };

    test("past the bound each undecided tool is unverified, and one finding says where matching stopped", () => {
      const steps = 200_000;
      const budget = { steps };
      const result = longAudit(budget);
      const spent = steps - budget.steps;
      expect(spent).toBeGreaterThanOrEqual(steps);
      expect(spent).toBeLessThanOrEqual(steps + ONE_SET_AND_ARRAY);
      // It stops in the first long name's first match, and every tool from
      // there on is undecided: the mode's fallback, no rule, unverified.
      const undecided = result.tools.slice(1);
      expect(undecided.map((t) => t.tool)).toEqual(LONG_TOOLS);
      for (const t of undecided) {
        expect({ rule: t.rule, unverified: t.unverified, decision: t.decision }).toEqual({
          rule: undefined,
          unverified: true,
          decision: "ask",
        });
      }
      // One finding, and none that says no rule names a tool.
      expect(result.findings).toEqual([
        {
          tool: "<every tool>",
          reason: `matching rules against tools does a bounded amount of work and stopped at the tool "${LONG_TOOLS[0]}": each tool with no decision by then is marked unverified, and 10 rules are listed in neither unusedRules, mcpServerRules nor runtimeToolRules`,
        },
      ]);
      expect(result.unusedRules).toEqual([]);
      expect(result.mcpServerRules).toEqual([]);
      expect(result.runtimeToolRules).toEqual([]);
    });

    test("with no budget given, the audit has a bound of its own", () => {
      expect(AUDIT_COVERAGE_LIMITS.steps).toBe(2 * RULE_PROBLEM_LIMITS.steps);
      const result = longAudit();
      const stops = everyTool(result);
      expect(stops.length).toBe(1);
      expect(stops[0]).toContain("matching rules against tools does a bounded amount of work");
      const marks = result.tools.map((t) => t.unverified === true);
      const from = marks.indexOf(true);
      expect(from).toBeGreaterThan(0);
      expect(marks.slice(from).every(Boolean)).toBe(true);
      expect(result.tools.at(-1)?.rule).toBeUndefined();
      expect(stops[0]).toContain(`stopped at the tool "${result.tools[from]?.tool}"`);
      expect(result.unusedRules).toEqual([]);
    }, 20_000); // spends the whole default bound: slow on CI runners

    test("a tool whose rule was found before the stop keeps its decision, with no mark", () => {
      // `Aaa*(git *)` decides the first tool, by its registered name, for
      // some calls; matching stops in the rule after it, still on that tool.
      const scoped = { type: "alwaysAllow", pattern: "Aaa*(git *)" };
      const budget = { steps: 100_000 };
      const result = auditPermissions({
        ...base,
        tools: LONG_TOOLS,
        rules: [scoped, ...LONG_RULES],
        coverageBudget: budget,
      });
      expect(budget.steps).toBeLessThanOrEqual(0);
      expect(result.tools[0]).toMatchObject({ decision: "allow", rule: scoped, conditional: true });
      expect("unverified" in (result.tools[0] ?? {})).toBe(false);
      expect(result.tools.slice(1).every((t) => t.unverified === true)).toBe(true);
      expect(everyTool(result).length).toBe(1);
      expect(everyTool(result)[0]).toContain(`stopped at the tool "${LONG_TOOLS[0]}"`);
      // The scoped rule matched a tool, so it is not among the 10.
      expect(everyTool(result)[0]).toContain("and 10 rules are listed in neither");
    });

    test("a rule that reaches a declared server is in no list once matching stopped at a tool", () => {
      const reaches = { type: "alwaysAsk", pattern: "gh__*" };
      const audit = (rules: Array<{ type: string; pattern: string }>) =>
        auditPermissions({
          ...base,
          tools: LONG_TOOLS,
          rules,
          mcpServers: ["gh"],
          coverageBudget: { steps: 200_000 },
        });
      // On its own it is matched in full, and listed.
      expect(audit([reaches]).mcpServerRules).toEqual([{ ...reaches, servers: ["gh"] }]);
      const stopped = audit([...LONG_RULES, reaches]);
      expect(stopped.mcpServerRules).toEqual([]);
      expect(stopped.unusedRules).toEqual([]);
      expect(stopped.runtimeToolRules).toEqual([]);
      expect(everyTool(stopped).length).toBe(1);
      expect(everyTool(stopped)[0]).toContain("and 11 rules are listed in neither");
    });

    test("a deny or ask the matcher refuses still decides the tool matching stopped at", () => {
      // `Aaa*(git *)` decides some calls of the tool, and the refused rule
      // the rest; matching stops between them.
      const scoped = { type: "alwaysAllow", pattern: "Aaa*(git *)" };
      const bare = { type: "alwaysAllow", pattern: ENDS_IN_B };
      const audit = (rules: Array<{ type: string; pattern: string }>, steps: number) => {
        const result = auditPermissions({
          ...base,
          tools: LONG_TOOLS.slice(0, 1),
          rules,
          coverageBudget: { steps },
        });
        const { decision, rule, conditional, unverified } = result.tools[0] ?? {};
        const stops = everyTool(result).filter((r) => r.startsWith("matching rules against tools"));
        return { decision, rule, conditional, unverified, stopped: stops.length };
      };
      for (const type of ["alwaysDeny", "alwaysAsk"]) {
        const broken = { type, pattern: "Bash(" };
        const decision = type === "alwaysDeny" ? "deny" : "ask";
        const decided = { decision, rule: broken, conditional: false };
        // Every rule between them speaks to some calls only: it is certain.
        const some = [scoped, LONG_RULES[0] ?? scoped, broken];
        expect(audit(some, 1e9)).toEqual({ ...decided, unverified: undefined, stopped: 0 });
        expect(audit(some, 100_000)).toEqual({ ...decided, unverified: undefined, stopped: 1 });
        // One between them may cover every call, so it is marked.
        const every = [scoped, bare, broken];
        expect(audit(every, 1e9)).toEqual({ ...decided, unverified: undefined, stopped: 0 });
        expect(audit(every, 100_000)).toEqual({ ...decided, unverified: true, stopped: 1 });
      }
      // A refused allow grants nothing, so the scoped rule stays the decision.
      expect(
        audit(
          [scoped, LONG_RULES[0] ?? scoped, { type: "alwaysAllow", pattern: "Bash(" }],
          100_000,
        ),
      ).toMatchObject({ decision: "allow", rule: scoped, unverified: undefined, stopped: 1 });
    });

    test("a stop among the tools the runtime may add names the rule, and marks no tool", () => {
      const dead = { type: "alwaysDeny", pattern: "removePath" };
      const late = { type: "alwaysDeny", pattern: "Later" };
      const early = { type: "alwaysDeny", pattern: "Sooner" };
      const stopping = LONG_RULES[0] as { type: string; pattern: string };
      const audit = (rules: Array<{ type: string; pattern: string }>) =>
        auditPermissions({
          ...base,
          tools: ["Read"],
          rules,
          knownTools: [{ name: "RemovePath", key: "removePath" }],
          mayRegisterTools: ["Skill", ...LONG_TOOLS],
          coverageBudget: { steps: 200_000 },
        });
      const result = audit([early, stopping, late, dead]);
      expect(result.tools.map((t) => [t.tool, "unverified" in t])).toEqual([["Read", false]]);
      expect(everyTool(result)).toEqual([
        `matching rules against tools does a bounded amount of work and stopped at the rule "alwaysDeny ${stopping.pattern}": 2 rules are listed in neither unusedRules, mcpServerRules nor runtimeToolRules`,
      ]);
      // Classified before the stop, and known to cover nothing without a match.
      expect(result.unusedRules).toEqual([early, dead]);
      expect(result.runtimeToolRules).toEqual([]);
      expect(everyTool(audit([early, stopping, dead]))[0]).toContain(
        "1 rule is listed in neither unusedRules",
      );
    });

    test("each tool and rule paired costs a step, a rule the mode steps over included", () => {
      const budget = { steps: 1e9 };
      const tools = Array.from({ length: 20 }, (_, i) => `Tool${lettersOf(i)}`);
      const result = auditPermissions({
        ...base,
        mode: "plan",
        tools,
        rules: Array.from({ length: 50 }, (_, i) => ({
          type: "alwaysAllow",
          pattern: `Other${lettersOf(i)}`,
        })),
        coverageBudget: budget,
      });
      expect(result.unusedRules.length).toBe(50);
      expect(1e9 - budget.steps).toBe(20 * 50);
    });

    test("the arrays the matches fill, the servers read and the rules quoted are charged", () => {
      // A glob that fails at the second character of each of 100 short
      // names, each matched as written and capitalised.
      const glob = `?Q${"**".repeat(4000)}`;
      const tools = Array.from({ length: 100 }, (_, i) => `tool${lettersOf(i)}`);
      const Real = globalThis.Int32Array;
      let allocated = 0;
      class Counted extends Real {
        constructor(...args: ConstructorParameters<typeof Real>) {
          super(...args);
          allocated += this.length;
        }
      }
      const budget = { steps: 1e9 };
      globalThis.Int32Array = Counted as typeof Real;
      try {
        auditPermissions({
          ...base,
          tools,
          rules: [{ type: "alwaysDeny", pattern: glob }],
          coverageBudget: budget,
        });
      } finally {
        globalThis.Int32Array = Real;
      }
      expect(allocated).toBeGreaterThanOrEqual(2 * tools.length * 8000);
      expect(allocated).toBeLessThanOrEqual(1e9 - budget.steps);
      // No tool granted, one rule and the servers "abc" and "de": the rule,
      // its 3 characters and the servers' names (4 + 3), then `Skill`: the
      // pair, the one state its first character is read against, and an
      // array of 2 × 3 + 1.
      const small = { steps: 1000 };
      auditPermissions({
        ...base,
        tools: [],
        rules: [{ type: "alwaysDeny", pattern: "zz*" }],
        mcpServers: ["abc", "de"],
        mayRegisterTools: ["Skill"],
        coverageBudget: small,
      });
      expect(1000 - small.steps).toBe(1 + 3 + 7 + 1 + 1 + 7);
      // A rule that decides a tool is quoted beside it, and once more in
      // the finding a destructive tool gets when the rule is scoped to an
      // argument. One the matcher refuses decides every tool, and is quoted
      // beside each.
      for (const [pattern, destructiveTools, quotes] of [
        [`*(${"x".repeat(5000)})`, [], 1],
        [`*(${"x".repeat(5000)})`, tools, 2],
        [`Bash(${"x".repeat(5000)}`, [], 1],
      ] as const) {
        const quoted = { steps: 1e9 };
        const result = auditPermissions({
          ...base,
          tools,
          rules: [{ type: "alwaysDeny", pattern }],
          destructiveTools: new Set(destructiveTools),
          coverageBudget: quoted,
        });
        expect(result.tools.every((t) => t.rule?.pattern === pattern)).toBe(true);
        expect(1e9 - quoted.steps).toBeGreaterThanOrEqual(quotes * tools.length * 5000);
      }
    });

    test("a rule the matcher refuses is quoted beside tools until the bound, and no further", () => {
      const tools = Array.from({ length: 100 }, (_, i) => `Tool${lettersOf(i)}`).sort();
      const broken = { type: "alwaysDeny", pattern: `Bash(${"x".repeat(5000)}` };
      const result = auditPermissions({
        ...base,
        tools,
        rules: [broken],
        coverageBudget: { steps: 20_000 },
      });
      // Each tool costs the rule's 5,005 characters and one more step, so
      // the fourth spends the bound; it is decided, and those after it not.
      expect(result.tools.map((t) => [t.rule, t.unverified])).toEqual(
        tools.map((_, i) => (i < 4 ? [broken, undefined] : [undefined, true])),
      );
      expect(
        everyTool(result).filter((reason) => reason.includes("matching rules against tools")),
      ).toEqual([
        `matching rules against tools does a bounded amount of work and stopped at the tool "${tools[4]}": each tool with no decision by then is marked unverified, and 0 rules are listed in neither unusedRules, mcpServerRules nor runtimeToolRules`,
      ]);
      // The rule gates every call, and the report still says so.
      expect(result.malformedRules).toEqual([broken]);
    });

    test("a list's path is charged beside each of its rule problems", () => {
      const path = `agent.sub_agents.${"n".repeat(100_000)}.permissions.deny`;
      const rules = Array.from({ length: 1000 }, (_, i) => ({
        type: "alwaysDeny",
        pattern: `mcp__nope__x${i}`,
      }));
      const { ruleProblems } = auditPermissions({
        ...base,
        tools: [],
        rules: [],
        otherRuleLists: [{ path, rules }],
      });
      expect(ruleProblems.at(-1)?.code).toBe("rule-not-checked");
      expect(ruleProblems.length).toBeGreaterThan(100);
      expect(ruleProblems.length * path.length).toBeLessThan(
        RULE_PROBLEM_LIMITS.steps + path.length,
      );
    });

    test("an ordinary spec is matched in full, within a small part of the bound", () => {
      const budget = { steps: 100_000 };
      const rules = [
        { type: "alwaysAllow", pattern: "Read" },
        { type: "alwaysDeny", pattern: "WebFetch(https://evil.example/**)" },
        { type: "alwaysAsk", pattern: "github__*" },
        { type: "alwaysAllow", pattern: "Skill" },
        { type: "alwaysDeny", pattern: "HttpRequest" },
      ];
      const audit = (coverageBudget: { steps: number }) =>
        auditPermissions({
          ...base,
          tools: ["read", "webFetch", "mcp__github__create_issue"],
          flagsOf: manifestFlagsOf,
          knownTools: MANIFEST_KNOWN,
          mcpServers: ["github", "fs"],
          mayRegisterTools: RUNTIME_TOOL_NAMES,
          rules,
          coverageBudget,
        });
      const result = audit(budget);
      expect(budget.steps).toBeGreaterThan(0);
      expect(result).toEqual(audit({ steps: Number.POSITIVE_INFINITY }));
      expect(result.tools.map((t) => [t.tool, t.decision, "unverified" in t])).toEqual([
        ["mcp__github__create_issue", "ask", false],
        ["read", "allow", false],
        ["webFetch", "deny", false],
      ]);
      expect(result.unusedRules).toEqual([rules[4]]);
      expect(result.runtimeToolRules).toEqual([{ ...rules[3], tools: ["Skill"] }]);
      expect(everyTool(result)).toEqual([]);
    });
  });

  test("a rule that matches nothing granted is reported as unused", () => {
    const result = auditPermissions({
      tools: ["read"],
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysDeny", pattern: "Bash" }],
    });
    expect(result.unusedRules).toEqual([{ type: "alwaysDeny", pattern: "Bash" }]);
  });

  test("a declared-destructive tool with no rule is a finding, and is never guessed", () => {
    const flagged = auditPermissions({
      tools: ["mcp__thredz__post"],
      mode: "default",
      askMode: "pause",
      rules: [],
      destructiveTools: new Set(["mcp__thredz__post"]),
    });
    expect(flagged.tools[0]?.destructive).toBe(true);
    const unflagged = auditPermissions({
      tools: ["write"],
      mode: "default",
      askMode: "pause",
      rules: [{ type: "alwaysAllow", pattern: "Write" }],
    });
    expect(unflagged.tools[0]?.destructive).toBeUndefined();
  });

  test("the mode fallback is stated for each mode", () => {
    for (const [mode, expected] of [
      ["default", "ask"],
      ["auto", "allow, except destructive tools which ask"],
      ["plan", "allow for read-only tools, deny for the rest"],
    ] as const) {
      expect(auditPermissions({ tools: [], mode, askMode: "pause", rules: [] }).fallback).toBe(
        expected,
      );
    }
  });
});

// ---------------------------------------------------------------------------

function evalDoc(
  samples: ReadonlyArray<[string, boolean, number]>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    runId: "run_0000000000000001",
    samples: samples.map(([sampleId, passed, score]) => ({
      sampleId,
      grades: { overall: { passed, score, rationale: "" } },
    })),
    aggregates: { passRate: samples.filter(([, p]) => p).length / samples.length },
    config: { datasetName: "golden" },
    ...extra,
  };
}

describe("eval run reader", () => {
  test("reads samples, pass rate and dataset", () => {
    const read = readEvalRun(evalDoc([["a", true, 1]]), "baseline");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.run.sampleCount).toBe(1);
    expect(read.run.datasetName).toBe("golden");
    expect(read.run.passRateDerived).toBe(false);
  });

  test("recomputes the pass rate when the aggregates block is missing", () => {
    const doc = evalDoc([
      ["a", true, 1],
      ["b", false, 0],
    ]);
    doc["aggregates"] = undefined;
    const read = readEvalRun(doc, "baseline");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.run.passRate).toBe(0.5);
    expect(read.run.passRateDerived).toBe(true);
  });

  test("refuses a document that is not an eval run, by name", () => {
    expect(readEvalRun({ hello: 1 }, "candidate")).toEqual({
      ok: false,
      error: 'candidate has no "samples" array — is it an eval results.json?',
    });
    expect(readEvalRun("nope", "baseline")).toEqual({
      ok: false,
      error: "baseline is not a JSON object",
    });
  });

  test("unknown fields are ignored, so a newer results.json still reads", () => {
    const read = readEvalRun(evalDoc([["a", true, 1]], { somethingNew: { deep: [1, 2] } }), "x");
    expect(read.ok).toBe(true);
  });
});

describe("eval gate", () => {
  const baseline = readEvalRun(
    evalDoc([
      ["a", true, 1],
      ["b", true, 1],
      ["c", false, 0],
    ]),
    "baseline",
  );

  function run(doc: Record<string, unknown>) {
    const read = readEvalRun(doc, "candidate");
    if (!read.ok || !baseline.ok) throw new Error("fixture did not read");
    return { base: baseline.run, cand: read.run };
  }

  test("an unchanged run passes", () => {
    const { base, cand } = run(
      evalDoc([
        ["a", true, 1],
        ["b", true, 1],
        ["c", false, 0],
      ]),
    );
    const result = compareEvalRuns(base, cand);
    expect(result.verdict).toBe("pass");
    expect(result.regressions).toEqual([]);
    expect(result.passRate.delta).toBe(0);
  });

  test("a pass → fail on a shared sample fails the gate by default", () => {
    const { base, cand } = run(
      evalDoc([
        ["a", true, 1],
        ["b", false, 0],
        ["c", false, 0],
      ]),
    );
    const result = compareEvalRuns(base, cand);
    expect(result.verdict).toBe("fail");
    expect(result.regressions.map((r) => r.sampleId)).toEqual(["b"]);
    expect(result.reasons[0]).toContain("pass → fail");
  });

  test("a recovery is reported and does not fail the gate", () => {
    const { base, cand } = run(
      evalDoc([
        ["a", true, 1],
        ["b", true, 1],
        ["c", true, 1],
      ]),
    );
    const result = compareEvalRuns(base, cand);
    expect(result.verdict).toBe("pass");
    expect(result.recoveries.map((r) => r.sampleId)).toEqual(["c"]);
  });

  test("an allowed regression budget lets one through", () => {
    const { base, cand } = run(
      evalDoc([
        ["a", true, 1],
        ["b", false, 0],
        ["c", false, 0],
      ]),
    );
    expect(compareEvalRuns(base, cand, { maxRegressions: 1, maxPassRateDrop: 1 }).verdict).toBe(
      "pass",
    );
  });

  test("a pass-rate floor is enforced independently of regressions", () => {
    const { base, cand } = run(
      evalDoc([
        ["a", true, 1],
        ["b", true, 1],
        ["c", false, 0],
      ]),
    );
    const result = compareEvalRuns(base, cand, { minPassRate: 0.9 });
    expect(result.verdict).toBe("fail");
    expect(result.reasons[0]).toContain("below the declared floor");
  });

  test("a verdict-preserving score move over epsilon is a shift, under it is nothing", () => {
    const { base, cand } = run(
      evalDoc([
        ["a", true, 0.5],
        ["b", true, 0.97],
        ["c", false, 0],
      ]),
    );
    const result = compareEvalRuns(base, cand);
    expect(result.scoreShifts.map((s) => s.sampleId)).toEqual(["a"]);
    expect(DEFAULT_SCORE_EPSILON).toBe(0.1);
  });

  test("samples on only one side are reported, never counted as regressions", () => {
    const { base, cand } = run(
      evalDoc([
        ["a", true, 1],
        ["d", false, 0],
      ]),
    );
    const result = compareEvalRuns(base, cand, { maxPassRateDrop: 1 });
    expect(result.samples).toEqual({ shared: 1, baselineOnly: ["b", "c"], candidateOnly: ["d"] });
    expect(result.regressions).toEqual([]);
  });

  test("an abstained or errored candidate sample is listed as inconclusive", () => {
    const doc = evalDoc([
      ["a", true, 1],
      ["b", false, 0],
      ["c", false, 0],
    ]);
    const samples = doc["samples"] as Array<Record<string, unknown>>;
    (samples[1]?.["grades"] as { overall: Record<string, unknown> }).overall["abstained"] = true;
    const { base, cand } = run(doc);
    expect(compareEvalRuns(base, cand).inconclusive).toEqual(["b"]);
  });

  // 0.7.1 (security-5#5): a comparison that never happened used to PASS —
  // zero shared samples and a dataset mismatch were notes, and a candidate
  // whose pass rate merely matched cleared "the release gate".
  test("runs over different datasets FAIL the gate unless the caller allows it", () => {
    const doc = evalDoc(
      [
        ["a", true, 1],
        ["b", true, 1],
        ["c", false, 0],
      ],
      { config: { datasetName: "other" } },
    );
    const { base, cand } = run(doc);
    const result = compareEvalRuns(base, cand);
    expect(result.verdict).toBe("fail");
    expect(result.reasons).toEqual([
      "the runs name different datasets (golden vs other) — their scores are not comparable; pass allowDatasetMismatch to gate them anyway",
    ]);
    const allowed = compareEvalRuns(base, cand, { allowDatasetMismatch: true });
    expect(allowed.verdict).toBe("pass");
    expect(allowed.notes.some((n) => n.includes("different datasets"))).toBe(true);
    expect(allowed.thresholds.allowDatasetMismatch).toBe(true);
  });

  // The first 0.7.1 cut compared the raw names, and `crewhaus eval` records a
  // registry dataset as `<name>@<version>[#split]`: a routine version bump
  // (auto-distill registers new versions) or a split selection failed the gate.
  test("another version or split of the same registry dataset is noted, not failed", () => {
    const three: Array<[string, boolean, number]> = [
      ["a", true, 1],
      ["b", true, 1],
      ["c", false, 0],
    ];
    const at = (datasetName: string, rows = three) => {
      const read = readEvalRun(evalDoc(rows, { config: { datasetName } }), datasetName);
      if (!read.ok) throw new Error("fixture did not read");
      return read.run;
    };
    const v3 = at("golden@v3");
    for (const cand of [at("golden@v4", [...three, ["d", true, 1]]), at("golden@v3#dev")]) {
      const result = compareEvalRuns(v3, cand);
      expect({ name: cand.datasetName, verdict: result.verdict, reasons: result.reasons }).toEqual({
        name: cand.datasetName,
        verdict: "pass",
        reasons: [],
      });
      expect(
        result.notes.filter((n) => n.includes("different versions or splits of one dataset")),
      ).toHaveLength(1);
    }
    // A different registry dataset is still a different dataset.
    const other = compareEvalRuns(v3, at("silver@v3"));
    expect(other.reasons).toEqual([
      "the runs name different datasets (golden@v3 vs silver@v3) — their scores are not comparable; pass allowDatasetMismatch to gate them anyway",
    ]);
    // The sample rules still decide a version bump that re-keyed everything.
    expect(
      compareEvalRuns(v3, at("golden@v4", [["z", true, 1]])).reasons.map((r) => r.slice(0, 30)),
    ).toEqual(["the two runs share no sample i"]);
  });

  test("datasetBaseName reads the registry grammar and leaves anything else whole", () => {
    expect(
      ["golden@v3", "golden@1.2.0#test", "golden", "evals/smoke.jsonl", "a@b@c", "x#dev"].map(
        datasetBaseName,
      ),
    ).toEqual(["golden", "golden", "golden", "evals/smoke.jsonl", "a@b@c", "x#dev"]);
    // The regression-suite union `crewhaus eval` records is set aside first.
    expect(
      [
        "smoke+regressions@v1",
        "golden@v3+regressions@v1",
        "golden@v3#dev+regressions@v2",
        "a+regressions@v1@x",
      ].map(datasetBaseName),
    ).toEqual(["smoke", "golden", "golden", "a+regressions@v1@x"]);
  });

  // The ops review: `crewhaus eval` records `<primary>+regressions@<v>` when
  // the pinned regression suite (on by default after `crewhaus optimize`)
  // added samples, and every pair below FAILED as "different datasets"
  // although 0.7.0 passed it — including the version bump d01ef02a allowed.
  test("a regression-suite union of the same dataset is noted, not failed", () => {
    const rows: Array<[string, boolean, number]> = [
      ["a", true, 1],
      ["b", true, 1],
    ];
    const at = (datasetName: string) => {
      const read = readEvalRun(evalDoc(rows, { config: { datasetName } }), datasetName);
      if (!read.ok) throw new Error("fixture did not read");
      return read.run;
    };
    const pairs: Array<[string, string]> = [
      ["smoke", "smoke+regressions@v1"],
      ["golden@v3", "golden@v3+regressions@v1"],
      ["golden@v3+regressions@v1", "golden@v4+regressions@v1"],
      ["golden@v3#dev+regressions@v1", "golden@v3#dev+regressions@v2"],
    ];
    for (const [from, to] of pairs) {
      const result = compareEvalRuns(at(from), at(to));
      expect({ from, to, verdict: result.verdict, reasons: result.reasons }).toEqual({
        from,
        to,
        verdict: "pass",
        reasons: [],
      });
      expect(result.notes.filter((n) => n.includes("regression-suite union"))).toHaveLength(1);
    }
    // Another dataset with a suite unioned in is still another dataset.
    expect(compareEvalRuns(at("smoke"), at("other+regressions@v1")).reasons).toEqual([
      "the runs name different datasets (smoke vs other+regressions@v1) — their scores are not comparable; pass allowDatasetMismatch to gate them anyway",
    ]);
  });

  // The ops review: a sample with no `sampleId` got the id `<sample i>`, so
  // two runs that share no real id matched by POSITION — 50 baseline samples
  // against 1 unrelated candidate sample came back `shared: 1`, pass.
  test("a sample with no sampleId is never matched by position", () => {
    const anonymousDoc = (passes: boolean[], idKey?: string) => ({
      samples: passes.map((passed, i) => ({
        ...(idKey !== undefined ? { [idKey]: `${idKey}-${i}` } : {}),
        grades: { overall: { passed, score: passed ? 1 : 0 } },
      })),
    });
    const read = (doc: unknown) => {
      const r = readEvalRun(doc, "x");
      if (!r.ok) throw new Error("fixture did not read");
      return r.run;
    };
    for (const idKey of [undefined, "id"]) {
      const result = compareEvalRuns(
        read(
          anonymousDoc(
            Array.from({ length: 50 }, () => true),
            idKey,
          ),
        ),
        read(anonymousDoc([true], idKey)),
      );
      expect({
        idKey,
        verdict: result.verdict,
        shared: result.samples.shared,
        reasons: result.reasons,
      }).toEqual({
        idKey,
        verdict: "fail",
        shared: 0,
        reasons: [
          "the two runs share no sample ids — samples without a sampleId (50 in the baseline and 1 in the candidate) are never matched by position, so nothing was compared sample by sample and the candidate cannot be shown to hold the line",
        ],
      });
    }
    // Beside real ids, an anonymous sample is left out of the matching and
    // named in a note; the named samples still decide.
    const mixed = evalDoc([
      ["a", true, 1],
      ["b", true, 1],
    ]);
    (mixed["samples"] as unknown[]).push({ grades: { overall: { passed: false, score: 0 } } });
    const baseRun = read(evalDoc([["a", true, 1]]));
    const result = compareEvalRuns(baseRun, read(mixed), { maxPassRateDrop: 1 });
    expect([result.verdict, result.samples]).toEqual([
      "pass",
      { shared: 1, baselineOnly: [], candidateOnly: ["b"] },
    ]);
    expect(result.notes).toContain(
      "samples without a sampleId (1 in the candidate) are never matched by position: they were not compared one by one, but they count in the pass rates",
    );
  });

  test("runs that share no sample ids FAIL the gate, even with a perfect candidate", () => {
    const { base, cand } = run(evalDoc([["x", true, 1]]));
    const result = compareEvalRuns(base, cand);
    expect(result.samples.shared).toBe(0);
    expect(result.verdict).toBe("fail");
    expect(result.reasons.some((r) => r.includes("share no sample ids"))).toBe(true);
  });

  test("a smoke run on another dataset with new ids fails for both reasons", () => {
    const { base, cand } = run(
      evalDoc([["smoke-0", true, 1]], { config: { datasetName: "smoke" } }),
    );
    const result = compareEvalRuns(base, cand);
    expect(result.verdict).toBe("fail");
    expect(result.reasons.map((r) => r.slice(0, 30))).toEqual([
      "the two runs share no sample i",
      "the runs name different datase",
    ]);
  });

  test("a candidate that names no dataset keeps the note and is not failed for it", () => {
    const { base, cand } = run({
      ...evalDoc([
        ["a", true, 1],
        ["b", true, 1],
        ["c", false, 0],
      ]),
      config: {},
    });
    const result = compareEvalRuns(base, cand);
    expect(result.verdict).toBe("pass");
    expect(result.notes.some((n) => n.includes("different datasets"))).toBe(true);
  });

  test("minSharedFraction fails a candidate that covers too little of the baseline", () => {
    const { base, cand } = run(evalDoc([["a", true, 1]]));
    expect(compareEvalRuns(base, cand).verdict).toBe("pass");
    const strict = compareEvalRuns(base, cand, { minSharedFraction: 0.5 });
    expect(strict.verdict).toBe("fail");
    expect(strict.reasons).toEqual([
      "the candidate ran 1 of the baseline's 3 samples (0.333333), below the required share 0.5",
    ]);
  });
});

// ---------------------------------------------------------------------------

function line(kind: string, payload: unknown, ts?: number): string {
  return JSON.stringify({ ts: ts ?? 1_700_000_000_000, version: 1, kind, payload });
}

describe("session log parsing", () => {
  test("parses the enveloped shape and records the line number", () => {
    const parsed = parseSessionLog("sess_a", [line("user_message", { content: "hi" })].join("\n"));
    expect(parsed.malformedLines).toBe(0);
    expect(parsed.events[0]).toEqual({
      session: "sess_a",
      line: 1,
      kind: "user_message",
      ts: 1_700_000_000_000,
      payload: { content: "hi" },
    });
  });

  test("a flat line (no payload envelope) falls back to the object itself", () => {
    const parsed = parseSessionLog(
      "sess_a",
      `${JSON.stringify({ kind: "cost_accrual", provider: "openai", costUsdMicros: 1000 })}\n`,
    );
    expect(parsed.events[0]?.payload).toEqual({
      kind: "cost_accrual",
      provider: "openai",
      costUsdMicros: 1000,
    });
  });

  test("malformed lines are counted, never thrown on", () => {
    const parsed = parseSessionLog(
      "sess_a",
      ["{ not json", JSON.stringify({ no: "kind" }), line("error", { message: "boom" })].join("\n"),
    );
    expect(parsed.malformedLines).toBe(2);
    expect(parsed.events).toHaveLength(1);
  });

  test("the event cap truncates rather than exhausting memory", () => {
    const text = Array.from({ length: 10 }, () => line("user_message", {})).join("\n");
    const parsed = parseSessionLog("sess_a", text, 3);
    expect(parsed.events).toHaveLength(3);
    expect(parsed.truncated).toBe(true);
  });
});

function events(...lines: string[]): SessionEvent[] {
  return parseSessionLog("sess_a", lines.join("\n")).events;
}

describe("session summary", () => {
  test("counts by kind, sorted", () => {
    const summary = summarizeEvents(
      events(line("user_message", {}), line("error", { message: "x" }), line("user_message", {})),
    );
    expect(summary.byKind).toEqual([
      { kind: "error", count: 1 },
      { kind: "user_message", count: 2 },
    ]);
    expect(summary.errors).toEqual([{ message: "x", count: 1 }]);
  });

  test("a tool call is counted once even when tool_stats mirrors it", () => {
    const summary = summarizeEvents(
      events(
        line("tool_use", { id: "tu_1", name: "Read" }),
        line("tool_stats", { toolName: "Read", durationMs: 12, isError: false }),
        line("tool_use", { id: "tu_2", name: "Read" }),
        line("tool_stats", { toolName: "Read", durationMs: 8, isError: true }),
      ),
    );
    expect(summary.tools).toEqual([{ name: "Read", calls: 2, errors: 1, totalDurationMs: 20 }]);
  });

  test("a log with only tool_stats still reports calls", () => {
    const summary = summarizeEvents(
      events(line("tool_stats", { toolName: "Bash", durationMs: 5, isError: false })),
    );
    expect(summary.tools).toEqual([{ name: "Bash", calls: 1, errors: 0, totalDurationMs: 5 }]);
  });

  test("without tool_stats, errors come from joining tool_result back to its tool_use", () => {
    const summary = summarizeEvents(
      events(
        line("tool_use", { id: "tu_1", name: "Bash" }),
        line("tool_result", { toolUseId: "tu_1", isError: true }),
      ),
    );
    expect(summary.tools).toEqual([{ name: "Bash", calls: 1, errors: 1 }]);
  });

  test("MCP calls are tallied per server and tool", () => {
    const summary = summarizeEvents(
      events(
        line("mcp_stats", { server: "thredz", toolName: "post", durationMs: 30, isError: true }),
      ),
    );
    expect(summary.mcpTools).toEqual([
      { name: "thredz/post", calls: 1, errors: 1, totalDurationMs: 30 },
    ]);
  });

  test("unknown kinds are counted and otherwise left alone", () => {
    const summary = summarizeEvents(events(line("some_future_kind", { x: 1 })));
    expect(summary.byKind).toEqual([{ kind: "some_future_kind", count: 1 }]);
  });

  test("the time range comes from the events, not the clock", () => {
    const summary = summarizeEvents(
      events(line("user_message", {}, 1000), line("user_message", {}, 5000)),
    );
    expect(summary.firstTs).toBe(1000);
    expect(summary.lastTs).toBe(5000);
  });
});

describe("event filtering", () => {
  const all = events(
    line("tool_use", { name: "Read" }, 1000),
    line("error", { message: "boom" }, 2000),
    line("tool_use", { name: "Bash" }, 3000),
  );

  test("filters by kind", () => {
    expect(filterEvents(all, { kinds: ["error"] })).toHaveLength(1);
  });

  test("filters by inclusive timestamp bounds", () => {
    expect(filterEvents(all, { sinceTs: 2000, untilTs: 3000 })).toHaveLength(2);
  });

  test("filters by a payload substring", () => {
    expect(filterEvents(all, { contains: "Bash" })).toHaveLength(1);
  });

  test("filters compose", () => {
    expect(filterEvents(all, { kinds: ["tool_use"], contains: "Read" })).toHaveLength(1);
  });
});

describe("cost summary", () => {
  const accrual = (
    model: string,
    micros: number,
    ts: number,
    extra: Record<string, unknown> = {},
  ) =>
    line(
      "cost_accrual",
      {
        provider: "anthropic",
        modelId: model,
        costUsdMicros: micros,
        inputTokens: 10,
        outputTokens: 5,
        ...extra,
      },
      ts,
    );

  test("totals by model, provider and UTC day", () => {
    const summary = summarizeCost(
      events(
        accrual("sonnet", 450, Date.UTC(2026, 0, 1, 10)),
        accrual("sonnet", 300, Date.UTC(2026, 0, 2, 10)),
        accrual("opus", 900, Date.UTC(2026, 0, 2, 11)),
      ),
    );
    expect(summary.totals.costUsdMicros).toBe(1650);
    expect(summary.byModel.map((b) => [b.key, b.costUsdMicros])).toEqual([
      ["opus", 900],
      ["sonnet", 750],
    ]);
    expect(summary.byDay.map((b) => b.key)).toEqual(["2026-01-01", "2026-01-02"]);
    expect(summary.byProvider).toHaveLength(1);
  });

  test("the run's terminal roll-up is skipped so totals are not doubled", () => {
    const summary = summarizeCost(
      events(accrual("sonnet", 100, 1000), accrual("sonnet", 100, 1000, { summary: true })),
    );
    expect(summary.accruals).toBe(1);
    expect(summary.totals.costUsdMicros).toBe(100);
  });

  test("an unpriced accrual keeps its tokens and contributes no cost", () => {
    const summary = summarizeCost(events(accrual("mystery", 0, 1000, { unpriced: true })));
    expect(summary.unpriced).toBe(1);
    expect(summary.totals.costUsdMicros).toBe(0);
    expect(summary.totals.inputTokens).toBe(10);
  });

  test("a log with no accruals reports zero rather than an estimate", () => {
    expect(summarizeCost(events(line("user_message", {}))).accruals).toBe(0);
  });
});

describe("lenient identity", () => {
  test("a valid spec reports name, shape and the agent's model", () => {
    expect(readSpecIdentity(CLI_SPEC)).toEqual({
      name: "demo",
      target: "cli",
      model: "claude-sonnet-4-6",
      valid: true,
      lenient: false,
    });
  });

  test("an invalid spec still yields an identity, flagged lenient, with the first issue", () => {
    const broken = ["name: broken", "target: cli", "agent:", "  model: m"].join("\n");
    const identity = readSpecIdentity(broken);
    expect(identity.valid).toBe(false);
    expect(identity.lenient).toBe(true);
    expect(identity.name).toBe("broken");
    expect(identity.target).toBe("cli");
    // The first issue is the one `parseSpec` would have thrown, and it names
    // the path that owns it — "defined" would pass on an empty string.
    expect(identity.firstIssue).toContain("agent.instructions");
  });

  test("quotes and trailing comments are stripped by the fallback scan", () => {
    const broken = ['name: "quoted"  # why', "target: cli", "nonsense: ["].join("\n");
    expect(readSpecIdentity(broken).name).toBe("quoted");
  });
});

// ---------------------------------------------------------------------------
// the two pure rules that carry a security claim
// ---------------------------------------------------------------------------

describe("redactArgs", () => {
  test("redacts the entry after a credential-named flag", () => {
    expect(redactArgs(["--api-key", "sk-live-0123456789abcdef"])).toEqual({
      args: ["--api-key", "(redacted)"],
      redacted: 1,
    });
  });

  test("redacts the value half of a --flag=value entry", () => {
    expect(redactArgs(["--token=ghp_0123456789abcdefghij"]).args).toEqual(["--token=(redacted)"]);
  });

  test("redacts a bare value that is a credential on its own evidence", () => {
    // Split so the SOURCE never carries a secret-shaped literal: GitHub push
    // protection matches on shape rather than on whether a value is real, and
    // a repo whose own tools scan for these patterns should not ship one. The
    // runtime value is unchanged.
    expect(redactArgs(["serve", `xoxb-${"1111-2222-abcdefabcdef"}`]).args).toEqual([
      "serve",
      "(redacted)",
    ]);
  });

  test("leaves ordinary argv alone — an over-redacted report is a useless one", () => {
    const args = [
      "-y",
      "@vendor/mcp-server",
      "--port",
      "8080",
      "/usr/local/bin/thing",
      "--verbose",
    ];
    expect(redactArgs(args)).toEqual({ args: [...args], redacted: 0 });
  });

  test("an env reference is a reference, not a secret, so it stays readable", () => {
    expect(redactArgs(["--api-key", "$VENDOR_API_KEY"]).args).toEqual([
      "--api-key",
      "$VENDOR_API_KEY",
    ]);
  });

  test("a long lowercase word is a package name, not a token", () => {
    const name = "averyveryverylongpackagenamewithoutdigits";
    expect(redactArgs([name]).args).toEqual([name]);
  });

  test("a long mixed-case run with digits is treated as a token", () => {
    const token = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6";
    expect(redactArgs([token]).args).toEqual(["(redacted)"]);
  });

  // Every secret below is built from parts (see the xoxb test above), and
  // none has a vendor prefix or a 32-character run, so the old rules never
  // saw one: on 0.7.0 each case came back verbatim with `redacted: 0`.
  const pw = ["Hunter", "2", "Secret"].join("");
  const tok = ["plain", "secret", "tok"].join("");
  const hdr = ["abcdef", "0123", "456789"].join("");

  test("a database URL loses its userinfo and keeps what the server is", () => {
    expect(
      redactArgs([
        "-y",
        "@modelcontextprotocol/server-postgres",
        `postgresql://admin:${pw}@db.internal:5432/prod?sslmode=require`,
      ]),
    ).toEqual({
      args: [
        "-y",
        "@modelcontextprotocol/server-postgres",
        "postgresql://(redacted)@db.internal:5432/prod?sslmode=require",
      ],
      redacted: 1,
    });
    expect(redactArgs([`redis://:${pw}@cache:6379`]).args).toEqual([
      "redis://(redacted)@cache:6379",
    ]);
    expect(redactArgs([`mongodb+srv://u:${pw}%40x@c/db?retryWrites=true`]).args).toEqual([
      "mongodb+srv://(redacted)@c/db?retryWrites=true",
    ]);
  });

  test("a credential-named query parameter loses its value, and a header its value", () => {
    expect(
      redactArgs([
        "mcp-remote",
        `https://mcp.example.com/sse?transport=sse&token=${tok}`,
        "--header",
        `Authorization: Bearer ${hdr}`,
      ]),
    ).toEqual({
      args: [
        "mcp-remote",
        "https://mcp.example.com/sse?transport=sse&token=(redacted)",
        "--header",
        "Authorization: (redacted)",
      ],
      redacted: 2,
    });
  });

  test("every header-flag spelling withholds the value and keeps the name", () => {
    expect(redactArgs(["-H", `X-Api-Key: ${hdr}`]).args).toEqual(["-H", "X-Api-Key: (redacted)"]);
    expect(redactArgs(["--headers", `Cookie: session=${hdr}`]).args).toEqual([
      "--headers",
      "Cookie: (redacted)",
    ]);
    expect(redactArgs([`--header=Authorization: Bearer ${hdr}`])).toEqual({
      args: ["--header=Authorization: (redacted)"],
      redacted: 1,
    });
    // Headers are reported by key only, as an `sse` server's are.
    expect(redactArgs(["--header", `X-Tenant: ${hdr}`]).args).toEqual([
      "--header",
      "X-Tenant: (redacted)",
    ]);
  });

  test("a credential header written as one entry, and a Bearer token inside any entry", () => {
    expect(redactArgs([`Authorization: Bearer ${hdr}`]).args).toEqual([
      "Authorization: (redacted)",
    ]);
    expect(redactArgs([`--config={"auth":"Bearer ${hdr}"}`]).args).toEqual([
      '--config={"auth":"Bearer (redacted)"}',
    ]);
  });

  test("the value half of any --flag= is searched for a URL credential", () => {
    expect(redactArgs([`--url=https://u:${pw}@h/x`])).toEqual({
      args: ["--url=https://(redacted)@h/x"],
      redacted: 1,
    });
  });

  test("a header's two-entry form keeps the name and withholds the value (mcp-proxy's -H KEY VALUE)", () => {
    expect(redactArgs(["--headers", "X-Api-Key", hdr, "https://example.io/sse"])).toEqual({
      args: ["--headers", "X-Api-Key", "(redacted)", "https://example.io/sse"],
      redacted: 1,
    });
    expect(redactArgs(["-H", "Authorization", `Token ${hdr}`]).args).toEqual([
      "-H",
      "Authorization",
      "(redacted)",
    ]);
    expect(redactArgs(["-H", "Cookie", `session=${hdr}`]).args).toEqual([
      "-H",
      "Cookie",
      "(redacted)",
    ]);
    // Withheld whatever the name, as the one-entry form is.
    expect(redactArgs(["--header", "X-Tenant", hdr]).args).toEqual([
      "--header",
      "X-Tenant",
      "(redacted)",
    ]);
    // An env reference is still a reference.
    expect(redactArgs(["--headers", "Authorization", "Bearer ${API_TOKEN}"]).redacted).toBe(0);
  });

  test("a credential flag is found by its last word, in any case convention", () => {
    for (const flag of [
      "--oauth2Bearer",
      "--accessToken",
      "--client-secret",
      "--cookie",
      "--APIKEY",
    ]) {
      expect({ flag, args: redactArgs([flag, tok]).args }).toEqual({
        flag,
        args: [flag, "(redacted)"],
      });
      expect({ flag, args: redactArgs([`${flag}=${tok}`]).args }).toEqual({
        flag,
        args: [`${flag}=(redacted)`],
      });
    }
    // A connection string is a credential flag's value too.
    expect(redactArgs(["--connection-string", `Server=db;Password=${pw}`]).args).toEqual([
      "--connection-string",
      "(redacted)",
    ]);
    // A URL after a credential flag keeps what it points at.
    expect(redactArgs(["--dsn", `postgresql://u:${pw}@db/prod`]).args).toEqual([
      "--dsn",
      "postgresql://(redacted)@db/prod",
    ]);
  });

  test("a flag that only STARTS with a credential word, or negates one, names something else", () => {
    const args = [
      "--token-file",
      "/run/secrets/token",
      "--key-id",
      "k1",
      "--secret-name",
      "prod",
      "--password-stdin",
      "run",
      "--no-auth",
      "serve",
    ];
    expect(redactArgs(args)).toEqual({ args: [...args], redacted: 0 });
  });

  test("a credential-named NAME=value, connection-string parameter or JSON member loses its value", () => {
    expect(redactArgs(["run", "-e", `POSTGRES_PASSWORD=${tok}`, "mcp/postgres"]).args).toEqual([
      "run",
      "-e",
      "POSTGRES_PASSWORD=(redacted)",
      "mcp/postgres",
    ]);
    expect(redactArgs([`jdbc:sqlserver://db:1433;user=sa;password=${pw}`]).args).toEqual([
      "jdbc:sqlserver://db:1433;user=sa;password=(redacted)",
    ]);
    expect(redactArgs(["-c", `export TOKEN=${tok}; exec server`]).args).toEqual([
      "-c",
      "export TOKEN=(redacted); exec server",
    ]);
    expect(redactArgs(["--config", `{"apiKey":"${tok}","region":"us"}`]).args).toEqual([
      "--config",
      '{"apiKey":"(redacted)","region":"us"}',
    ]);
    // A passthrough, an env reference and a harmless pair stay as written.
    const kept = [
      "-e",
      "API_KEY",
      "-e",
      "API_KEY=$API_KEY",
      "--label=tier=gold",
      '{"apiKey":"${KEY}"}',
    ];
    expect(redactArgs(kept)).toEqual({ args: [...kept], redacted: 0 });
  });

  test("docker's -H HOST is not a header: a URL, a host:port or a dotted host stays readable", () => {
    for (const host of [
      "tcp://build-host:2375",
      "unix:///var/run/docker.sock",
      "localhost:5432",
      "10.0.0.5",
    ]) {
      const args = ["-H", host, "run", "-i", "--rm", "mcp/fetch"];
      expect({ host, out: redactArgs(args) }).toEqual({ host, out: { args, redacted: 0 } });
    }
    // A URL still loses its userinfo, by the embedded rule.
    expect(redactArgs(["-H", `ssh://deploy:${pw}@build-host`]).args).toEqual([
      "-H",
      "ssh://(redacted)@build-host",
    ]);
  });

  // The ops review found each of these printed verbatim after the first
  // 0.7.1 fix-up: a quoted `sh -c` assignment, a wallet seed phrase, a key
  // in a URL PATH, curl's `-u user:password`, `--pw`/`--pwd`, a bare token
  // fragment, and a few spellings of forms already caught.
  test("a quoted assignment, a seed phrase and curl's -u user:password lose their secret", () => {
    for (const [args, want] of [
      [
        ["-c", `API_KEY='${tok}' exec my-mcp-server`],
        ["-c", "API_KEY='(redacted)' exec my-mcp-server"],
      ],
      [
        ["-c", `API_KEY="${tok}" exec my-mcp-server`],
        ["-c", 'API_KEY="(redacted)" exec my-mcp-server'],
      ],
      [
        ["--mnemonic", "abandon ability able about above absent"],
        ["--mnemonic", "(redacted)"],
      ],
      [
        ["--seed-phrase", tok],
        ["--seed-phrase", "(redacted)"],
      ],
      [
        ["-e", `WALLET_MNEMONIC=${tok}`],
        ["-e", "WALLET_MNEMONIC=(redacted)"],
      ],
      [
        ["-u", `admin:${pw}`],
        ["-u", "admin:(redacted)"],
      ],
      [[`--user=admin:${pw}`], ["--user=admin:(redacted)"]],
      [
        ["--pw", pw],
        ["--pw", "(redacted)"],
      ],
      [
        ["--pwd", pw],
        ["--pwd", "(redacted)"],
      ],
      [
        ["-c", `DB_PW=${pw} server`],
        ["-c", "DB_PW=(redacted) server"],
      ],
      [[`admin:${pw}@db.internal:5432/prod`], ["admin:(redacted)@db.internal:5432/prod"]],
      [[`-HAuthorization: Bearer ${hdr}`], ["-HAuthorization: (redacted)"]],
      [[`--token:${tok}`], ["--token:(redacted)"]],
      [
        ["--config", `{'apiKey':'${tok}'}`],
        ["--config", "{'apiKey':'(redacted)'}"],
      ],
    ] as const) {
      expect({ args, out: redactArgs(args).args }).toEqual({ args, out: [...want] });
    }
  });

  test("a key in a URL's path or a bare token fragment is withheld; the rest of the URL stays", () => {
    const key = ["Xk9", "q2Lm", "Pz7Rt", "4Wv8"].join("");
    for (const [arg, want] of [
      [
        `https://eth-mainnet.g.alchemy.com/v2/${key}`,
        "https://eth-mainnet.g.alchemy.com/v2/(redacted)",
      ],
      [
        `https://hooks.slack.com/services/T000/B000/${key}`,
        "https://hooks.slack.com/services/T000/B000/(redacted)",
      ],
      [
        `https://discord.com/api/webhooks/123/${key}`,
        "https://discord.com/api/webhooks/123/(redacted)",
      ],
      [
        `--rpc-url=https://mainnet.infura.io/v3/${key}`,
        "--rpc-url=https://mainnet.infura.io/v3/(redacted)",
      ],
      [`https://h.example/sse#${key}`, "https://h.example/sse#(redacted)"],
    ] as const) {
      expect({ arg, out: redactArgs([arg]).args }).toEqual({ arg, out: [want] });
    }
  });

  test("the new forms leave ordinary argv readable", () => {
    const kept = [
      // `-u` is python's unbuffered switch and docker's uid:gid.
      "python",
      "-u",
      "server.py",
      "-u",
      "1000:1000",
      // A pinned image is `name:tag@sha256:…`, not user:password@host.
      "node:20@sha256:0123abcd",
      // A version or a word in a URL path is not a key.
      "https://api.example.com/v1/models/claude-sonnet",
      "https://github.com/org/repo/blob/main/README.md#usage",
      // Playwright's variables start with PW; they are not passwords.
      "PW_TEST_HTML_REPORT_OPEN=never",
      "RANDOM_SEED=42",
    ];
    expect(redactArgs(kept)).toEqual({ args: [...kept], redacted: 0 });
  });

  test("an env reference in a header, and a URL with nothing to hide, stay as written", () => {
    const args = [
      "mcp-remote",
      "https://mcp.example.com/sse",
      "--header",
      "Authorization:${AUTH_HEADER}",
      "--header",
      "Authorization: Bearer ${API_TOKEN}",
      "-H",
      "0.0.0.0",
      "--dsn=postgresql://db.internal:5432/prod?sslmode=require",
    ];
    expect(redactArgs(args)).toEqual({ args: [...args], redacted: 0 });
  });
});

describe("a rule's tool pattern is matched by the runtime matcher", () => {
  test("a backslash escapes the next character instead of demanding a literal backslash", () => {
    // `escapeGlobLiteral("Web*Fetch")` emits `Web\*Fetch`, which the runtime
    // matcher compiles to "the literal Web*Fetch".
    expect(patternCoverage("Web\\*Fetch", "Web*Fetch")).toBe("full");
    expect(patternCoverage("Web\\*Fetch", "WebSearchFetch")).toBe("none");
  });

  test("an escaped question mark is a literal, not an optional atom", () => {
    expect(patternCoverage("Bash\\?", "Bash?")).toBe("full");
    expect(patternCoverage("Bash\\?", "Bash")).toBe("none");
  });

  test("the three wildcards still mean what they meant", () => {
    expect(patternCoverage("*", "Read")).toBe("full");
    expect(patternCoverage("**", "mcp__srv__do")).toBe("full");
    expect(patternCoverage("Read?", "Reads")).toBe("full");
    expect(patternCoverage("Read?", "Read")).toBe("none");
  });

  test("a tool is covered exactly when the runtime matcher names it, old MCP spelling included", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["Read/**", "Read"],
      ["**/Read", "Read"],
      ["R*d", "Read"],
      ["github__*", "mcp__github__create_issue"],
      ["mcp__github__*", "github__create_issue"],
      ["*", "a/b"],
      ["**", "a/b"],
      ["Bash(git *)", "Bash"],
    ];
    for (const [pattern, tool] of cases) {
      const compiled = compilePattern(pattern);
      const named = matchesToolName(compiled, tool);
      expect({ pattern, tool, coverage: patternCoverage(pattern, tool) }).toEqual({
        pattern,
        tool,
        coverage: !named ? "none" : compiled.argGlob === null ? "full" : "conditional",
      });
    }
    expect(compileRulePattern("Bash(git")).toBeUndefined();
    expect(patternCoverage(compileRulePattern("Bash(git"), "Bash")).toBe("none");
  });

  test("a match does work that grows with the pattern and the name", () => {
    // Alternating stars and letters against a long run of one letter: the
    // automaton keeps one set of states per character read, so the work is
    // at most the name's length (plus one) times the automaton's states,
    // which are at most two per character of the pattern, plus one.
    const pattern = `${"*a".repeat(20)}*b`;
    const tool = "a".repeat(60);
    const work = { steps: 0 };
    expect(patternCoverage(pattern, tool, work)).toBe("none");
    expect(work.steps).toBeGreaterThan(0);
    expect(work.steps).toBeLessThanOrEqual((tool.length + 1) * (2 * pattern.length + 1));
  });
});
