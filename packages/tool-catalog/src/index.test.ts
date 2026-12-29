import { beforeEach, describe, expect, test } from "bun:test";
import { CrewhausError } from "@crewhaus/errors";
import { z } from "zod";
import {
  JUSTIFICATION_FIELD_DESCRIPTION,
  JUSTIFICATION_INPUT_FIELD,
  MCP_TOOL_NAME_PREFIX,
  type OperativeArg,
  type RegisteredTool,
  TOOL_CONTRACT_VERSION,
  ToolCatalog,
  ToolCatalogError,
  defaultCatalog,
  hasModelChosenDestination,
  hasSelfCheckedOpening,
  inputFieldsOf,
  legacyMcpToolName,
  markReportsKnowledge,
  mcpToolName,
  reportsKnowledge,
  schemaDeclaresJustification,
  stripJustificationField,
  toolListEntryNames,
  withJustificationField,
  withoutSelfCheckedOpenings,
} from "./index";

function makeTool(name: string): RegisteredTool {
  return {
    name,
    description: `${name} tool`,
    inputSchema: z.object({ value: z.string() }) as RegisteredTool["inputSchema"],
    execute: async (_input) => "ok",
    concurrencySafe: false,
    readOnly: false,
    destructive: false,
    requiresSandbox: false,
    classifyOutput: true,
    scope: "internal",
    requireJustification: false,
  };
}

describe("ToolCatalog", () => {
  let catalog: ToolCatalog;

  beforeEach(() => {
    catalog = new ToolCatalog();
  });

  test("register and get round-trip", () => {
    const tool = makeTool("Bash");
    catalog.register(tool);
    expect(catalog.get("Bash")).toBe(tool);
  });

  test("has returns true after register, false before", () => {
    expect(catalog.has("Read")).toBe(false);
    catalog.register(makeTool("Read"));
    expect(catalog.has("Read")).toBe(true);
  });

  test("list returns tools in insertion order", () => {
    const bash = makeTool("Bash");
    const read = makeTool("Read");
    const write = makeTool("Write");
    catalog.register(bash);
    catalog.register(read);
    catalog.register(write);
    expect(catalog.list()).toEqual([bash, read, write]);
  });

  test("list returns empty array when catalog is empty", () => {
    expect(catalog.list()).toEqual([]);
  });

  test("get returns undefined for unknown tool", () => {
    expect(catalog.get("Unknown")).toBeUndefined();
  });

  test("duplicate name throws ToolCatalogError", () => {
    catalog.register(makeTool("Bash"));
    expect(() => catalog.register(makeTool("Bash"))).toThrow(ToolCatalogError);
    expect(() => catalog.register(makeTool("Bash"))).toThrow(/already registered/);
  });

  test("ToolCatalogError is instanceof CrewhausError", () => {
    expect(new ToolCatalogError("x")).toBeInstanceOf(CrewhausError);
  });

  test("ToolCatalogError has code 'tool'", () => {
    expect(new ToolCatalogError("x").code).toBe("tool");
  });
});

describe("defaultCatalog", () => {
  test("is a ToolCatalog instance", () => {
    expect(defaultCatalog).toBeInstanceOf(ToolCatalog);
  });
});

// Ops item 38 — unregister / quarantine / restore for MCP auto-quarantine.
describe("ToolCatalog — quarantine (item 38)", () => {
  let catalog: ToolCatalog;
  beforeEach(() => {
    catalog = new ToolCatalog();
  });

  test("unregister removes a live tool and returns it; undefined for unknown", () => {
    const tool = makeTool("weather__forecast");
    catalog.register(tool);
    expect(catalog.unregister("weather__forecast")).toBe(tool);
    expect(catalog.has("weather__forecast")).toBe(false);
    expect(catalog.unregister("weather__forecast")).toBeUndefined();
  });

  test("quarantine withdraws a tool from the active surface but stashes it", () => {
    const tool = makeTool("weather__forecast");
    catalog.register(tool);
    expect(catalog.quarantine("weather__forecast", "80% errors", 1000)).toBe(true);
    // No longer on the model-facing surface.
    expect(catalog.has("weather__forecast")).toBe(false);
    expect(catalog.get("weather__forecast")).toBeUndefined();
    expect(catalog.list()).toEqual([]);
    // But tracked as quarantined.
    expect(catalog.isQuarantined("weather__forecast")).toBe(true);
    expect(catalog.quarantinedNames()).toEqual(["weather__forecast"]);
    expect(catalog.quarantineInfo("weather__forecast")?.reason).toBe("80% errors");
    expect(catalog.quarantineInfo("weather__forecast")?.quarantinedAt).toBe(1000);
  });

  test("quarantine of an unknown tool returns false; of an already-quarantined is idempotent", () => {
    expect(catalog.quarantine("nope", "x")).toBe(false);
    catalog.register(makeTool("s__t"));
    expect(catalog.quarantine("s__t", "x")).toBe(true);
    expect(catalog.quarantine("s__t", "x")).toBe(true); // idempotent no-op
  });

  test("restore re-admits a quarantined tool to the active catalog", () => {
    const tool = makeTool("weather__forecast");
    catalog.register(tool);
    catalog.quarantine("weather__forecast", "flaky");
    expect(catalog.restore("weather__forecast")).toBe(true);
    expect(catalog.get("weather__forecast")).toBe(tool);
    expect(catalog.isQuarantined("weather__forecast")).toBe(false);
    // Restoring a non-quarantined name is a false no-op.
    expect(catalog.restore("weather__forecast")).toBe(false);
  });

  test("register refuses a quarantined name (must restore instead)", () => {
    catalog.register(makeTool("s__t"));
    catalog.quarantine("s__t", "x");
    expect(() => catalog.register(makeTool("s__t"))).toThrow(/quarantined/);
  });
});

describe("RegisteredTool jsonSchema field", () => {
  test("optional jsonSchema is preserved when set", () => {
    const catalog = new ToolCatalog();
    const tool: RegisteredTool = {
      ...makeTool("Mcp"),
      jsonSchema: { type: "object", properties: { x: { type: "number" } } },
    };
    catalog.register(tool);
    const got = catalog.get("Mcp");
    expect(got?.jsonSchema).toEqual({ type: "object", properties: { x: { type: "number" } } });
  });

  test("absent jsonSchema is undefined", () => {
    const catalog = new ToolCatalog();
    const tool = makeTool("Plain");
    catalog.register(tool);
    expect(catalog.get("Plain")?.jsonSchema).toBeUndefined();
  });
});

describe("justification schema advertisement (#386)", () => {
  test("withJustificationField injects a required, described string property", () => {
    const base = {
      type: "object",
      properties: { page: { type: "string" } },
      required: ["page"],
    };
    const { schema, injected } = withJustificationField(base);
    expect(injected).toBe(true);
    const properties = schema["properties"] as Record<string, unknown>;
    expect(properties["page"]).toEqual({ type: "string" });
    expect(properties[JUSTIFICATION_INPUT_FIELD]).toEqual({
      type: "string",
      description: JUSTIFICATION_FIELD_DESCRIPTION,
    });
    expect(schema["required"]).toEqual(["page", JUSTIFICATION_INPUT_FIELD]);
  });

  test("withJustificationField creates required when the base schema has none", () => {
    const { schema, injected } = withJustificationField({ type: "object" });
    expect(injected).toBe(true);
    expect(schema["required"]).toEqual([JUSTIFICATION_INPUT_FIELD]);
    const properties = schema["properties"] as Record<string, unknown>;
    expect(properties[JUSTIFICATION_INPUT_FIELD]).toBeDefined();
  });

  test("withJustificationField does not mutate the input schema", () => {
    const base = {
      type: "object",
      properties: { page: { type: "string" } },
      required: ["page"],
      additionalProperties: false,
    };
    const snapshot = structuredClone(base);
    const { schema } = withJustificationField(base);
    expect(base).toEqual(snapshot);
    expect(schema).not.toBe(base);
    // Non-schema keys ride along untouched on the copy.
    expect(schema["additionalProperties"]).toBe(false);
  });

  test("withJustificationField is a no-op when the schema declares the field itself", () => {
    const base = {
      type: "object",
      properties: {
        page: { type: "string" },
        [JUSTIFICATION_INPUT_FIELD]: { type: "string", description: "server-owned contract" },
      },
      required: ["page"],
    };
    const { schema, injected } = withJustificationField(base);
    expect(injected).toBe(false);
    // Untouched, by reference — the tool owns the contract, `required` included.
    expect(schema).toBe(base);
  });

  test("withJustificationField leaves non-object schemas alone", () => {
    const base = { type: "string" };
    const { schema, injected } = withJustificationField(base);
    expect(injected).toBe(false);
    expect(schema).toBe(base);
  });

  test("withJustificationField does not duplicate a pre-listed required entry", () => {
    // Degenerate but legal: `required` names the field, `properties` omits it.
    const base = { type: "object", required: [JUSTIFICATION_INPUT_FIELD] };
    const { schema, injected } = withJustificationField(base);
    expect(injected).toBe(true);
    expect(schema["required"]).toEqual([JUSTIFICATION_INPUT_FIELD]);
  });

  test("schemaDeclaresJustification distinguishes declared from undeclared", () => {
    expect(
      schemaDeclaresJustification({
        type: "object",
        properties: { [JUSTIFICATION_INPUT_FIELD]: { type: "string" } },
      }),
    ).toBe(true);
    expect(
      schemaDeclaresJustification({ type: "object", properties: { page: { type: "string" } } }),
    ).toBe(false);
    expect(schemaDeclaresJustification({ type: "object" })).toBe(false);
    expect(schemaDeclaresJustification(undefined)).toBe(false);
    expect(schemaDeclaresJustification("not a schema")).toBe(false);
  });

  test("stripJustificationField removes the key without mutating the input", () => {
    const input = { page: "runbook", [JUSTIFICATION_INPUT_FIELD]: "goal-tied reason" };
    const snapshot = structuredClone(input);
    const stripped = stripJustificationField(input) as Record<string, unknown>;
    expect(stripped).toEqual({ page: "runbook" });
    expect(input).toEqual(snapshot);
  });

  test("stripJustificationField passes through inputs with nothing to strip", () => {
    const plain = { page: "runbook" };
    expect(stripJustificationField(plain)).toBe(plain);
    expect(stripJustificationField("text")).toBe("text");
    expect(stripJustificationField(null)).toBe(null);
    expect(stripJustificationField(undefined)).toBe(undefined);
    const arr = [1, 2];
    expect(stripJustificationField(arr)).toBe(arr);
  });
});

describe("TOOL_CONTRACT_VERSION", () => {
  test("is a semver string an external tool package can compare against", () => {
    expect(TOOL_CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    // 1.1.0 added `operativeArgs`; an older reader must not assume it exists.
    const [major, minor] = TOOL_CONTRACT_VERSION.split(".").map(Number);
    expect(major).toBe(1);
    expect(minor).toBeGreaterThanOrEqual(1);
  });
});

describe("MCP tool names", () => {
  test("the registered name is mcp__<server>__<tool>", () => {
    expect(mcpToolName("github", "create_issue")).toBe("mcp__github__create_issue");
    expect(mcpToolName("github", "create_issue").startsWith(MCP_TOOL_NAME_PREFIX)).toBe(true);
  });

  test("the pre-0.7.1 spelling is recovered from an MCP name, and only from one", () => {
    expect(legacyMcpToolName("mcp__github__create_issue")).toBe("github__create_issue");
    expect(legacyMcpToolName("mcp__my-server__a__b")).toBe("my-server__a__b");
    expect(legacyMcpToolName("github__create_issue")).toBeUndefined();
    expect(legacyMcpToolName("Read")).toBeUndefined();
    expect(legacyMcpToolName("mcp__")).toBeUndefined();
    expect(legacyMcpToolName("mcp____tool")).toBeUndefined();
    expect(legacyMcpToolName("mcp__server__")).toBeUndefined();
  });

  test("a tool-list entry names a tool by its registered or its legacy spelling", () => {
    expect(toolListEntryNames("mcp__github__create_issue", "mcp__github__create_issue")).toBe(true);
    expect(toolListEntryNames("github__create_issue", "mcp__github__create_issue")).toBe(true);
    expect(toolListEntryNames("github__other", "mcp__github__create_issue")).toBe(false);
    // The alias runs one way: an mcp__ entry never names a non-MCP tool.
    expect(toolListEntryNames("mcp__contract__fn", "contract__fn")).toBe(false);
    expect(toolListEntryNames("", "mcp__a__b")).toBe(false);
  });
});

describe("hasModelChosenDestination", () => {
  test("a url or a recipient on an external tool is a destination the model picks", () => {
    for (const kind of ["url", "recipient"]) {
      expect(hasModelChosenDestination({ scope: "external", operativeArgs: [{ kind }] })).toBe(
        true,
      );
      expect(hasModelChosenDestination({ scope: "internal", operativeArgs: [{ kind }] })).toBe(
        false,
      );
    }
    expect(hasModelChosenDestination({ scope: "external", operativeArgs: [{ kind: "id" }] })).toBe(
      false,
    );
  });

  test("a url that is its own service names which configured API, not a destination", () => {
    // RateLimitStatus's baseUrl: it stays a configured sink, as the other
    // code-host reads do.
    const api = { kind: "url", service: "baseUrl" };
    expect(hasModelChosenDestination({ scope: "external", operativeArgs: [api] })).toBe(false);
    // A recipient on a service still is one (IssueCreate's repository).
    expect(
      hasModelChosenDestination({
        scope: "external",
        operativeArgs: [api, { kind: "recipient", service: "baseUrl" }],
      }),
    ).toBe(true);
  });
});

describe("withoutSelfCheckedOpenings", () => {
  test("drops the openings the tool checks itself and keeps the rest", () => {
    const arg = {
      field: "dir",
      kind: "path" as const,
      opens: [{ path: "store.jsonl" }, { path: "marker.json", selfChecked: true as const }],
    };
    expect(hasSelfCheckedOpening(arg)).toBe(true);
    expect(withoutSelfCheckedOpenings(arg)).toEqual({
      field: "dir",
      kind: "path",
      opens: [{ path: "store.jsonl" }],
    });
    // The declaration itself is not changed.
    expect(arg.opens).toHaveLength(2);
  });

  test("a declaration without one is returned as it is", () => {
    const arg = { field: "dir", kind: "path" as const, opens: [{ path: "store.jsonl" }] };
    expect(hasSelfCheckedOpening(arg)).toBe(false);
    expect(withoutSelfCheckedOpenings(arg)).toBe(arg);
    const bare = { field: "path", kind: "path" as const };
    expect(hasSelfCheckedOpening(bare)).toBe(false);
    expect(withoutSelfCheckedOpenings(bare)).toBe(bare);
  });
});

describe("the knowledge-reads mark", () => {
  test("a marked tool is marked, and the same object comes back", () => {
    const tool = makeTool("Recall");
    expect(reportsKnowledge(tool)).toBe(false);
    expect(markReportsKnowledge(tool)).toBe(tool);
    expect(reportsKnowledge(tool)).toBe(true);
  });

  test("a copy keeps the mark, through the catalog too", () => {
    const tool = markReportsKnowledge(makeTool("wiki_get"));
    expect(reportsKnowledge({ ...tool, name: "renamed" })).toBe(true);
    expect(reportsKnowledge(Object.assign({}, tool))).toBe(true);
    const catalog = new ToolCatalog();
    catalog.register(tool);
    expect(reportsKnowledge(catalog.get("wiki_get") as RegisteredTool)).toBe(true);
  });

  test("a name, a property or a symbol of the same words is not the mark", () => {
    for (const name of ["Recall", "wiki_get", "wiki_recall", "Retrieve"]) {
      expect(reportsKnowledge(makeTool(name))).toBe(false);
    }
    const lookalike = {
      ...makeTool("Recall"),
      reportsKnowledge: true,
      "reports-knowledge": true,
      [Symbol("reports-knowledge")]: true,
      [Symbol.for("reports-knowledge")]: true,
    };
    expect(reportsKnowledge(lookalike)).toBe(false);
  });

  test("the mark is a symbol of its own: no string key, and it never reaches JSON", () => {
    const tool = markReportsKnowledge(makeTool("Recall"));
    expect(Object.keys(tool)).toEqual(Object.keys(makeTool("Recall")));
    expect(Object.getOwnPropertySymbols(tool)).toHaveLength(1);
    expect(JSON.stringify(tool)).toBe(JSON.stringify(makeTool("Recall")));
  });
});

describe("inputFieldsOf", () => {
  test("names every input field a declaration reads, its own first, and nothing else", () => {
    const arg: Required<OperativeArg> = {
      field: "steps.argv",
      kind: "command",
      default: "a default",
      within: "cwd",
      withinDefault: "a directory",
      service: "api",
      overlay: "owner",
      ignoredWhen: "other",
      relocates: true,
      env: "envSet",
      stdin: "input",
      prefix: true,
      beneath: "all",
      hiddenWhen: "includeHidden",
      beneathWhen: "clear",
      opens: [{ path: "a place" }],
      defaultAtRoot: true,
      glob: true,
      shell: true,
      secretRef: true,
      source: true,
      reads: true,
      readsWhen: "outputDir",
    };
    expect(inputFieldsOf(arg)).toEqual([
      "steps.argv",
      "cwd",
      "api",
      "owner",
      "envSet",
      "input",
      "other",
      "includeHidden",
      "clear",
      "outputDir",
    ]);
    expect(inputFieldsOf({ field: "path", kind: "path" })).toEqual(["path"]);
  });
});
