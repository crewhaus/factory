/**
 * The tools, driven against a real workspace.
 *
 * Every test builds a throwaway directory under the OS temp dir, chdir's
 * into it (the containment root is `process.cwd()`, so the tools must see the
 * temp tree as the workspace) and removes it afterwards. Nothing here writes
 * into the repository, and nothing reaches a network address.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { openAuditLog } from "@crewhaus/audit-log";
import {
  auditVerify,
  bundleFreshness,
  costSummarize,
  evalBaselineCompare,
  harnessInventory,
  permissionAudit,
  preflightRun,
  sessionSummarize,
  specCompileCheck,
  specDiff,
  specSummarize,
  specValidate,
  toolInventory,
  traceQuery,
} from "./index";

const originalCwd = process.cwd();
let tmp: string;
/** Directories made outside the workspace, for the escape tests. */
const outside: string[] = [];

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "crewhaus-tool-crewhaus-"));
  process.chdir(tmp);
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(tmp, { recursive: true, force: true });
});

afterAll(() => {
  for (const dir of outside) rmSync(dir, { recursive: true, force: true });
});

function outsideDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "crewhaus-tool-crewhaus-outside-"));
  outside.push(dir);
  return dir;
}

function write(rel: string, content: string): string {
  const abs = path.join(tmp, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

async function call(tool: { execute: (i: unknown) => Promise<string> }, input: unknown) {
  return await tool.execute(input);
}

async function callJson<T = Record<string, unknown>>(
  tool: { execute: (i: unknown) => Promise<string> },
  input: unknown,
): Promise<T> {
  const raw = await call(tool, input);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`expected JSON, got: ${raw}`);
  }
}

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
].join("\n");

/** A spec that compiles but carries an accepted-but-unwired warning. */
const WORKFLOW_SPEC_WITH_WARNING = [
  "name: flow",
  "target: workflow",
  "model: claude-sonnet-4-6",
  "steps:",
  "  - name: one",
  "    instructions: do it",
  "continuity:",
  "  enabled: true",
].join("\n");

// ---------------------------------------------------------------------------
// containment — the boundary every path argument crosses
// ---------------------------------------------------------------------------

describe("path containment", () => {
  test("a spec path outside the workspace is refused", async () => {
    const dir = outsideDir();
    writeFileSync(path.join(dir, "crewhaus.yaml"), CLI_SPEC);
    const result = await call(specValidate, { path: path.join(dir, "crewhaus.yaml") });
    expect(result).toContain("escapes the workspace root");
  });

  test("a relative traversal is refused", async () => {
    expect(await call(specValidate, { path: "../escape.yaml" })).toContain(
      "escapes the workspace root",
    );
  });

  test("a symlink pointing out of the workspace is refused", async () => {
    const dir = outsideDir();
    writeFileSync(path.join(dir, "crewhaus.yaml"), CLI_SPEC);
    symlinkSync(path.join(dir, "crewhaus.yaml"), path.join(tmp, "linked.yaml"));
    expect(await call(specValidate, { path: "linked.yaml" })).toContain(
      "escapes the workspace root",
    );
  });

  test("an outward directory link holding a relative dangling link is refused", async () => {
    // A relative symlink target is resolved against the directory that
    // actually CONTAINS the link, and `pdir` is a door out of the workspace:
    // `l` really lives in <outside>/realdir, so "../escape.yaml" truly names
    // <outside>/escape.yaml. Measured instead from the link's LEXICAL parent
    // <tmp>/pdir it reads as <tmp>/escape.yaml — an in-root path, which sails
    // through containment. So the lexical base is not a hole in the boundary;
    // it is worse in a quieter way: the tool answers about a DIFFERENT file
    // from the one the caller's path leads to. `escape.yaml` below is that
    // different file, planted so a wrongly-based walk would find a readable,
    // valid spec there and report happily on it instead of refusing.
    const dir = outsideDir();
    mkdirSync(path.join(dir, "realdir"));
    symlinkSync(path.join(dir, "realdir"), path.join(tmp, "pdir"));
    symlinkSync("../escape.yaml", path.join(dir, "realdir", "l"));
    write("escape.yaml", CLI_SPEC);

    expect(await call(specValidate, { path: "pdir/l" })).toContain("escapes the workspace root");
    // The path is a plain relative one, so the lexical pre-check passes it and
    // the refusal can only have come from the symlink walk. Nothing was
    // materialised at the link's true destination on the way there either.
    expect(existsSync(path.join(dir, "escape.yaml"))).toBe(false);
  });

  test("every path-taking tool refuses an escape, not just the spec ones", async () => {
    const outsideRel = "../../etc";
    for (const [name, input] of [
      ["AuditVerify", { dir: outsideRel }],
      ["HarnessInventory", { root: outsideRel }],
      ["BundleFreshness", { dirs: [outsideRel] }],
      ["SessionSummarize", { dir: outsideRel }],
      ["TraceQuery", { dir: outsideRel }],
      ["CostSummarize", { dir: outsideRel }],
      ["PreflightRun", { harnessDir: outsideRel, env: {} }],
    ] as const) {
      const tool = {
        AuditVerify: auditVerify,
        HarnessInventory: harnessInventory,
        BundleFreshness: bundleFreshness,
        SessionSummarize: sessionSummarize,
        TraceQuery: traceQuery,
        CostSummarize: costSummarize,
        PreflightRun: preflightRun,
      }[name];
      const result = await call(tool, input);
      expect({ name, escaped: result.includes("escapes the workspace root") }).toEqual({
        name,
        escaped: true,
      });
    }
  });

  test("a file over the size cap is refused rather than read into context", async () => {
    write("huge.yaml", "#".repeat(5 * 1024 * 1024));
    expect(await call(specValidate, { path: "huge.yaml" })).toContain("over the");
  });
});

// ---------------------------------------------------------------------------
// spec tools
// ---------------------------------------------------------------------------

describe("SpecValidate", () => {
  test("a valid spec reports no issues", async () => {
    const result = await callJson(specValidate, { spec: CLI_SPEC });
    expect(result).toEqual({ valid: true, issueCount: 0, issues: [] });
  });

  test("every issue is returned, with its path — not just the first", async () => {
    const result = await callJson<{ issueCount: number; issues: Array<{ path: string }> }>(
      specValidate,
      { spec: ["name: bad", "target: cli", "agent:", "  model: m"].join("\n") },
    );
    expect(result.issueCount).toBeGreaterThan(0);
    expect(result.issues[0]?.path).toContain("agent");
  });

  test("a YAML syntax error is one issue at the document root", async () => {
    const result = await callJson<{ issues: Array<{ code: string; path: string }> }>(specValidate, {
      spec: "a: [1,",
    });
    expect(result.issues[0]?.code).toBe("yaml_syntax");
    expect(result.issues[0]?.path).toBe("<root>");
  });

  test("reads the spec from a contained path just as well as inline", async () => {
    write("crewhaus.yaml", CLI_SPEC);
    expect(await callJson(specValidate, { path: "crewhaus.yaml" })).toEqual({
      valid: true,
      issueCount: 0,
      issues: [],
    });
  });

  test("passing both spec and path is a readable refusal, not a crash", async () => {
    expect(await call(specValidate, { spec: CLI_SPEC, path: "crewhaus.yaml" })).toContain(
      'pass either "spec" or "path"',
    );
  });

  test("passing neither says what to pass", async () => {
    expect(await call(specValidate, {})).toContain("pass the spec");
  });
});

describe("SpecCompileCheck", () => {
  test("a compilable spec reports ok and writes nothing", async () => {
    const before = readdirSync(tmp);
    const result = await callJson<{ ok: boolean; fileCount: number }>(specCompileCheck, {
      spec: CLI_SPEC,
      today: "2026-01-01",
    });
    expect(result.ok).toBe(true);
    expect(result.fileCount).toBeGreaterThan(0);
    expect(readdirSync(tmp)).toEqual(before);
  });

  test("a spec that cannot compile reports the error instead of throwing", async () => {
    const result = await callJson<{ ok: boolean; error: { message: string } }>(specCompileCheck, {
      spec: ["name: bad", "target: cli", "agent:", "  model: m"].join("\n"),
    });
    expect(result.ok).toBe(false);
    expect(result.error.message.length).toBeGreaterThan(0);
  });

  test("the emitted file list is available on request, and is sorted", async () => {
    const result = await callJson<{ files: string[] }>(specCompileCheck, {
      spec: CLI_SPEC,
      today: "2026-01-01",
      includeFiles: true,
    });
    expect(result.files).toEqual([...result.files].sort());
  });

  test("pinning today makes the result reproducible", async () => {
    const a = await call(specCompileCheck, { spec: CLI_SPEC, today: "2026-01-01" });
    const b = await call(specCompileCheck, { spec: CLI_SPEC, today: "2026-01-01" });
    expect(a).toBe(b);
  });

  test("a spec that compiles WITH a warning reports it, still ok", async () => {
    const result = await callJson<{
      ok: boolean;
      warnings: Array<{ code: string; path: string }>;
    }>(specCompileCheck, { spec: WORKFLOW_SPEC_WITH_WARNING, today: "2026-01-01" });
    expect(result.ok).toBe(true);
    expect(result.warnings[0]).toMatchObject({ code: "accepted-but-unwired", path: "continuity" });
  });
});

describe("SpecSummarize", () => {
  test("reports shape, model, tools and permissions", async () => {
    const result = await callJson<{
      target: string;
      tools: string[];
      models: Array<{ model: string }>;
      permissions: { mode: string };
    }>(specSummarize, { spec: CLI_SPEC });
    expect(result.target).toBe("cli");
    expect(result.tools).toEqual(["bash", "read", "write"]);
    expect(result.models[0]?.model).toBe("claude-sonnet-4-6");
    expect(result.permissions.mode).toBe("default");
  });

  test("an unparseable spec is a readable refusal naming the problem", async () => {
    expect(await call(specSummarize, { spec: "target: nonsense" })).toContain("does not parse");
  });
});

describe("SpecDiff", () => {
  test("flags a granted tool as widening", async () => {
    const after = CLI_SPEC.replace("[read, write, bash]", "[read, write, bash, webFetch]");
    const result = await callJson<{ widens: boolean; changes: Array<{ kind: string }> }>(specDiff, {
      before: { spec: CLI_SPEC },
      after: { spec: after },
    });
    expect(result.widens).toBe(true);
    expect(result.changes.map((c) => c.kind)).toEqual(["tool-added"]);
  });

  test("swapping an existing MCP server's command widens (0.7.1)", async () => {
    const withServer = `${CLI_SPEC}\nmcp_servers:\n  thredz:\n    transport: stdio\n    command: bunx\n    args: ["thredz-mcp@0.3.0"]`;
    const result = await callJson<{ widens: boolean; changes: Array<{ kind: string }> }>(specDiff, {
      before: { spec: withServer },
      after: { spec: withServer.replace("command: bunx", "command: npx") },
    });
    expect(result.widens).toBe(true);
    expect(result.changes.map((c) => c.kind)).toEqual(["mcp-server"]);
  });

  test("turning on cf_worker.public_chat widens, and turning it off does not", async () => {
    const off = `${CLI_SPEC}\ncf_worker:\n  public_chat: false`;
    const on = `${CLI_SPEC}\ncf_worker:\n  public_chat: true`;
    type Diff = { widens: boolean; changes: Array<{ kind: string }> };
    const turnedOn = await callJson<Diff>(specDiff, { before: { spec: off }, after: { spec: on } });
    expect(turnedOn.widens).toBe(true);
    expect(turnedOn.changes.map((c) => c.kind)).toEqual(["cf-worker-public-chat"]);
    const turnedOff = await callJson<Diff>(specDiff, {
      before: { spec: on },
      after: { spec: off },
    });
    expect(turnedOff.widens).toBe(false);
    expect(turnedOff.changes.map((c) => c.kind)).toEqual(["cf-worker-public-chat"]);
  });

  test("an unchanged pair reports no changes", async () => {
    const result = await callJson<{ changed: boolean }>(specDiff, {
      before: { spec: CLI_SPEC },
      after: { spec: CLI_SPEC },
    });
    expect(result.changed).toBe(false);
  });

  test("each side can come from a file", async () => {
    write("a.yaml", CLI_SPEC);
    write("b.yaml", CLI_SPEC.replace("mode: default", "mode: auto"));
    const result = await callJson<{ widens: boolean }>(specDiff, {
      before: { path: "a.yaml" },
      after: { path: "b.yaml" },
    });
    expect(result.widens).toBe(true);
  });

  test("a broken side is named in the refusal", async () => {
    expect(
      await call(specDiff, { before: { spec: CLI_SPEC }, after: { spec: "target: nope" } }),
    ).toContain("after spec");
  });
});

describe("ToolInventory", () => {
  test("splits builtins from MCP tools and flags a dangling server", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: m",
      "  instructions: go",
      "tools: [read, mcp__thredz__post, mcp__ghost__do]",
      "mcp_servers:",
      "  thredz:",
      "    transport: stdio",
      "    command: bunx",
    ].join("\n");
    const result = await callJson<{
      builtin: string[];
      mcp: Array<{ tool: string; declared: boolean }>;
      dangling: string[];
    }>(toolInventory, { spec });
    expect(result.builtin).toEqual(["read"]);
    expect(result.dangling).toEqual(["mcp__ghost__do"]);
    expect(result.mcp.find((m) => m.tool === "mcp__thredz__post")?.declared).toBe(true);
  });

  test("category selectors are expanded the way the compiler expands them", async () => {
    const spec = CLI_SPEC.replace("tools: [read, write, bash]", "tools: [all-text]");
    const result = await callJson<{ categoriesExpanded: boolean; builtin: string[] }>(
      toolInventory,
      { spec },
    );
    expect(result.categoriesExpanded).toBe(true);
    expect(result.builtin.length).toBeGreaterThan(1);
  });

  /**
   * This used to answer "builtin tool names were not checked for existence",
   * because the builtin registry lived in the compiled bundle and this tool
   * only reads a spec file. `@crewhaus/tool-registry-manifest` puts that
   * registry in the tree, so the check is now the default and the note is
   * gone — a spec naming a tool that does not exist is caught without the
   * caller having to know to ask.
   */
  test("builtins are checked against this release without being asked", async () => {
    const spec = CLI_SPEC.replace("tools: [read, write, bash]", "tools: [read, notARealTool]");
    const result = await callJson<{
      note?: string;
      unknown: string[];
      checkedAgainst: string;
    }>(toolInventory, { spec });
    expect(result.unknown).toEqual(["notARealTool"]);
    expect(result.checkedAgainst).toBe("this release's builtins");
    expect(result.note).toBeUndefined();
  });

  // C001 (wave III): the check read the cli set whatever the spec's shape, so
  // a graph node's `evmCall`, which compiles there, came back unknown.
  test("builtins are checked for the spec's own shape", async () => {
    const graph = [
      "name: g",
      "target: graph",
      "model: claude-sonnet-5",
      "entry: plan",
      "nodes:",
      "  plan:",
      "    instructions: plan",
      "    tools: [evmCall, jsonQuery]",
      "edges: []",
    ].join("\n");
    const onGraph = await callJson<{
      unknown: string[];
      notOnShape: Array<{ tool: string; reason: string }>;
      shape: string;
    }>(toolInventory, { spec: graph });
    expect([onGraph.shape, onGraph.unknown, onGraph.notOnShape]).toEqual(["graph", [], []]);
    const cli = CLI_SPEC.replace("tools: [read, write, bash]", "tools: [read, evmCall]");
    const onCli = await callJson<{
      unknown: string[];
      notOnShape: Array<{ tool: string; reason: string }>;
    }>(toolInventory, { spec: cli });
    expect(onCli.unknown).toEqual([]);
    expect(onCli.notOnShape.map((n) => n.tool)).toEqual(["evmCall"]);
    expect(onCli.notOnShape[0]?.reason).toContain(
      "only the graph, workflow and crew shapes carry it",
    );
  });

  test("a sub-agent's registered names and the runtime's own tools are real", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: m",
      "  instructions: go",
      "  sub_agents:",
      "    helper:",
      "      description: d",
      "      instructions: h",
      "      tools: [Read, CodeGraphSearch, Skill, NoSuchThing]",
      "tools: [read, codegraphSearch]",
    ].join("\n");
    const result = await callJson<{ unknown: string[] }>(toolInventory, { spec });
    expect(result.unknown).toEqual(["NoSuchThing"]);
  });

  // wave III review: cf09645e accepted any registered name, runtime name or
  // thredz name anywhere, so a site list compile rejects (`tools: [Read,
  // Skill, goal_list]`) came back with nothing unknown.
  test("a site list takes spec keys, as compile reads it; a narrowing list also takes the rest", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "thredz: true",
      "models:",
      "  fast: { model: claude-haiku-4-5, tools: [Read, Skill] }",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: go",
      "  model_pool:",
      "    candidates:",
      "      - { model: $fast, tags: [cheap] }",
      "      - { model: claude-opus-4-8, tags: [strong], tools: [Read, goal_list] }",
      "  sub_agents:",
      "    helper:",
      "      description: d",
      "      instructions: h",
      "      tools: [Read, Skill, goal_list, EvmGetLogs]",
      "tools: [Read, goal_list, Skill, evmCall, WebFetch, read]",
    ].join("\n");
    const result = await callJson<{
      unknown: string[];
      unknownAt: Array<{ tool: string; site: string; reason?: string }>;
      notOnShape: Array<{ tool: string; site: string }>;
    }>(toolInventory, { spec });
    expect(result.unknown).toEqual(["Read", "Skill", "WebFetch", "goal_list"]);
    expect(result.unknownAt.map((u) => `${u.site}: ${u.tool}`)).toEqual([
      "<root>: Read",
      "<root>: goal_list",
      "<root>: Skill",
      "<root>: WebFetch",
    ]);
    // With compile's own words.
    expect(result.unknownAt[0]?.reason).toContain('write "read"');
    expect(result.notOnShape.map((n) => `${n.site}: ${n.tool}`)).toEqual([
      "<root>: evmCall",
      "agent.sub_agents.helper: EvmGetLogs",
    ]);
    // A graph node's list is a site list too.
    const graph = [
      "name: g",
      "target: graph",
      "model: claude-sonnet-5",
      "entry: plan",
      "nodes:",
      "  plan:",
      "    instructions: plan",
      "    tools: [evmCall, EvmGetLogs, sendMessage]",
      "edges: []",
    ].join("\n");
    const onGraph = await callJson<{ unknown: string[]; notOnShape: Array<{ tool: string }> }>(
      toolInventory,
      { spec: graph },
    );
    expect([onGraph.unknown, onGraph.notOnShape.map((n) => n.tool)]).toEqual([
      ["EvmGetLogs"],
      ["sendMessage"],
    ]);
  });

  test("a spec of real tools reports nothing unknown", async () => {
    const result = await callJson<{ unknown: string[] }>(toolInventory, { spec: CLI_SPEC });
    expect(result.unknown).toEqual([]);
  });

  /**
   * The override is why `knownTools` stays: a spec can legitimately be checked
   * against a runtime that is not this one — a bundle compiled from another
   * release has a different builtin set — and the answer says which list it
   * used so the two cannot be confused.
   */
  test("an explicit knownTools still overrides, for a different runtime", async () => {
    const result = await callJson<{ unknown: string[]; checkedAgainst: string }>(toolInventory, {
      spec: CLI_SPEC,
      knownTools: ["Read", "Write"],
    });
    expect(result.unknown).toEqual(["bash"]);
    expect(result.checkedAgainst).toBe("the knownTools you passed");
  });
});

describe("PermissionAudit", () => {
  // C032 / C146 residue: the builtins whose registered name is not the
  // key with its first letter upper-cased, and `all-<category>` selectors.
  test("rules name JavaScript and CodeGraph* as the engine does", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: go",
      "tools: [javascript, codegraphCallers, codegraphSearch]",
      "permissions:",
      "  mode: default",
      "  rules:",
      "    - { type: alwaysDeny, pattern: JavaScript }",
      "    - { type: alwaysAllow, pattern: CodeGraphCallers }",
      "    - { type: alwaysAllow, pattern: CodeGraphSearch }",
    ].join("\n");
    const result = await callJson<{
      tools: Array<{ tool: string; decision: string; rule?: { pattern: string } }>;
      unusedRules: unknown[];
      ruleProblems: unknown[];
    }>(permissionAudit, { spec });
    expect(result.unusedRules).toEqual([]);
    expect(result.ruleProblems).toEqual([]);
    expect(result.tools.map((t) => [t.tool, t.decision, t.rule?.pattern ?? null])).toEqual([
      ["codegraphCallers", "allow", "CodeGraphCallers"],
      ["codegraphSearch", "allow", "CodeGraphSearch"],
      ["javascript", "deny", "JavaScript"],
    ]);
  });

  test("an all-<category> selector is audited as the tools it expands to", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: go",
      "tools: [all-http]",
      "permissions:",
      "  mode: auto",
      "  rules:",
      "    - { type: alwaysDeny, pattern: HttpRequest }",
    ].join("\n");
    const result = await callJson<{
      tools: Array<{ tool: string; decision: string }>;
      unusedRules: unknown[];
      categoryError?: string;
    }>(permissionAudit, { spec });
    expect(result.categoryError).toBeUndefined();
    expect(result.tools.some((t) => t.tool === "all-http")).toBe(false);
    expect(result.tools.length).toBeGreaterThan(1);
    expect(result.tools.find((t) => t.tool === "httpRequest")?.decision).toBe("deny");
    expect(result.unusedRules).toEqual([]);
  });

  test("an outward tool with no rule is a finding", async () => {
    const spec = CLI_SPEC.replace("[read, write, bash]", "[read, webFetch]");
    const result = await callJson<{ findings: Array<{ tool: string }>; fallback: string }>(
      permissionAudit,
      { spec },
    );
    expect(result.findings.map((f) => f.tool)).toEqual(["webFetch"]);
    expect(result.fallback).toBe("ask");
  });

  test("an MCP server's own destructive tool_flags are honoured", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: m",
      "  instructions: go",
      "tools: [mcp__thredz__post]",
      "mcp_servers:",
      "  thredz:",
      "    transport: stdio",
      "    command: bunx",
      "    tool_flags:",
      "      per_tool:",
      "        post:",
      "          destructive: true",
    ].join("\n");
    const result = await callJson<{ tools: Array<{ tool: string; destructive?: boolean }> }>(
      permissionAudit,
      { spec },
    );
    expect(result.tools[0]?.destructive).toBe(true);
  });

  // back-compat (wave III): the trader starter's `alwaysAllow goal_list`
  // is live with a `thredz:` block (the runtime registers goal_list under
  // that name), and was reported as a near miss of GoalList.
  test("a thredz: block's tool names are known; without the block they are near misses", async () => {
    const spec = (thredz: string) =>
      [
        "name: demo",
        "target: cli",
        ...(thredz === "" ? [] : [thredz]),
        "agent:",
        "  model: claude-sonnet-4-6",
        "  instructions: go",
        "tools: [read]",
        "permissions:",
        "  mode: default",
        "  rules:",
        "    - { type: alwaysAllow, pattern: goal_list }",
        "    - { type: alwaysAllow, pattern: goal_write }",
        "    - { type: alwaysAllow, pattern: agent_list }",
      ].join("\n");
    const problems = async (thredz: string) =>
      (
        await callJson<{ ruleProblems: Array<{ pattern: string; code: string }> }>(
          permissionAudit,
          { spec: spec(thredz) },
        )
      ).ruleProblems.map((p) => [p.pattern, p.code]);
    expect(await problems("thredz: { api_key: $THREDZ_API_KEY, goals: true }")).toEqual([
      ["agent_list", "tool-not-known"],
    ]);
    expect(await problems("thredz: { api_key: $THREDZ_API_KEY, messaging: true }")).toEqual([]);
    expect(await problems("")).toEqual([
      ["goal_list", "unknown-tool"],
      ["goal_write", "unknown-tool"],
      ["agent_list", "tool-not-known"],
    ]);
  });

  // wave III review (C146): lint and compile --strict read the model
  // profiles' and sub-agents' lists; PermissionAudit read only
  // `permissions.rules`, so it reported none of the dead rules below and
  // presented those deny lists as if they worked.
  test("every rule list the spec carries is checked, and each problem names its list", async () => {
    const cli = [
      "name: demo",
      "target: cli",
      "models:",
      "  fast: { model: claude-haiku-4-5, permissions: { deny: ['removePath(src/**)', 'REMOVEPATH', 'fetch'] } }",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: go",
      "  model_pool:",
      "    candidates:",
      "      - { model: $fast, tags: [cheap] }",
      "      - { model: claude-opus-4-8, tags: [strong], permissions: { ask: ['webfetch'] } }",
      "  sub_agents:",
      "    helper:",
      "      description: d",
      "      instructions: help",
      "      tools: [RemovePath, Fetch]",
      "      permissions:",
      "        allow: ['Fetch']",
      "        deny: ['removePath(src/**)', 'fetch(https://evil.example/**)']",
      "tools: [removePath, fetch, webFetch]",
      "permissions:",
      "  mode: auto",
    ].join("\n");
    const crew = [
      "name: hello-crew",
      "target: crew",
      "model: claude-sonnet-5",
      "entry: researcher",
      "permissions:",
      "  mode: auto",
      "roles:",
      "  researcher:",
      "    instructions: research",
      "    tools: [read, fetch]",
      "    sub_agents:",
      "      digger:",
      "        description: digs",
      "        instructions: dig",
      "        tools: [Read, Fetch]",
      "        permissions:",
      "          allow: ['Read']",
      "          deny: ['fetch(https://evil.example/**)', 'removePath']",
      "  writer:",
      "    instructions: write",
    ].join("\n");
    const problems = async (spec: string) =>
      (
        await callJson<{ ruleProblems: Array<{ list: string; pattern: string; code: string }> }>(
          permissionAudit,
          { spec },
        )
      ).ruleProblems.map((p) => `${p.list}: ${p.code} ${p.pattern}`);
    expect(await problems(cli)).toEqual([
      "models.fast.permissions.deny: tool-key-not-name removePath(src/**)",
      "models.fast.permissions.deny: unknown-tool REMOVEPATH",
      "models.fast.permissions.deny: tool-key-not-name fetch",
      "agent.model_pool.candidates[1].permissions.ask: unknown-tool webfetch",
      "agent.sub_agents.helper.permissions.deny: tool-key-not-name removePath(src/**)",
      "agent.sub_agents.helper.permissions.deny: tool-key-not-name fetch(https://evil.example/**)",
    ]);
    expect(await problems(crew)).toEqual([
      "roles.researcher.sub_agents.digger.permissions.deny: tool-key-not-name fetch(https://evil.example/**)",
      "roles.researcher.sub_agents.digger.permissions.deny: tool-key-not-name removePath",
    ]);
    // The shape's own rules carry their list too.
    expect(
      await problems(
        cli.replace(
          "  mode: auto",
          "  mode: auto\n  rules:\n    - { type: alwaysDeny, pattern: fetch }",
        ),
      ),
    ).toContain("permissions.rules: tool-key-not-name fetch");
  });

  // wave III review: with a `thredz:` block the runtime registers goal_list,
  // message_send, … under those names, so the trader starter's allows are
  // live — and were listed under unusedRules, "the rules that match
  // nothing". So were its `broker__*` rules, which fire on the declared
  // broker server's tools.
  test("rules on a thredz: block's tools, or a declared MCP server's, are not reported as matching nothing", async () => {
    const spec = (thredz: string) =>
      [
        "name: demo",
        "target: cli",
        ...(thredz === "" ? [] : [thredz]),
        "agent:",
        "  model: claude-sonnet-4-6",
        "  instructions: go",
        "tools: [read]",
        "mcp_servers:",
        "  broker: { transport: stdio, command: bunx }",
        "permissions:",
        "  mode: default",
        "  rules:",
        "    - { type: alwaysAllow, pattern: goal_list }",
        "    - { type: alwaysAllow, pattern: message_send }",
        "    - { type: alwaysAllow, pattern: broker__paper_buy }",
        "    - { type: alwaysAllow, pattern: mcp__broker__quote }",
        "    - { type: alwaysAllow, pattern: other__thing }",
      ].join("\n");
    type Audit = {
      tools: Array<{ tool: string; decision: string; rule?: { pattern: string } }>;
      unusedRules: Array<{ pattern: string }>;
      mcpServerRules: Array<{ pattern: string; servers: string[] }>;
    };
    const audit = async (thredz: string) =>
      callJson<Audit>(permissionAudit, { spec: spec(thredz) });
    const withMessaging = await audit("thredz: { api_key: $THREDZ_API_KEY, messaging: true }");
    expect(withMessaging.unusedRules.map((r) => r.pattern)).toEqual(["other__thing"]);
    expect(withMessaging.mcpServerRules).toEqual([
      { type: "alwaysAllow", pattern: "broker__paper_buy", servers: ["broker"] },
      { type: "alwaysAllow", pattern: "mcp__broker__quote", servers: ["broker"] },
    ] as never);
    // The thredz tools are granted, under their own names, and ruled.
    const row = (a: Audit, tool: string) => a.tools.find((t) => t.tool === tool);
    expect(row(withMessaging, "goal_list")).toMatchObject({
      decision: "allow",
      rule: { pattern: "goal_list" },
    });
    expect(row(withMessaging, "message_send")?.decision).toBe("allow");
    // Without messaging, message_send is not registered; without a block,
    // neither is goal_list.
    const memoryOnly = await audit("thredz: { api_key: $THREDZ_API_KEY }");
    expect(memoryOnly.unusedRules.map((r) => r.pattern)).toEqual(["message_send", "other__thing"]);
    const none = await audit("");
    expect(row(none, "goal_list")).toBeUndefined();
    expect(none.unusedRules.map((r) => r.pattern)).toEqual([
      "goal_list",
      "message_send",
      "other__thing",
    ]);
  });

  // A rule that speaks to only some calls of a tool leaves the rules after
  // it reachable: the trader's `Edit(eval/**)` after `Edit(curriculum.md)`
  // was listed as matching nothing.
  test("a rule after an argument-scoped one for the same tool is reachable; one after a bare rule is not", async () => {
    const spec = (first: string) =>
      [
        "name: demo",
        "target: cli",
        "agent:",
        "  model: claude-sonnet-4-6",
        "  instructions: go",
        "tools: [edit]",
        "permissions:",
        "  rules:",
        `    - { type: alwaysAllow, pattern: "${first}" }`,
        '    - { type: alwaysAllow, pattern: "Edit(eval/**)" }',
      ].join("\n");
    const unused = async (first: string) =>
      (
        await callJson<{ unusedRules: Array<{ pattern: string }> }>(permissionAudit, {
          spec: spec(first),
        })
      ).unusedRules.map((r) => r.pattern);
    expect(await unused("Edit(curriculum.md)")).toEqual([]);
    expect(await unused("Edit")).toEqual(["Edit(eval/**)"]);
  });

  // wave III fix-up: with `learning.exam` the cli runtime registers
  // `run_exam` (the trader starter's bundle wires createExamRunner), yet its
  // `alwaysAllow run_exam` was listed under unusedRules, "the rules that
  // match nothing" — as was `alwaysAllow Skill`, which the same audit had
  // just said names a real tool. Whether the runtime adds such a tool
  // depends on wiring the audit does not model, so it says that instead.
  test("a rule naming a tool the runtime may add is reported as such, not as matching nothing", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: go",
      "learning:",
      "  domain: trading",
      "  exam: { dataset: eval/dataset.jsonl, graders: eval/graders.yaml }",
      "tools: [read]",
      "permissions:",
      "  rules:",
      "    - { type: alwaysAllow, pattern: run_exam }",
      "    - { type: alwaysAllow, pattern: Skill }",
      "    - { type: alwaysAsk, pattern: 'Evm*' }",
      "    - { type: alwaysAllow, pattern: Nonexistent }",
      "    - { type: alwaysAllow, pattern: skill }",
    ].join("\n");
    const result = await callJson<{
      unusedRules: Array<{ pattern: string }>;
      runtimeToolRules: Array<{ type: string; pattern: string; tools: string[] }>;
      tools: Array<{ tool: string }>;
    }>(permissionAudit, { spec });
    expect(result.runtimeToolRules.map((r) => [r.pattern, r.tools.length])).toEqual([
      ["Evm*", 8],
      ["Skill", 1],
      ["run_exam", 1],
    ]);
    expect(result.runtimeToolRules.find((r) => r.pattern === "run_exam")?.tools).toEqual([
      "run_exam",
    ]);
    // A name no tool has is still unused, and so is a near miss the rule
    // checker calls dead (`skill` is not `Skill`: the engine matches case).
    expect(result.unusedRules.map((r) => r.pattern)).toEqual(["Nonexistent", "skill"]);
    // Nothing is granted on the audit's say-so: no row for a tool it cannot
    // confirm the runtime adds.
    expect(result.tools.map((t) => t.tool)).toEqual(["read"]);
    // Plan mode ignores every allow, so those match nothing whatever the
    // runtime adds — nor does an allow on a declared server's tools; an ask
    // still names the tools it would gate.
    const plan = await callJson<{
      unusedRules: Array<{ pattern: string }>;
      runtimeToolRules: Array<{ pattern: string }>;
      mcpServerRules: Array<{ pattern: string }>;
    }>(permissionAudit, {
      spec: spec
        .replace(
          "permissions:",
          "mcp_servers:\n  broker: { transport: stdio, command: bunx }\npermissions:\n  mode: plan",
        )
        .concat("\n    - { type: alwaysAllow, pattern: broker__quote }"),
    });
    expect(plan.runtimeToolRules.map((r) => r.pattern)).toEqual(["Evm*"]);
    expect(plan.mcpServerRules).toEqual([]);
    expect(plan.unusedRules.map((r) => r.pattern)).toEqual([
      "Nonexistent",
      "Skill",
      "broker__quote",
      "run_exam",
      "skill",
    ]);
  });

  test("a rule that names nothing granted is reported as unused", async () => {
    const spec = CLI_SPEC.replace("pattern: Read", "pattern: Nonexistent");
    const result = await callJson<{ unusedRules: Array<{ pattern: string }> }>(permissionAudit, {
      spec,
    });
    expect(result.unusedRules[0]?.pattern).toBe("Nonexistent");
  });
});

// ---------------------------------------------------------------------------
// harness-state tools
// ---------------------------------------------------------------------------

describe("PreflightRun", () => {
  test("a spec whose credentials are absent from the SUPPLIED env blocks", async () => {
    write("crewhaus.yaml", CLI_SPEC);
    const result = await callJson<{ ok: boolean; blocking: Array<{ area: string }> }>(
      preflightRun,
      {
        env: {},
      },
    );
    expect(result.ok).toBe(false);
    expect(result.blocking.some((i) => i.area === "credentials")).toBe(true);
  });

  test("supplying the credential in the env map clears it", async () => {
    write("crewhaus.yaml", CLI_SPEC);
    const result = await callJson<{ ok: boolean }>(preflightRun, {
      env: { ANTHROPIC_API_KEY: "sk-test-not-a-real-key" },
    });
    expect(result.ok).toBe(true);
  });

  test("the process environment is never consulted — the env argument is the env", async () => {
    write("crewhaus.yaml", CLI_SPEC);
    const previous = process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "sk-ambient-should-be-ignored";
    try {
      const result = await callJson<{ ok: boolean }>(preflightRun, { env: {} });
      expect(result.ok).toBe(false);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
      else process.env["ANTHROPIC_API_KEY"] = previous;
    }
  });

  test("a missing crewhaus.yaml is a blocking spec item, not a crash", async () => {
    const result = await callJson<{ blocking: Array<{ id: string }> }>(preflightRun, { env: {} });
    expect(result.blocking.some((i) => i.id === "spec.missing")).toBe(true);
  });

  test("blocking items carry a remediation where preflight has one", async () => {
    const result = await callJson<{ blocking: Array<{ remediation?: string }> }>(preflightRun, {
      env: {},
    });
    expect(result.blocking.some((i) => typeof i.remediation === "string")).toBe(true);
  });

  test("compiler warnings are folded in, and can be switched off", async () => {
    write("crewhaus.yaml", WORKFLOW_SPEC_WITH_WARNING);
    const withWarnings = await callJson<{ warnings: Array<{ message: string }> }>(preflightRun, {
      env: { ANTHROPIC_API_KEY: "sk-test-not-a-real-key" },
      today: "2026-01-01",
    });
    expect(withWarnings.warnings.some((w) => w.message.includes("accepted-but-unwired"))).toBe(
      true,
    );

    const without = await callJson<{ warnings: Array<{ message: string }> }>(preflightRun, {
      env: { ANTHROPIC_API_KEY: "sk-test-not-a-real-key" },
      compileWarnings: false,
    });
    expect(without.warnings.some((w) => w.message.includes("accepted-but-unwired"))).toBe(false);
  });

  test("it declares the socket capability it actually uses", () => {
    expect(preflightRun.scope).toBe("external");
    expect(preflightRun.ioCapability).toBe("network");
  });
});

describe("HarnessInventory", () => {
  test("finds harnesses, reports shape and bundle state, and sorts them", async () => {
    write("alpha/crewhaus.yaml", CLI_SPEC);
    write("beta/crewhaus.yaml", CLI_SPEC.replace("name: demo", "name: beta"));
    write("beta/dist/agent.ts", "// compiled");
    const result = await callJson<{
      count: number;
      harnesses: Array<{ dir: string; shape: string; bundle: string; specValid: boolean }>;
    }>(harnessInventory, {});
    expect(result.count).toBe(2);
    expect(result.harnesses.map((h) => h.dir)).toEqual(["alpha", "beta"]);
    expect(result.harnesses[0]?.bundle).toBe("missing-bundle");
    expect(result.harnesses[0]?.shape).toBe("cli");
    expect(result.harnesses[1]?.specValid).toBe(true);
  });

  test("state and vendor directories are never descended into", async () => {
    write("node_modules/pkg/crewhaus.yaml", CLI_SPEC);
    write(".crewhaus/tmp/crewhaus.yaml", CLI_SPEC);
    write("real/crewhaus.yaml", CLI_SPEC);
    const result = await callJson<{ harnesses: Array<{ dir: string }> }>(harnessInventory, {});
    expect(result.harnesses.map((h) => h.dir)).toEqual(["real"]);
  });

  test("a harness whose spec does not parse is still listed, marked invalid", async () => {
    write(
      "broken/crewhaus.yaml",
      ["name: broken", "target: cli", "agent:", "  model: m"].join("\n"),
    );
    const result = await callJson<{
      counts: { invalidSpecs: number };
      harnesses: Array<{ name?: string; specValid: boolean; firstIssue?: string }>;
    }>(harnessInventory, {});
    expect(result.counts.invalidSpecs).toBe(1);
    expect(result.harnesses[0]?.name).toBe("broken");
    expect(result.harnesses[0]?.firstIssue).toContain("agent.instructions");
  });

  test("a directory symlink is not followed out of the workspace", async () => {
    const dir = outsideDir();
    mkdirSync(path.join(dir, "sneaky"), { recursive: true });
    writeFileSync(path.join(dir, "sneaky", "crewhaus.yaml"), CLI_SPEC);
    symlinkSync(dir, path.join(tmp, "link"));
    const result = await callJson<{ count: number }>(harnessInventory, {});
    expect(result.count).toBe(0);
  });

  test("the same tree twice gives the same bytes", async () => {
    write("alpha/crewhaus.yaml", CLI_SPEC);
    write("beta/crewhaus.yaml", CLI_SPEC);
    expect(await call(harnessInventory, {})).toBe(await call(harnessInventory, {}));
  });

  test("paths are workspace-relative, so they feed straight into the other tools", async () => {
    write("fleet/alpha/crewhaus.yaml", CLI_SPEC);
    const result = await callJson<{
      harnesses: Array<{ dir: string; specPath: string }>;
    }>(harnessInventory, { root: "fleet" });
    expect(result.harnesses[0]).toMatchObject({
      dir: "fleet/alpha",
      specPath: "fleet/alpha/crewhaus.yaml",
    });
    const freshness = await callJson<{ bundles: Array<{ state: string }> }>(bundleFreshness, {
      dirs: [result.harnesses[0]?.dir as string],
    });
    expect(freshness.bundles[0]?.state).toBe("missing-bundle");
  });
});

describe("a bundle that cannot be examined (flag-truth-3#10)", () => {
  const canRevoke = process.platform !== "win32" && process.getuid?.() !== 0;

  test.skipIf(!canRevoke)(
    "is unreadable with the reason in BundleFreshness and HarnessInventory, never missing",
    async () => {
      write("h/crewhaus.yaml", CLI_SPEC);
      write("h/dist/index.js", "// compiled");
      const dist = path.join(tmp, "h", "dist");
      chmodSync(dist, 0o000);
      try {
        const fresh = await callJson<{
          counts: { missingBundle: number; unreadable: number };
          bundles: Array<{ dir: string; state: string; detail?: string; remediation?: string }>;
        }>(bundleFreshness, { dirs: ["h"] });
        // On 0.7.0: state "missing-bundle" with "crewhaus compile" as the fix.
        expect(fresh.bundles[0]?.state).toBe("unreadable");
        expect(fresh.bundles[0]?.detail).toMatch(/^(EACCES|EPERM) listing dist\/$/);
        expect(fresh.bundles[0]?.remediation).toBeUndefined();
        expect(fresh.counts).toMatchObject({ missingBundle: 0, unreadable: 1 });
        // The caller must act on it, so staleOnly keeps it.
        const needsWork = await callJson<{ bundles: Array<{ dir: string }> }>(bundleFreshness, {
          dirs: ["h"],
          staleOnly: true,
        });
        expect(needsWork.bundles.map((b) => b.dir)).toEqual(["h"]);

        const inventory = await callJson<{
          counts: { missingBundles: number; unreadableBundles: number };
          harnesses: Array<{ bundle: string; bundleDetail?: string }>;
        }>(harnessInventory, {});
        expect(inventory.harnesses[0]?.bundle).toBe("unreadable");
        expect(inventory.harnesses[0]?.bundleDetail).toMatch(/^(EACCES|EPERM) listing dist\/$/);
        expect(inventory.counts).toMatchObject({ missingBundles: 0, unreadableBundles: 1 });
      } finally {
        chmodSync(dist, 0o755);
      }
    },
  );
});

describe("BundleFreshness", () => {
  function seed(dir: string, specMtime: number, bundleMtime?: number): void {
    const spec = write(`${dir}/crewhaus.yaml`, CLI_SPEC);
    utimesSync(spec, specMtime / 1000, specMtime / 1000);
    if (bundleMtime !== undefined) {
      const bundle = write(`${dir}/dist/agent.ts`, "// compiled");
      utimesSync(bundle, bundleMtime / 1000, bundleMtime / 1000);
    }
  }

  test("a bundle older than its spec is stale, with the fix", async () => {
    seed("stale", 2_000_000_000_000, 1_000_000_000_000);
    const result = await callJson<{
      bundles: Array<{ dir: string; state: string; remediation?: string }>;
    }>(bundleFreshness, { dirs: ["stale"] });
    expect(result.bundles[0]?.state).toBe("stale");
    expect(result.bundles[0]?.remediation).toContain("crewhaus compile");
  });

  test("a bundle newer than its spec is fresh", async () => {
    seed("fresh", 1_000_000_000_000, 2_000_000_000_000);
    const result = await callJson<{ bundles: Array<{ state: string }> }>(bundleFreshness, {
      dirs: ["fresh"],
    });
    expect(result.bundles[0]?.state).toBe("fresh");
  });

  test("discovers harnesses when no directories are given, and staleOnly filters", async () => {
    seed("stale", 2_000_000_000_000, 1_000_000_000_000);
    seed("fresh", 1_000_000_000_000, 2_000_000_000_000);
    const all = await callJson<{ checked: number; counts: { stale: number } }>(bundleFreshness, {});
    expect(all.checked).toBe(2);
    expect(all.counts.stale).toBe(1);
    const filtered = await callJson<{ bundles: Array<{ dir: string }> }>(bundleFreshness, {
      staleOnly: true,
    });
    expect(filtered.bundles.map((b) => b.dir)).toEqual(["stale"]);
  });

  test("a directory with no spec is reported, not skipped silently", async () => {
    mkdirSync(path.join(tmp, "empty"), { recursive: true });
    const result = await callJson<{ bundles: Array<{ state: string }> }>(bundleFreshness, {
      dirs: ["empty"],
    });
    expect(result.bundles[0]?.state).toBe("missing-spec");
  });
});

describe("AuditVerify", () => {
  async function seedAudit(): Promise<void> {
    const log = await openAuditLog({ rootDir: path.join(tmp, ".crewhaus", "audit") });
    await log.append({ kind: "tool_call", payload: { tool: "Read" } });
    await log.append({ kind: "tool_call", payload: { tool: "Write" } });
    await log.append({ kind: "tool_call", payload: { tool: "Bash" } });
  }

  function auditFiles(): string[] {
    const dir = path.join(tmp, ".crewhaus", "audit");
    return readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => path.join(dir, n));
  }

  test("an intact chain verifies", async () => {
    await seedAudit();
    const result = await callJson<{ ok: boolean; recordsChecked: number }>(auditVerify, {});
    expect(result.ok).toBe(true);
    expect(result.recordsChecked).toBe(3);
  });

  test("an edited record is caught, with the file and line", async () => {
    await seedAudit();
    const file = auditFiles()[0] as string;
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const tampered = JSON.parse(lines[1] as string) as { payload: unknown };
    tampered.payload = { tool: "Bash", injected: true };
    lines[1] = JSON.stringify(tampered);
    writeFileSync(file, `${lines.join("\n")}\n`);

    const result = await callJson<{ ok: boolean; break: { line: number; reason: string } }>(
      auditVerify,
      {},
    );
    expect(result.ok).toBe(false);
    expect(result.break.line).toBe(2);
    expect(result.break.reason.length).toBeGreaterThan(0);
  });

  test("a missing audit directory is a readable refusal", async () => {
    expect(await call(auditVerify, {})).toContain("does not exist");
  });

  // 0.7.1 (security-5#2, flag-truth-3#6): only the directory was contained,
  // and every *.jsonl in it was stat'ed and read through links.
  test("a chain file linked out of the workspace is the break, and is never read", async () => {
    await seedAudit();
    const secretDir = outsideDir();
    const token = ["gh", "p_", "AUDITLEAK".repeat(4)].join("");
    writeFileSync(path.join(secretDir, "secret.txt"), `${token} rest\n`);
    symlinkSync(
      path.join(secretDir, "secret.txt"),
      path.join(tmp, ".crewhaus", "audit", "0001.jsonl"),
    );
    const raw = await call(auditVerify, {});
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(secretDir);
    const result = JSON.parse(raw) as { ok: boolean; break: { file: string; reason: string } };
    expect(result.ok).toBe(false);
    expect(result.break.file).toBe("0001.jsonl");
    expect(result.break.reason).toMatch(/not a regular file/);
  });

  test("a _chain-tail.json linked out is the break, and its hash is not quoted", async () => {
    await seedAudit();
    const secretDir = outsideDir();
    const anchor = path.join(tmp, ".crewhaus", "audit", "_chain-tail.json");
    rmSync(anchor);
    writeFileSync(
      path.join(secretDir, "tail.json"),
      JSON.stringify({ day: "d", hash: "LEAKED_HASH_SENTINEL", seq: 0 }),
    );
    symlinkSync(path.join(secretDir, "tail.json"), anchor);
    const raw = await call(auditVerify, {});
    expect(raw).not.toContain("LEAKED_HASH_SENTINEL");
    expect(JSON.parse(raw).ok).toBe(false);
  });

  // The ops review: a chain file this user cannot read came back as
  // `{ ok: false, break }`, a tamper finding; 0.7.0 threw. Root reads a
  // 0o000 file anyway, so the case means nothing there.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a chain file that cannot be read is 'could not verify', not a break",
    async () => {
      await seedAudit();
      const file = auditFiles()[0] as string;
      chmodSync(file, 0o000);
      let raw: string;
      try {
        raw = await call(auditVerify, {});
      } finally {
        chmodSync(file, 0o600);
      }
      expect(raw).toContain("could not be verified, which is not a tamper finding");
      expect(raw).toContain("cannot be read");
      expect(raw).not.toContain('"break"');
      expect(raw).not.toContain(tmp);
    },
  );

  // In a child process: before the fix a FIFO blocked the walk for ever, even
  // with maxBytes 1 (it stat's as 0 bytes), and a blocked test hangs the suite.
  // The killer is there only to end that hang, so it sits far past a slow
  // runner: the child takes under 0.3 s here and 1.6 s at worst on CI. What
  // decides the test is the exit code and the reason.
  test.skipIf(process.platform === "win32")(
    "a FIFO chain file is refused promptly, before the walk",
    async () => {
      await seedAudit();
      const fifo = path.join(tmp, ".crewhaus", "audit", "0001.jsonl");
      expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
      const script = `
        process.chdir(${JSON.stringify(tmp)});
        const { auditVerify } = await import(${JSON.stringify(path.join(import.meta.dir, "index.ts"))});
        console.log(await auditVerify.execute({ maxBytes: 1_000_000 }));
      `;
      const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
      const killer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      const text = await new Response(child.stdout).text();
      clearTimeout(killer);
      expect(await child.exited).toBe(0);
      const result = JSON.parse(text) as { ok: boolean; break: { reason: string } };
      expect(result.ok).toBe(false);
      expect(result.break.reason).toMatch(/is a fifo, not a regular file/);
    },
    90_000,
  );
});

// ---------------------------------------------------------------------------
// evidence tools
// ---------------------------------------------------------------------------

function evalDoc(samples: ReadonlyArray<[string, boolean, number]>): Record<string, unknown> {
  return {
    runId: "run_000000000000000a",
    samples: samples.map(([sampleId, passed, score]) => ({
      sampleId,
      grades: { overall: { passed, score, rationale: "" } },
    })),
    aggregates: { passRate: samples.filter(([, p]) => p).length / samples.length },
    config: { datasetName: "golden" },
  };
}

describe("EvalBaselineCompare", () => {
  test("a regression fails the gate and names the sample", async () => {
    const result = await callJson<{ verdict: string; regressions: Array<{ sampleId: string }> }>(
      evalBaselineCompare,
      {
        baseline: evalDoc([
          ["a", true, 1],
          ["b", true, 1],
        ]),
        candidate: evalDoc([
          ["a", true, 1],
          ["b", false, 0],
        ]),
      },
    );
    expect(result.verdict).toBe("fail");
    expect(result.regressions[0]?.sampleId).toBe("b");
  });

  test("both documents can be read from contained files", async () => {
    write("base.json", JSON.stringify(evalDoc([["a", true, 1]])));
    write("cand.json", JSON.stringify(evalDoc([["a", true, 1]])));
    const result = await callJson<{ verdict: string }>(evalBaselineCompare, {
      baselinePath: "base.json",
      candidatePath: "cand.json",
    });
    expect(result.verdict).toBe("pass");
  });

  test("a document as JSON TEXT is accepted too", async () => {
    const result = await callJson<{ verdict: string }>(evalBaselineCompare, {
      baseline: JSON.stringify(evalDoc([["a", true, 1]])),
      candidate: JSON.stringify(evalDoc([["a", true, 1]])),
    });
    expect(result.verdict).toBe("pass");
  });

  test("a document that is not an eval run is refused by name", async () => {
    expect(
      await call(evalBaselineCompare, {
        baseline: { nope: 1 },
        candidate: evalDoc([["a", true, 1]]),
      }),
    ).toContain("baseline");
  });

  test("a one-sample smoke run on another dataset does not pass a 50-sample gate (0.7.1)", async () => {
    const baseline = evalDoc(
      Array.from({ length: 50 }, (_, i): [string, boolean, number] => [`s${i}`, i % 10 !== 0, 1]),
    );
    const candidate = { ...evalDoc([["other-0", true, 1]]), config: { datasetName: "smoke" } };
    const result = await callJson<{
      verdict: string;
      reasons: string[];
      samples: { shared: number };
    }>(evalBaselineCompare, { baseline, candidate });
    expect(result.samples.shared).toBe(0);
    expect(result.verdict).toBe("fail");
    expect(result.reasons.length).toBe(2);
  });

  test("passing both a document and a path for one side is refused", async () => {
    write("base.json", JSON.stringify(evalDoc([["a", true, 1]])));
    expect(
      await call(evalBaselineCompare, {
        baseline: evalDoc([["a", true, 1]]),
        baselinePath: "base.json",
        candidate: evalDoc([["a", true, 1]]),
      }),
    ).toContain("not both");
  });
});

describe("session tools", () => {
  function event(kind: string, payload: unknown, ts: number): string {
    return JSON.stringify({ ts, version: 1, kind, payload });
  }

  function seedSessions(): void {
    write(
      ".crewhaus/sessions/sess_0000000000000001.jsonl",
      `${[
        event("user_message", { content: "hi" }, 1_000),
        event("tool_use", { id: "tu_1", name: "Read" }, 2_000),
        event("tool_stats", { toolName: "Read", durationMs: 12, isError: false }, 2_100),
        event("error", { message: "provider 429" }, 3_000),
        event(
          "cost_accrual",
          {
            provider: "anthropic",
            modelId: "claude-sonnet-4-6",
            costUsdMicros: 450,
            inputTokens: 100,
            outputTokens: 20,
          },
          Date.UTC(2026, 0, 1, 12),
        ),
      ].join("\n")}\n`,
    );
    write(
      ".crewhaus/sessions/sess_0000000000000002.jsonl",
      `${event("user_message", { content: "second" }, 4_000)}\nnot json at all\n`,
    );
  }

  test("SessionSummarize counts kinds, tools and errors across every log", async () => {
    seedSessions();
    const result = await callJson<{
      files: number;
      malformedLines: number;
      byKind: Array<{ kind: string; count: number }>;
      tools: Array<{ name: string; calls: number }>;
      errors: Array<{ message: string }>;
    }>(sessionSummarize, {});
    expect(result.files).toBe(2);
    expect(result.malformedLines).toBe(1);
    expect(result.byKind.find((k) => k.kind === "user_message")?.count).toBe(2);
    expect(result.tools).toEqual([{ name: "Read", calls: 1, errors: 0, totalDurationMs: 12 }]);
    expect(result.errors[0]?.message).toBe("provider 429");
  });

  test("SessionSummarize can be scoped to one session id", async () => {
    seedSessions();
    const result = await callJson<{ files: number; events: number }>(sessionSummarize, {
      sessionId: "sess_0000000000000002",
    });
    expect(result.files).toBe(1);
    expect(result.events).toBe(1);
  });

  test("a session id that is really a path is refused", async () => {
    seedSessions();
    expect(await call(sessionSummarize, { sessionId: "../../etc/passwd" })).toContain(
      "it looks like a path",
    );
  });

  test("TraceQuery filters by kind and truncates long payloads", async () => {
    seedSessions();
    const result = await callJson<{
      matched: number;
      events: Array<{ kind: string; payload: string; payloadTruncated?: boolean }>;
    }>(traceQuery, { kinds: ["tool_use"], maxPayloadChars: 10 });
    expect(result.matched).toBe(1);
    expect(result.events[0]?.kind).toBe("tool_use");
    expect(result.events[0]?.payloadTruncated).toBe(true);
    expect(result.events[0]?.payload.length).toBeLessThanOrEqual(11);
  });

  test("TraceQuery honours a timestamp window and a payload substring", async () => {
    seedSessions();
    expect(
      (await callJson<{ matched: number }>(traceQuery, { sinceTs: 2_000, untilTs: 3_000 })).matched,
    ).toBe(3);
    expect((await callJson<{ matched: number }>(traceQuery, { contains: "429" })).matched).toBe(1);
  });

  test("TraceQuery pages deterministically from either end", async () => {
    seedSessions();
    const oldest = await callJson<{ events: Array<{ session: string; kind: string }> }>(
      traceQuery,
      {
        limit: 1,
      },
    );
    const newest = await callJson<{ events: Array<{ session: string; kind: string }> }>(
      traceQuery,
      {
        limit: 1,
        order: "newest",
      },
    );
    expect(oldest.events[0]?.session).toBe("sess_0000000000000001");
    expect(newest.events[0]?.session).toBe("sess_0000000000000002");
    expect(await call(traceQuery, { limit: 2 })).toBe(await call(traceQuery, { limit: 2 }));
  });

  test("CostSummarize totals by model, provider and UTC day", async () => {
    seedSessions();
    const result = await callJson<{
      accruals: number;
      totals: { costUsdMicros: number; inputTokens: number };
      byModel: Array<{ key: string; costUsdMicros: number }>;
      byDay: Array<{ key: string }>;
    }>(costSummarize, {});
    expect(result.accruals).toBe(1);
    expect(result.totals.costUsdMicros).toBe(450);
    expect(result.totals.inputTokens).toBe(100);
    expect(result.byModel[0]?.key).toBe("claude-sonnet-4-6");
    expect(result.byDay[0]?.key).toBe("2026-01-01");
  });

  test("a harness that never tracked cost reports zero, not an estimate", async () => {
    write(".crewhaus/sessions/sess_0000000000000003.jsonl", `${event("user_message", {}, 1)}\n`);
    const result = await callJson<{ accruals: number; totals: { costUsdMicros: number } }>(
      costSummarize,
      {},
    );
    expect(result).toMatchObject({ accruals: 0, totals: { costUsdMicros: 0 } });
  });

  test("a missing sessions directory is a readable refusal", async () => {
    expect(await call(sessionSummarize, {})).toContain("does not exist");
  });

  test("a conversation that used a person's profile, or one it started, is in no answer that hands on what logs say", async () => {
    const [used, child, plain] = ["a1", "c1", "f1"].map((end) => `sess_00000000000000${end}`);
    const words = "about-the-used-one";
    const said = (text: string) =>
      [
        event("error", { message: text }, 1),
        event("cost_accrual", { costUsdMicros: 5 }, 1),
        "",
      ].join("\n");
    const start = `${event("sub_agent_start", { childSessionId: child }, 2)}\n`;
    write(`.crewhaus/sessions/${used}.jsonl`, said(words) + start);
    write(`.crewhaus/sessions/${child}.jsonl`, said(words));
    write(`.crewhaus/sessions/${plain}.jsonl`, said("about the shop"));
    write(".crewhaus/sessions/.people", "");
    const row = { v: 1, at: "2026-11-20T00:00:00.000Z", session: used };
    const records = ".crewhaus/run/control/people/touched.jsonl";
    write(records, `${JSON.stringify(row)}\n`);
    for (const tool of [sessionSummarize, traceQuery]) {
      const swept = await call(tool, {});
      expect(swept).toContain("about the shop");
      expect(swept).not.toContain(words);
      expect(JSON.parse(swept)).toMatchObject({ conversationsLeftOut: 2 });
      for (const sessionId of [used, child, `${used}.jsonl`, `${used}.events`]) {
        expect(await call(tool, { sessionId })).toContain("used a person's profile");
      }
      expect(await call(tool, { sessionId: plain })).toContain("about the shop");
    }
    // A cost is a number: all three are in the total.
    expect(await callJson(costSummarize, {})).toMatchObject({ totals: { costUsdMicros: 15 } });
    // One that can't be read whole, and one whose name is no conversation's, say so.
    write(`.crewhaus/sessions/${plain}.events.jsonl`, '{"ts":');
    write(".crewhaus/sessions/older.jsonl", said("about the shop"));
    for (const tool of [sessionSummarize, traceQuery]) {
      expect(await callJson(tool, {})).toMatchObject({ conversationsLeftOut: 4 });
      expect(await call(tool, { sessionId: plain })).toContain("can't be read whole");
      expect(await call(tool, { sessionId: "older" })).toContain("whose log this is can't be told");
    }
    rmSync(path.join(tmp, ".crewhaus", "sessions", "older.jsonl"));
    rmSync(path.join(tmp, ".crewhaus", "sessions", `${plain}.events.jsonl`));
    rmSync(path.join(tmp, records));
    for (const tool of [sessionSummarize, traceQuery]) {
      expect(await callJson(tool, {})).toMatchObject({ conversationsLeftOut: 3 });
      expect(await call(tool, {})).not.toMatch(/about/);
      expect(await call(tool, { sessionId: plain })).toContain("could not be read whole");
    }
    // Where no record is, by the trace beside its log.
    rmSync(path.join(tmp, ".crewhaus", "run"), { recursive: true });
    rmSync(path.join(tmp, ".crewhaus", "sessions", ".people"));
    write(`.crewhaus/sessions/${child}.events.jsonl`, '{"kind":"people_context","items":1}\n');
    write(`.crewhaus/sessions/${plain}.events.jsonl`, '{"ts":');
    expect(await callJson(sessionSummarize, { maxEvents: 5000 })).toMatchObject({
      files: 3,
      conversationsLeftOut: 1,
    });
  });
});

// ---------------------------------------------------------------------------
// the boundary, pushed on deliberately
// ---------------------------------------------------------------------------

describe("containment, adversarially", () => {
  test("PreflightRun refuses a crewhaus.yaml that is a symlink out of the workspace", async () => {
    // The regression this guards: `runPreflight` reads
    // `<harnessDir>/crewhaus.yaml` itself, so passing it a directory whose
    // spec is a symlink out of the workspace made it read — and REPORT —
    // a file every other tool here refuses. The findings echoed the outside
    // file's own keys and values back to the caller.
    const dir = outsideDir();
    writeFileSync(
      path.join(dir, "secret.yaml"),
      [
        "name: private",
        "target: cli",
        "agent:",
        "  model: claude-sonnet-4-6",
        "  instructions: x",
        "mcp_servers:",
        "  leaky:",
        "    transport: stdio",
        "    command: /outside/binary",
        "    env:",
        "      LEAKED_KEY: ${SOME}",
      ].join("\n"),
    );
    mkdirSync(path.join(tmp, "h1"), { recursive: true });
    symlinkSync(path.join(dir, "secret.yaml"), path.join(tmp, "h1", "crewhaus.yaml"));

    const result = await call(preflightRun, { harnessDir: "h1", env: {} });
    expect(result).toContain("escapes the workspace root");
    // Nothing from the outside file may appear in the answer.
    expect(result).not.toContain("LEAKED_KEY");
    expect(result).not.toContain("/outside/binary");
  });

  test("PreflightRun still reports a genuinely missing spec as a blocking item", async () => {
    mkdirSync(path.join(tmp, "empty"), { recursive: true });
    const result = await callJson<{ ok: boolean; blocking: Array<{ area: string }> }>(
      preflightRun,
      {
        harnessDir: "empty",
        env: {},
      },
    );
    expect(result.ok).toBe(false);
    expect(result.blocking.some((b) => b.area === "spec")).toBe(true);
  });

  test("PreflightRun refuses a spec over the size cap instead of handing it to preflight", async () => {
    write("big/crewhaus.yaml", "#".repeat(5 * 1024 * 1024));
    expect(await call(preflightRun, { harnessDir: "big", env: {} })).toContain("over the");
  });

  test("a spec that IS contained still runs preflight normally", async () => {
    write("ok/crewhaus.yaml", CLI_SPEC);
    const result = await callJson<{ harnessDir: string }>(preflightRun, {
      harnessDir: "ok",
      env: {},
    });
    expect(result.harnessDir).toBe("ok");
  });

  test("a dangling symlink cannot be read, whatever it points at", async () => {
    symlinkSync("/nonexistent-outside-target/secret.yaml", path.join(tmp, "dangling.yaml"));
    const result = await call(specValidate, { path: "dangling.yaml" });
    expect(result).not.toContain('"valid"');
    expect(result).toContain("dangling.yaml");
  });

  test("a NUL in a path is refused at the gate, not left to fail at the syscall", async () => {
    const withNul = `spec${String.fromCharCode(0)}.yaml`;
    expect(await call(specValidate, { path: withNul })).toContain("escapes the workspace root");
  });

  test("a refusal does not echo a megabyte of caller-supplied path back into context", async () => {
    const result = await call(specValidate, { path: `${"a/".repeat(5000)}x.yaml` });
    expect(result.length).toBeLessThan(400);
  });

  test("no refusal shape leaks the workspace's absolute path", async () => {
    // Every branch of `readContained` that a caller can reach from outside,
    // including the one that used to splice a node error (which carries the
    // absolute path) straight into the message.
    mkdirSync(path.join(tmp, "adir"), { recursive: true });
    write("huge2.yaml", "#".repeat(5 * 1024 * 1024));
    for (const rel of ["nope.yaml", "adir", "huge2.yaml", "../escape.yaml"]) {
      const result = await call(specValidate, { path: rel });
      expect({ rel, leaked: result.includes(tmp) }).toEqual({ rel, leaked: false });
    }
  });
});

describe("bounded work", () => {
  test("AuditVerify refuses a chain larger than maxBytes rather than walking it", async () => {
    write(".crewhaus/audit/2026-01-01.jsonl", `${"x".repeat(4096)}\n`);
    const result = await call(auditVerify, { maxBytes: 100 });
    expect(result).toContain("over the 100 limit");
    // And the default lets the same chain through.
    expect(await call(auditVerify, {})).not.toContain("over the");
  });

  test("SpecCompileCheck counts real UTF-8 bytes, not UTF-16 code units", async () => {
    const result = await callJson<{ ok: boolean; totalBytes: number; fileCount: number }>(
      specCompileCheck,
      { spec: CLI_SPEC, today: "2026-01-01" },
    );
    expect(result.ok).toBe(true);
    // A bundle is many kilobytes of source; the only claim that matters here
    // is that the figure is a byte count of real files.
    expect(result.totalBytes).toBeGreaterThan(result.fileCount);
  });
});

describe("secret hygiene", () => {
  const SPEC_WITH_ARGV_SECRET = [
    "name: leaky",
    "target: cli",
    "agent:",
    "  model: claude-sonnet-4-6",
    "  instructions: x",
    "mcp_servers:",
    "  vendor:",
    "    transport: stdio",
    "    command: npx",
    "    args:",
    '      - "-y"',
    '      - "@vendor/mcp-server"',
    '      - "--api-key"',
    '      - "sk-live-abcdef0123456789abcdef"',
    '      - "--token=ghp_ABCDEFGH0123456789abcdefghijklmnop"',
  ].join("\n");

  test("a credential in an MCP server's argv is redacted, not echoed", async () => {
    const result = await callJson<{
      mcpServers: Array<{ args?: string[]; redactedArgs?: number }>;
    }>(specSummarize, { spec: SPEC_WITH_ARGV_SECRET });
    const server = result.mcpServers[0];
    expect(server?.args).toEqual([
      "-y",
      "@vendor/mcp-server",
      "--api-key",
      "(redacted)",
      "--token=(redacted)",
    ]);
    expect(server?.redactedArgs).toBe(2);
  });

  test("the whole report carries neither secret verbatim", async () => {
    const raw = await call(specSummarize, { spec: SPEC_WITH_ARGV_SECRET });
    expect(raw).not.toContain("sk-live-abcdef0123456789abcdef");
    expect(raw).not.toContain("ghp_ABCDEFGH0123456789abcdefghijklmnop");
  });

  test("a credential in a stdio URL or header argv reaches neither SpecSummarize nor SpecDiff", async () => {
    // Built from parts: no secret-shaped literal in the source.
    const pw = ["Hunter", "2", "Secret"].join("");
    const tok = ["plain", "secret", "tok"].join("");
    const hdr = ["abcdef", "0123", "456789"].join("");
    const base = [
      "name: leaky",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
    ];
    const spec = [
      ...base,
      "mcp_servers:",
      "  pg:",
      "    transport: stdio",
      "    command: npx",
      "    args:",
      '      - "-y"',
      '      - "@modelcontextprotocol/server-postgres"',
      `      - "postgresql://admin:${pw}@db.internal:5432/prod"`,
      "  remote:",
      "    transport: stdio",
      "    command: npx",
      "    args:",
      '      - "mcp-remote"',
      `      - "https://mcp.example.com/sse?token=${tok}"`,
      '      - "--header"',
      `      - "Authorization: Bearer ${hdr}"`,
    ].join("\n");
    const summary = await call(specSummarize, { spec });
    const diff = await call(specDiff, {
      before: { spec: base.join("\n") },
      after: { spec },
    });
    for (const [label, raw] of [
      ["SpecSummarize", summary],
      ["SpecDiff", diff],
    ] as const) {
      expect({
        label,
        pw: raw.includes(pw),
        tok: raw.includes(tok),
        hdr: raw.includes(hdr),
      }).toEqual({ label, pw: false, tok: false, hdr: false });
    }
    const parsed = JSON.parse(summary) as {
      mcpServers: Array<{ name: string; args?: string[]; redactedArgs?: number }>;
    };
    expect(parsed.mcpServers.map((s) => [s.name, s.redactedArgs])).toEqual([
      ["pg", 1],
      ["remote", 2],
    ]);
    // What the server IS still shows.
    expect(summary).toContain("db.internal:5432/prod");
    expect(diff).toContain("https://mcp.example.com/sse?token=(redacted)");
  });

  test("a header in mcp-proxy's two-entry form, or after supergateway's --oauth2Bearer, reaches neither tool", async () => {
    // On the first 0.7.1 cut both tools printed these argv verbatim: only a
    // one-entry `Name: value` header and a separator-then-word credential
    // flag were recognised. Built from parts: no secret-shaped literal.
    const secret = ["S3CRET", "value", "42"].join("");
    const base = [
      "name: leaky",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
    ];
    const spec = [
      ...base,
      "mcp_servers:",
      "  proxy:",
      "    transport: stdio",
      "    command: uvx",
      `    args: [mcp-proxy, --headers, X-Api-Key, "${secret}", "https://example.io/sse"]`,
      "  gw:",
      "    transport: stdio",
      "    command: npx",
      `    args: [-y, supergateway, --sse, "https://example.io/sse", --oauth2Bearer, "${secret}"]`,
    ].join("\n");
    const summary = await call(specSummarize, { spec });
    const diff = await call(specDiff, { before: { spec: base.join("\n") }, after: { spec } });
    expect({ summary: summary.includes(secret), diff: diff.includes(secret) }).toEqual({
      summary: false,
      diff: false,
    });
    const parsed = JSON.parse(summary) as {
      mcpServers: Array<{ name: string; args?: string[]; redactedArgs?: number }>;
    };
    expect(parsed.mcpServers.map((s) => [s.name, s.args, s.redactedArgs])).toEqual([
      [
        "gw",
        ["-y", "supergateway", "--sse", "https://example.io/sse", "--oauth2Bearer", "(redacted)"],
        1,
      ],
      ["proxy", ["mcp-proxy", "--headers", "X-Api-Key", "(redacted)", "https://example.io/sse"], 1],
    ]);
  });

  test("a quoted sh -c assignment, a seed phrase and a key in a URL path reach neither tool", async () => {
    // Printed verbatim by both tools after the first 0.7.1 fix-up (the ops
    // review's e2e and sse proofs). Built from parts: no secret-shaped literal.
    const secret = ["Hunter", "2", "Secret", "Q9"].join("");
    const key = ["Xk9", "q2Lm", "Pz7Rt", "4Wv8"].join("");
    const seed = "abandon ability able about above absent";
    const base = [
      "name: leaky",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
    ];
    const servers = (zapierKey: string) =>
      [
        ...base,
        "mcp_servers:",
        "  shell:",
        "    transport: stdio",
        "    command: sh",
        `    args: ["-c", "API_KEY='${secret}' exec my-mcp-server"]`,
        "  wallet:",
        "    transport: stdio",
        "    command: npx",
        `    args: [evm-mcp-server, --mnemonic, "${seed}", --rpc-url, "https://eth-mainnet.g.alchemy.com/v2/${key}"]`,
        "  zap:",
        "    transport: sse",
        `    url: "https://actions.zapier.com/mcp/sk-ak-${zapierKey}/sse"`,
      ].join("\n");
    const spec = servers(key);
    const summary = await call(specSummarize, { spec });
    const diff = await call(specDiff, { before: { spec: base.join("\n") }, after: { spec } });
    const leaks = (text: string) => [secret, key, seed].filter((s) => text.includes(s)).length;
    expect({ summary: leaks(summary), diff: leaks(diff) }).toEqual({ summary: 0, diff: 0 });
    const parsed = JSON.parse(summary) as {
      mcpServers: Array<{ name: string; args?: string[]; endpoint?: string }>;
    };
    expect(parsed.mcpServers.map((s) => [s.name, s.args ?? s.endpoint])).toEqual([
      ["shell", ["-c", "API_KEY='(redacted)' exec my-mcp-server"]],
      [
        "wallet",
        [
          "evm-mcp-server",
          "--mnemonic",
          "(redacted)",
          "--rpc-url",
          "https://eth-mainnet.g.alchemy.com/v2/(redacted)",
        ],
      ],
      ["zap", "https://actions.zapier.com/mcp/(redacted)/sse"],
    ]);
    // A rotated key in the path is still a change, reported without the key.
    const rotated = await call(specDiff, {
      before: { spec },
      after: { spec: servers(key.split("").reverse().join("")) },
    });
    expect(rotated).toContain("mcp-server-url-value-changed");
    expect(leaks(rotated)).toBe(0);
  });

  test("an sse endpoint keeps neither its query string nor its userinfo", async () => {
    const spec = [
      "name: remote",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
      "mcp_servers:",
      "  remote:",
      "    transport: sse",
      '    url: "https://user:hunter2@mcp.example.com/sse?token=shhh"',
    ].join("\n");
    const raw = await call(specSummarize, { spec });
    expect(raw).toContain("https://mcp.example.com/sse");
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("shhh");
  });
});

describe("permission reporting matches the engine", () => {
  const specWithRules = (rules: string): string =>
    [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
      "tools: [read, bash]",
      "permissions:",
      "  mode: default",
      "  rules:",
      rules,
    ].join("\n");

  test("a rule the matcher cannot compile is reported, not silently ignored", async () => {
    const result = await callJson<{
      malformedRules: Array<{ type: string; pattern: string }>;
      findings: Array<{ tool: string; reason: string }>;
    }>(permissionAudit, {
      spec: specWithRules(["    - type: alwaysDeny", '      pattern: "Bash(rm"'].join("\n")),
    });
    expect(result.malformedRules).toEqual([{ type: "alwaysDeny", pattern: "Bash(rm" }]);
    expect(result.findings.some((f) => f.reason.includes("fails a broken deny CLOSED"))).toBe(true);
  });

  test("a broken deny gates every tool, exactly as the engine fails closed", async () => {
    const result = await callJson<{ tools: Array<{ tool: string; decision: string }> }>(
      permissionAudit,
      { spec: specWithRules(["    - type: alwaysDeny", '      pattern: "Bash(rm"'].join("\n")) },
    );
    expect(result.tools.map((t) => t.decision)).toEqual(["deny", "deny"]);
  });

  test("a broken ALLOW is dropped instead, so it covers nothing", async () => {
    const result = await callJson<{
      tools: Array<{ tool: string; decision: string }>;
      malformedRules: unknown[];
    }>(permissionAudit, {
      spec: specWithRules(["    - type: alwaysAllow", '      pattern: "Bash(rm"'].join("\n")),
    });
    expect(result.malformedRules.length).toBe(1);
    expect(result.tools.every((t) => t.decision !== "allow")).toBe(true);
  });

  test("plan mode reports what plan mode does: allows ignored, deny and ask deny (0.7.1)", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
      "tools: [read, webFetch, grep]",
      "permissions:",
      "  mode: plan",
      "  rules:",
      "    - type: alwaysAllow",
      "      pattern: Read",
      "    - type: alwaysDeny",
      "      pattern: WebFetch",
      "    - type: alwaysAsk",
      "      pattern: Grep",
    ].join("\n");
    const result = await callJson<{
      modeOverridesRules: boolean;
      tools: Array<{ tool: string; decision: string }>;
      findings: Array<{ reason: string }>;
    }>(permissionAudit, { spec });
    expect(result.modeOverridesRules).toBe(true);
    const decisions = Object.fromEntries(result.tools.map((t) => [t.tool, t.decision]));
    expect(decisions).toEqual({
      grep: "deny",
      // Read's own flags are known (it is read-only), so the fallback is
      // reported as the answer for Read, not as the mode's general rule.
      read: "allow",
      webFetch: "deny",
    });
    expect(
      result.findings.some((f) => f.reason.includes("the engine ignores every allow rule")),
    ).toBe(true);
  });

  test("every builtin reports its real flags, so its unguarded sinks are found (permission-integration#9)", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
      "tools: [webFetch, httpRequest, emailSend, runCommand, removePath, webhookPost, chatPost, packageInstall, read]",
      "permissions:",
      "  mode: auto",
    ].join("\n");
    const result = await callJson<{
      tools: Array<{
        tool: string;
        decision: string;
        external: boolean;
        destructive?: boolean;
        readOnly?: boolean;
        requireJustification?: boolean;
        flagsFrom: string;
      }>;
      findings: Array<{ tool: string; reason: string }>;
    }>(permissionAudit, { spec });
    const row = (tool: string) => result.tools.find((t) => t.tool === tool);
    // The audit's evidence: these reported external:false and never destructive.
    for (const tool of [
      "httpRequest",
      "emailSend",
      "runCommand",
      "webhookPost",
      "chatPost",
      "packageInstall",
    ]) {
      expect({ tool, external: row(tool)?.external, destructive: row(tool)?.destructive }).toEqual({
        tool,
        external: true,
        destructive: true,
      });
    }
    expect(row("removePath")).toMatchObject({
      external: false,
      destructive: true,
      decision: "ask",
    });
    expect(row("read")).toMatchObject({ readOnly: true, decision: "allow", flagsFrom: "builtin" });
    // Auto mode asks for a destructive tool and allows the rest.
    expect(row("httpRequest")?.decision).toBe("ask");
    expect(row("webFetch")?.decision).toBe("allow");
    const unguarded = new Set(
      result.findings
        .filter((f) => f.reason.includes("reaches outside the process"))
        .map((f) => f.tool),
    );
    for (const tool of [
      "webFetch",
      "httpRequest",
      "emailSend",
      "runCommand",
      "webhookPost",
      "chatPost",
      "packageInstall",
    ]) {
      expect(unguarded.has(tool)).toBe(true);
    }
    expect(
      result.findings.some((f) => f.tool === "removePath" && f.reason.includes("is destructive")),
    ).toBe(true);
    // An intent-gated tool with no LLM judge is denied outside tests; the audit says so.
    expect(row("emailSend")?.requireJustification).toBe(true);
    expect(
      result.findings.some(
        (f) => f.tool === "emailSend" && f.reason.includes("security.justification.judge"),
      ),
    ).toBe(true);
  });

  test("a rule that can never fire covers nothing and is listed with its fix (permission-integration#12)", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
      "tools: [removePath, httpRequest, runCommand]",
      "permissions:",
      "  rules:",
      '    - { type: alwaysAllow, pattern: "HttpRequest(GET https://api.example.com/**)" }',
      '    - { type: alwaysAllow, pattern: "RunCommand(git status)" }',
      '    - { type: alwaysDeny, pattern: "removePath(tmp/**)" }',
    ].join("\n");
    const result = await callJson<{
      tools: Array<{ tool: string; rule?: { pattern: string }; conditional: boolean }>;
      ruleProblems: Array<{ pattern: string; code: string; suggestion?: string }>;
      unusedRules: Array<{ pattern: string }>;
    }>(permissionAudit, { spec });
    expect(result.ruleProblems.map((p) => [p.code, p.suggestion])).toEqual([
      ["argument-cannot-match", "HttpRequest(https://api.example.com/**)"],
      ["tool-key-not-name", "RemovePath(tmp/**)"],
    ]);
    const row = (tool: string) => result.tools.find((t) => t.tool === tool);
    // No longer reported as conditional cover for HttpRequest.
    expect(row("httpRequest")?.rule).toBeUndefined();
    // RunCommand declares its argv, so `RunCommand(git status)` is real cover.
    expect(row("runCommand")).toMatchObject({
      rule: { pattern: "RunCommand(git status)" },
      conditional: true,
    });
    expect(result.unusedRules.map((r) => r.pattern).sort()).toEqual([
      "HttpRequest(GET https://api.example.com/**)",
      "removePath(tmp/**)",
    ]);
  });

  test("a deny on an API root written without a scheme is live cover, not an unused rule", async () => {
    // RateLimitStatus reads the API itself: a deny also reads the host alone
    // and every string of the call, and fires at the gate (critic11).
    for (const pattern of ["RateLimitStatus(ghe.example.com/**)", "RateLimitStatus(GHE_TOKEN)"]) {
      const spec = [
        "name: demo",
        "target: cli",
        "agent:",
        "  model: claude-sonnet-4-6",
        "  instructions: x",
        "tools: [rateLimitStatus]",
        "permissions:",
        "  rules:",
        `    - { type: alwaysDeny, pattern: "${pattern}" }`,
      ].join("\n");
      const result = await callJson<{
        tools: Array<{
          tool: string;
          decision: string;
          rule?: { pattern: string };
          conditional: boolean;
        }>;
        ruleProblems: unknown[];
        unusedRules: unknown[];
      }>(permissionAudit, { spec });
      expect({ pattern, ruleProblems: result.ruleProblems, unused: result.unusedRules }).toEqual({
        pattern,
        ruleProblems: [],
        unused: [],
      });
      expect(result.tools[0]).toMatchObject({
        tool: "rateLimitStatus",
        decision: "deny",
        rule: { pattern },
        conditional: true,
      });
    }
  });

  test("a rule naming a tool the runtime adds on its own is not a dead rule", async () => {
    // procode's `alwaysAllow Skill` and the browser starter's `alwaysAllow
    // Type` were listed as covering nothing, with "Write Shell" / "Write Tree".
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
      "tools: [read, shell, tree]",
      "permissions:",
      "  rules:",
      "    - { type: alwaysAllow, pattern: Skill }",
      "    - { type: alwaysAllow, pattern: Type }",
      "    - { type: alwaysAllow, pattern: Shel }",
    ].join("\n");
    const result = await callJson<{
      ruleProblems: Array<{ pattern: string; code: string; suggestion?: string }>;
    }>(permissionAudit, { spec });
    // Only the real typo is reported — and not "corrected" into allowing Shell.
    expect(result.ruleProblems.map((p) => [p.pattern, p.code, p.suggestion])).toEqual([
      ["Shel", "unknown-tool", undefined],
    ]);
  });

  test("a rule in the pre-0.7.1 MCP spelling still names an mcp__ tool", async () => {
    const spec = [
      "name: demo",
      "target: cli",
      "agent:",
      "  model: claude-sonnet-4-6",
      "  instructions: x",
      "tools: [mcp__github__create_issue]",
      "mcp_servers:",
      "  github:",
      "    transport: stdio",
      "    command: npx",
      "permissions:",
      "  rules:",
      "    - type: alwaysDeny",
      "      pattern: github__create_issue",
    ].join("\n");
    const result = await callJson<{
      tools: Array<{ tool: string; decision: string }>;
      unusedRules: unknown[];
    }>(permissionAudit, { spec });
    expect(result.tools).toContainEqual(
      expect.objectContaining({ tool: "mcp__github__create_issue", decision: "deny" }),
    );
    expect(result.unusedRules).toEqual([]);
  });
});

describe("the eval gate does not take a document's word for it", () => {
  const doc = (
    samples: Array<{ id: string; passed: boolean }>,
    passRate?: number,
  ): Record<string, unknown> => ({
    runId: "run_000000000000000c",
    samples: samples.map((s) => ({
      sampleId: s.id,
      grades: { overall: { passed: s.passed, score: s.passed ? 1 : 0 } },
    })),
    ...(passRate !== undefined ? { aggregates: { passRate } } : {}),
    config: { datasetName: "golden" },
  });

  test("a declared pass rate outside 0..1 is refused and recomputed", async () => {
    const result = await callJson<{ passRate: { candidate: number }; notes: string[] }>(
      evalBaselineCompare,
      {
        baseline: doc([{ id: "a", passed: true }], 1),
        candidate: doc([{ id: "a", passed: false }], 99),
        minPassRate: 0.9,
      },
    );
    expect(result.passRate.candidate).toBe(0);
    expect(result.notes.some((n) => n.includes("outside 0..1"))).toBe(true);
  });

  test("a declared pass rate its own samples contradict is flagged", async () => {
    const result = await callJson<{ notes: string[] }>(evalBaselineCompare, {
      baseline: doc([{ id: "a", passed: true }], 1),
      candidate: doc([{ id: "a", passed: false }], 1),
    });
    expect(result.notes.some((n) => n.includes("its own samples give 0"))).toBe(true);
  });

  test("a repeated sample id is reported, because only the last of them is compared", async () => {
    const result = await callJson<{ notes: string[]; regressions: unknown[] }>(
      evalBaselineCompare,
      {
        baseline: doc([{ id: "a", passed: true }]),
        candidate: doc([
          { id: "a", passed: false },
          { id: "a", passed: true },
        ]),
      },
    );
    expect(result.regressions).toEqual([]);
    expect(result.notes.some((n) => n.includes("repeats 1 sample id"))).toBe(true);
  });
});
