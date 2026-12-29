/**
 * What a build's tool lists let it reach: a category like its tools written out, an exclusion
 * taken off, and nothing nobody knows passed over.
 */
import { describe, expect, test } from "bun:test";
import { BUILTIN_TOOLS, categoriesForTool, expandToolSelectors } from "@crewhaus/tool-categories";
import { TOOL_FLAGS } from "@crewhaus/tool-registry-manifest/flags";
import { reachOfList, toolByKey, toolReach } from "./tool-reach";

const out = (spec: Readonly<Record<string, unknown>>): string[] =>
  toolReach(spec)
    .tools.filter((tool) => tool.reachesOut)
    .map((tool) => tool.key)
    .sort();

describe("what a build's tool lists reach", () => {
  test("a category is the tools a compile makes of it, wherever a shape keeps its list", () => {
    const { tools } = expandToolSelectors(["all-codehost"]);
    const writers = tools.filter((key) => toolByKey(key)?.reachesOut === true).sort();
    expect(writers).toEqual(expect.arrayContaining(["issueCreate", "prCreate", "releaseCreate"]));
    for (const spec of [
      { tools: ["all-codehost"] },
      { agent: { tools: ["all-codehost"] } },
      {
        steps: [
          { name: "a", tools: ["read"] },
          { name: "b", tools: ["all-codehost"] },
        ],
      },
      { agent: { sub_agents: { helper: { tools: ["all-codehost"] } } } },
    ]) {
      expect(out(spec)).toEqual(writers);
    }
    expect(out({ tools: ["all-process"] })).toEqual(expect.arrayContaining(["bash"]));
    expect(out({ tools: ["read", "write"] })).toEqual([]);
  });

  test("an exclusion takes its tools off its own list only", () => {
    expect(out({ tools: ["all-codehost", "-issueCreate"] })).not.toContain("issueCreate");
    const both = { tools: ["all-codehost", "-issueCreate"], agent: { tools: ["issueCreate"] } };
    expect(out(both)).toContain("issueCreate");
  });

  test("a tool of one shape counts, and so does a name written as the log has it", () => {
    expect(out({ agent: { tools: ["sendMessage"] } })).toEqual(["sendMessage"]);
    expect(out({ tools: ["HttpRequest"] })).toEqual(["httpRequest"]);
  });

  test("what nobody knows is said, and never dropped", () => {
    for (const list of [["all-nothing"], ["noSuchTool"], ["read", "-bash"], ["constructor"]]) {
      expect([list, reachOfList(list).unknown.length]).toEqual([list, 1]);
    }
    expect(toolReach({ tools: ["read", 7] }).unknown).toEqual(["tools is no list of tools"]);
    // A profile only narrows, and a server's own tools are that server's.
    expect(toolReach({ models: { own: { tools: ["Consult"] } } })).toEqual({
      tools: [],
      unknown: [],
    });
    expect(toolReach({ tools: ["mcp__crm__find"] })).toEqual({ tools: [], unknown: [] });
  });

  test("a list that only narrows another adds nothing, wherever it stands", () => {
    const helper = (tools: readonly string[]) => ({
      agent: { sub_agents: { helper: { tools } } },
    });
    // What the runtime brings is a sub-agent's to name, and no tool of the release.
    for (const tools of [["read", "wiki_search"], ["Skill"], ["noSuchTool"]]) {
      expect([tools, toolReach(helper(tools)).unknown]).toEqual([tools, []]);
      const step = { steps: [{ name: "a", sub_agents: { helper: { tools } } }] };
      expect([tools, toolReach(step).unknown]).toEqual([tools, []]);
    }
    for (const spec of [
      { plugins: [{ name: "x", tools: ["Skill", "bash"] }] },
      { models: { own: { tools: ["Consult", "bash"] } } },
      { agent: { model_pool: { candidates: [{ model: "a/b", tools: ["Escalate", "bash"] }] } } },
    ]) {
      expect([spec, toolReach(spec)]).toEqual([spec, { tools: [], unknown: [] }]);
    }
    // A list that grants says what nobody knows, whatever the step, node or role is called.
    for (const spec of [
      { tools: ["read", "wiki_search"] },
      { agent: { tools: ["wiki_search"] } },
      { nodes: { sub_agents: { tools: ["wiki_search"] }, models: { tools: ["read"] } } },
      { roles: { plugins: { tools: ["wiki_search"] } } },
    ]) {
      expect([spec, toolReach(spec).unknown.length]).toEqual([spec, 1]);
    }
  });

  test("a shape's own tools count with no list at all", () => {
    expect(out({ target: "browser" })).toEqual(["Click", "Key", "Navigate", "Type"]);
    for (const target of ["cli", "constructor", undefined]) expect(out({ target })).toEqual([]);
  });

  test("every tool that changes something outside is found by its key and through each category", () => {
    const writers = Object.entries(TOOL_FLAGS).filter(
      ([, flags]) => flags.scope === "external" && !flags.readOnly,
    );
    expect(writers.length).toBeGreaterThan(50);
    let through = 0;
    for (const [key] of writers) {
      const lists = [[key], ...categoriesForTool(key).map((name) => [`all-${name}`])];
      for (const list of lists) {
        const found = reachOfList(list).tools.find((tool) => tool.key === key);
        expect([key, list, found?.reachesOut]).toEqual([key, list, true]);
        through += 1;
      }
    }
    expect(through).toBeGreaterThan(2 * writers.length);
    // None the release ships is unknown here.
    expect(Object.keys(BUILTIN_TOOLS).filter((key) => toolByKey(key) === undefined)).toEqual([]);
  });
});
