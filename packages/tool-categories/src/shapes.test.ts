import { describe, expect, test } from "bun:test";
import { ACTION_CLASSES, BUILTIN_TOOLS } from "./builtins";
import { planRepositoryInits, planToolConfigInits, stampedBlocks } from "./config";
import { CATEGORIES, leafCategories } from "./registry";
import {
  BuiltinToolError,
  SHAPE_TOOL_PROFILES,
  type ToolShape,
  builtinKeyForName,
  builtinToolsFor,
  checkBuiltinTool,
  registerToolConfigs,
  registeredToolName,
  resolveBuiltinTools,
  unknownToolMessage,
} from "./shapes";

const KEYS = Object.keys(BUILTIN_TOOLS);
const SHAPES = Object.keys(SHAPE_TOOL_PROFILES) as ToolShape[];

describe("the builtin table agrees with the category registry", () => {
  const leafOwners = (key: string) =>
    leafCategories().filter((c) => (CATEGORIES[c]?.tools ?? []).includes(key));

  test("the table is the size the release claims, so a truncated file cannot pass", () => {
    expect(KEYS.length).toBeGreaterThanOrEqual(550);
  });

  test("every categorized key is in the table, and carries no shape restriction", () => {
    const categorized = new Set(leafCategories().flatMap((c) => CATEGORIES[c]?.tools ?? []));
    expect(categorized.size).toBeGreaterThanOrEqual(500);
    const missing = [...categorized].filter((k) => BUILTIN_TOOLS[k] === undefined);
    const restricted = [...categorized].filter((k) => BUILTIN_TOOLS[k]?.shapes !== undefined);
    expect({ missing, restricted }).toEqual({ missing: [], restricted: [] });
  });

  test("every shape-agnostic builtin is in exactly one leaf category", () => {
    const wrong = KEYS.filter((k) => BUILTIN_TOOLS[k]?.shapes === undefined)
      .map((k) => ({ k, leaves: leafOwners(k) }))
      .filter((x) => x.leaves.length !== 1);
    expect(wrong).toEqual([]);
  });

  test("a shape-specific builtin is in no category, so all-<category> never reaches it", () => {
    const specific = KEYS.filter((k) => BUILTIN_TOOLS[k]?.shapes !== undefined);
    expect(specific.length).toBeGreaterThan(0);
    expect(specific.filter((k) => leafOwners(k).length > 0)).toEqual([]);
  });
});

describe("names and keys", () => {
  test("every registered name differs from its key only in case", () => {
    const off = KEYS.filter((k) => BUILTIN_TOOLS[k]?.name.toLowerCase() !== k.toLowerCase());
    expect(off).toEqual([]);
  });

  test("no two keys collide once case is ignored, so a name maps back to one key", () => {
    const lower = KEYS.map((k) => k.toLowerCase());
    expect(new Set(lower).size).toBe(KEYS.length);
    for (const key of KEYS) {
      const name = registeredToolName(key) ?? "";
      expect(builtinKeyForName(name)).toBe(key);
    }
  });

  // `__` belongs to tools from outside the core: an MCP tool is
  // mcp__<server>__<tool>, and a tool list may still name it the pre-0.7.1
  // way, <server>__<tool>. A builtin spelled `a__b` would therefore share its
  // list entries (and rules) with the MCP tool mcp__a__b.
  const reservedSpelling = (s: string) => s.includes("__") || s.toLowerCase().startsWith("mcp_");

  test("no builtin key, name or export uses the spelling reserved for MCP tools", () => {
    expect(["mcp__srv__tool", "srv__tool", "MCP_x", "httpRequest"].map(reservedSpelling)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    const clash = KEYS.flatMap((k) => {
      const e = BUILTIN_TOOLS[k];
      return [k, e?.name ?? "", e?.export ?? ""].filter(reservedSpelling);
    });
    expect(clash).toEqual([]);
  });

  test("every package is a @crewhaus/tool-* package", () => {
    expect(KEYS.filter((k) => !BUILTIN_TOOLS[k]?.package.startsWith("@crewhaus/tool-"))).toEqual(
      [],
    );
  });
});

describe("checkBuiltinTool", () => {
  test("a 0.7.0 builtin is ok on every shape that runs a host catalog", () => {
    for (const shape of SHAPES) {
      if (SHAPE_TOOL_PROFILES[shape].runtime !== "host") continue;
      expect(checkBuiltinTool("jsonQuery", shape).kind).toBe("ok");
      expect(checkBuiltinTool("gitStatus", shape).kind).toBe("ok");
    }
  });

  test("an unknown name is unknown, with the nearest builtin as a hint", () => {
    const v = checkBuiltinTool("jsonQury", "graph");
    expect(v.kind).toBe("unknown");
    expect(v.kind === "unknown" && v.message).toBe(
      'unknown tool "jsonQury" — Did you mean "jsonQuery"? Run `crewhaus tools search <word>` to find a builtin by what it does.',
    );
  });

  // security-12#14's sibling: 0.7.0's emitters indexed their tool map with
  // the spec's name, so `tools: [read, constructor]` found Object and compiled
  // to `import {  } from "undefined"` on ten shapes. Every lookup now reads
  // own keys; this holds it for every Object.prototype name on every shape:
  // a bundle that runs tools refuses the name as an unknown tool, and the
  // edge leaves it unwired (the compiler has already refused it there).
  test("an Object.prototype name is an unknown tool on every shape, never a wired one", () => {
    const inherited = Object.getOwnPropertyNames(Object.prototype);
    expect(inherited).toContain("constructor");
    expect(inherited.length).toBeGreaterThanOrEqual(12);
    const wrong: string[] = [];
    let refused = 0;
    let leftOut = 0;
    for (const shape of SHAPES) {
      const edge = SHAPE_TOOL_PROFILES[shape].runtime === "edge";
      // A builtin the shape does wire, beside the name under test.
      const known = edge ? "todoWrite" : "jsonQuery";
      for (const name of inherited) {
        if (registeredToolName(name) !== undefined) wrong.push(`${name} has a registered name`);
        try {
          const { unwired, sites } = resolveBuiltinTools(shape, [{ tools: [known, name] }]);
          if (edge && unwired.includes(name) && sites[0]?.length === 1) leftOut++;
          else wrong.push(`${shape} wired ${name}`);
        } catch (err) {
          const message = err instanceof BuiltinToolError ? err.message : String(err);
          if (!edge && message.startsWith(`unknown tool "${name}"`)) refused++;
          else wrong.push(`${shape}: ${message}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    const edgeShapes = SHAPES.filter((s) => SHAPE_TOOL_PROFILES[s].runtime === "edge").length;
    expect(edgeShapes).toBe(1);
    expect({ refused, leftOut }).toEqual({
      refused: (SHAPES.length - edgeShapes) * inherited.length,
      leftOut: edgeShapes * inherited.length,
    });
  }, 30_000);

  test("an MCP name is told where MCP tools come from", () => {
    expect(unknownToolMessage("mcp__gh__search")).toContain("mcp_servers");
  });

  test("a shape-specific builtin elsewhere is refused by name, not called unknown", () => {
    const v = checkBuiltinTool("evmCall", "cli");
    expect(v.kind).toBe("refused");
    expect(v.kind === "refused" && v.message).toBe(
      'tool "evmCall" is a builtin, but the cli shape cannot run it: only the graph, workflow and crew shapes carry it. Use one of those shapes, or remove it from tools.',
    );
  });

  test("sendMessage is refused on crew with the reason crew does not need it", () => {
    const v = checkBuiltinTool("sendMessage", "crew");
    expect(v.kind === "refused" && v.message).toContain("SendMessage and Handoff");
  });

  test("evmSendTransaction compiles where 0.7.0 compiled it, with a warning that it cannot sign", () => {
    // 0.7.0 compiled it on graph, workflow and crew, and every call failed. A
    // patch release keeps such a spec compiling, and says why it cannot work.
    for (const shape of ["graph", "workflow", "crew"] as const) {
      const v = checkBuiltinTool("evmSendTransaction", shape);
      expect(v.kind).toBe("inert");
      expect(v.kind === "inert" && v.message).toBe(
        `tool "evmSendTransaction" compiles on the ${shape} shape, but no custody provider that can sign ships in this release, so every call returns an error; evmSimulate runs the same transaction without signing. Remove it from tools until a release binds it.`,
      );
    }
    expect(checkBuiltinTool("evmSendTransaction", "cli").kind).toBe("refused");
  });

  test("a chain reader compiles on its own shapes and names the registrar that binds it", () => {
    for (const key of ["evmCall", "evmSimulate"]) {
      const v = checkBuiltinTool(key, "graph");
      expect(v.kind).toBe("ok");
      expect(v.kind === "ok" && v.entry.chainSymbol).toMatch(/^bind\w+Chains$/);
    }
  });

  test("the edge refuses host builtins with the reason, and runs its own set", () => {
    const git = checkBuiltinTool("gitStatus", "cf-worker");
    expect(git.kind === "refused" && git.message).toContain("starts a host process");
    const py = checkBuiltinTool("python", "cf-worker");
    expect(py.kind === "refused" && py.message).toContain("sandbox");
    const json = checkBuiltinTool("jsonQuery", "cf-worker");
    expect(json.kind === "refused" && json.message).toContain("does not wire it");
    expect(checkBuiltinTool("webFetch", "cf-worker").kind).toBe("ok");
    // 0.7.1 — SendMessage sends through a channel adapter only the channel
    // daemon registers; a Worker has none, so the edge does not wire it.
    const send = checkBuiltinTool("sendMessage", "cf-worker");
    expect(send.kind === "refused" && send.message).toContain("does not wire it");
  });

  test("builtinToolsFor matches checkBuiltinTool on every shape", () => {
    let checked = 0;
    for (const shape of SHAPES) {
      const carried = new Set(builtinToolsFor(shape));
      if (SHAPE_TOOL_PROFILES[shape].runtime === "none") {
        expect(carried.size).toBe(0);
        continue;
      }
      for (const key of KEYS) {
        const kind = checkBuiltinTool(key, shape).kind;
        expect(carried.has(key)).toBe(kind === "ok" || kind === "inert");
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(KEYS.length * 5);
  });

  test("the cli shape carries every categorized builtin, and the shape-specific ones that name it", () => {
    const cli = builtinToolsFor("cli");
    const categorized = new Set(leafCategories().flatMap((c) => CATEGORIES[c]?.tools ?? []));
    expect([...categorized].filter((k) => !cli.includes(k))).toEqual([]);
    expect(cli.filter((k) => !categorized.has(k))).toEqual(
      KEYS.filter((k) => BUILTIN_TOOLS[k]?.shapes?.includes("cli") === true).sort(),
    );
  });

  test("the workspace tools are carried by exactly the shapes that deliver work", () => {
    for (const key of ["workspaceOpen", "workspaceCheck", "workspacePublish"]) {
      expect(BUILTIN_TOOLS[key]?.shapes).toEqual([
        "cli",
        "workflow",
        "channel",
        "managed",
        "batch",
      ]);
      expect(BUILTIN_TOOLS[key]?.repositorySymbol).toBe("bindWorkspaceRepositories");
    }
    // Running a project's own checks is drafting; only publishing publishes.
    expect(BUILTIN_TOOLS["workspaceCheck"]?.actionClass).toBe("draft");
    expect(BUILTIN_TOOLS["workspaceOpen"]?.actionClass).toBe("draft");
    expect(BUILTIN_TOOLS["workspacePublish"]?.actionClass).toBe("publish");
    for (const entry of Object.values(BUILTIN_TOOLS)) {
      if (entry.actionClass !== undefined) expect(ACTION_CLASSES).toContain(entry.actionClass);
    }
  });
  test("the project tools ride the same shapes, and only OutcomesRefresh reads the repositories block", () => {
    const project = [
      "sourcesRefresh",
      "sourceList",
      "sourceGet",
      "projectMap",
      "outcomesRefresh",
      "projectReport",
    ];
    for (const key of project) {
      expect(BUILTIN_TOOLS[key]?.package).toBe("@crewhaus/tool-project");
      expect(BUILTIN_TOOLS[key]?.shapes).toEqual([
        "cli",
        "workflow",
        "channel",
        "managed",
        "batch",
      ]);
    }
    expect(project.filter((k) => BUILTIN_TOOLS[k]?.repositorySymbol !== undefined)).toEqual([
      "outcomesRefresh",
    ]);
    expect(BUILTIN_TOOLS["outcomesRefresh"]?.repositorySymbol).toBe("bindWorkspaceRepositories");
    expect(project.filter((k) => BUILTIN_TOOLS[k]?.io === "network")).toEqual([
      "sourcesRefresh",
      "outcomesRefresh",
    ]);
  });
});

describe("planToolConfigInits — the one tool_config rule", () => {
  test("a tool's own config reaches its registrar", () => {
    const plan = planToolConfigInits([
      { tools: ["fetch"], toolConfigs: { fetch: { allowed_origins: ["https://a.test"] } } },
    ]);
    expect(plan).toEqual([
      {
        key: "fetch",
        package: "@crewhaus/tool-fetch",
        initSymbol: "registerFetchConfig",
        config: { allowed_origins: ["https://a.test"] },
        where: "tool_config.fetch",
      },
    ]);
  });

  test("the codeExecution alias reaches only the code-execution registrar", () => {
    const plan = planToolConfigInits([
      { tools: ["webFetch", "python"], toolConfigs: { codeExecution: { image: "py" } } },
    ]);
    expect(plan.map((p) => p.initSymbol)).toEqual(["registerCodeExecutionConfig"]);
  });

  test("tools sharing a registrar register once", () => {
    const plan = planToolConfigInits([
      { tools: ["python", "javascript"], toolConfigs: { javascript: { a: 1 }, python: { a: 1 } } },
      { tools: ["shell"], toolConfigs: { shell: { a: 1 } } },
    ]);
    expect(plan).toHaveLength(1);
    expect(plan[0]?.config).toEqual({ a: 1 });
  });

  test("two different blocks for one registrar are refused, naming both keys", () => {
    expect(() =>
      planToolConfigInits([
        {
          tools: ["python", "javascript"],
          toolConfigs: { javascript: { a: 1 }, python: { b: 2 } },
        },
      ]),
    ).toThrow(/tool_config\.javascript and tool_config\.python both configure code execution/);
  });
});

describe("resolveBuiltinTools", () => {
  test("one import per package, symbols sorted, per-site identifiers in order", () => {
    const r = resolveBuiltinTools("graph", [
      { tools: ["grep", "read"] },
      { tools: ["jsonQuery", "read"], toolConfigs: {} },
    ]);
    expect(r.imports).toEqual([
      'import { jsonQuery } from "@crewhaus/tool-data";',
      'import { grep, read } from "@crewhaus/tool-fs";',
    ]);
    expect(r.sites).toEqual([
      ["grep", "read"],
      ["jsonQuery", "read"],
    ]);
    expect(r.packages).toEqual(["@crewhaus/tool-data", "@crewhaus/tool-fs"]);
    expect(r.sandbox).toBe(false);
  });

  test("a registrar is imported beside its tool and called once", () => {
    const r = resolveBuiltinTools("channel", [
      { tools: ["webFetch"], toolConfigs: { webFetch: { allowed_domains: ["a.test"] } } },
    ]);
    expect(r.imports).toEqual([
      'import { registerWebFetchConfig, webFetch } from "@crewhaus/tool-web";',
    ]);
    expect(r.inits).toEqual(['registerWebFetchConfig({"allowed_domains":["a.test"]});']);
  });

  test("a code-execution tool sets the sandbox flag", () => {
    expect(resolveBuiltinTools("managed", [{ tools: ["python"] }]).sandbox).toBe(true);
  });

  test("a host shape throws the checker's message for a name it cannot run", () => {
    expect(() => resolveBuiltinTools("workflow", [{ tools: ["nope"] }])).toThrow(BuiltinToolError);
    expect(() => resolveBuiltinTools("cli", [{ tools: ["evmCall"] }])).toThrow(
      /only the graph, workflow and crew shapes carry it/,
    );
  });

  test("the edge aliases what it wires and leaves out the rest, without throwing", () => {
    const r = resolveBuiltinTools("cf-worker", [
      { tools: ["webFetch", "gitStatus", "webSearch", "myCustom", "webFetch"] },
    ]);
    expect(r.imports).toEqual([
      'import { webFetch as __t_webFetch, webSearch as __t_webSearch } from "@crewhaus/tool-web";',
    ]);
    expect(r.sites).toEqual([["__t_webFetch", "__t_webSearch"]]);
    expect(r.unwired).toEqual(["gitStatus", "myCustom"]);
  });
});

describe("a daemon shape checks each variable its blocks read just before the registration that reads it", () => {
  // The shapes whose bundle boots from daemon.ts and carries a tool catalog.
  const DAEMON_SHAPES = ["channel", "managed", "crew"] as const;
  const READS_ORIGIN = [
    { tools: ["httpRequest"], toolConfigs: { http: { allowed_origins: ["$ORIGIN"] } } },
  ];
  const CHECK =
    'if (!process.env["ORIGIN"]) { process.stderr.write("tool_config.http.allowed_origins[0] reads $ORIGIN, but ORIGIN is not set. Set ORIGIN in the environment the harness starts in.\\n"); process.exit(2); }';
  const REGISTRATION =
    'applyToolConfig(registerHttpConfig, {"allowed_origins":["$ORIGIN"]}, "tool_config.http", process.env);';

  test("channel, managed and crew check the variable, then register as before", () => {
    const cli = resolveBuiltinTools("cli", READS_ORIGIN);
    expect(cli.inits).toEqual([REGISTRATION]);
    for (const shape of DAEMON_SHAPES) {
      const r = resolveBuiltinTools(shape, READS_ORIGIN);
      expect({ shape, inits: r.inits }).toEqual({ shape, inits: [CHECK, REGISTRATION] });
      // The check imports nothing.
      expect({ shape, imports: r.imports }).toEqual({ shape, imports: cli.imports });
    }
  });

  test("a registration ahead of the first read runs before the check, as it always has", () => {
    const IMAGE = 'registerImageGenerationConfig({"model":"gpt-image-1"});';
    const blocks = {
      http: { allowed_origins: ["$ORIGIN"] },
      imageGenerate: { model: "gpt-image-1" },
    };
    for (const shape of DAEMON_SHAPES) {
      // The site's tool order is the registration order.
      const imageFirst = resolveBuiltinTools(shape, [
        { tools: ["imageGenerate", "httpRequest"], toolConfigs: blocks },
      ]);
      expect({ shape, inits: imageFirst.inits }).toEqual({
        shape,
        inits: [IMAGE, CHECK, REGISTRATION],
      });
      const httpFirst = resolveBuiltinTools(shape, [
        { tools: ["httpRequest", "imageGenerate"], toolConfigs: blocks },
      ]);
      expect({ shape, inits: httpFirst.inits }).toEqual({
        shape,
        inits: [CHECK, REGISTRATION, IMAGE],
      });
    }
    // A variable read again later is not checked again; a new one is checked
    // just before the registration that first reads it.
    const both = resolveBuiltinTools("managed", [
      {
        tools: ["httpRequest", "imageGenerate"],
        toolConfigs: {
          http: { allowed_origins: ["$ORIGIN"] },
          imageGenerate: { openaiBaseUrl: "$ORIGIN", model: "$IMAGE_MODEL" },
        },
      },
    ]);
    expect(both.inits).toEqual([
      CHECK,
      REGISTRATION,
      'if (!process.env["IMAGE_MODEL"]) { process.stderr.write("tool_config.imageGenerate.model reads $IMAGE_MODEL, but IMAGE_MODEL is not set. Set IMAGE_MODEL in the environment the harness starts in.\\n"); process.exit(2); }',
      'applyToolConfig(registerImageGenerationConfig, {"openaiBaseUrl":"$ORIGIN","model":"$IMAGE_MODEL"}, "tool_config.imageGenerate", process.env);',
    ]);
  });

  test("every other shape, and a daemon shape that reads no variable, is unchanged", () => {
    const others = SHAPES.filter(
      (s) =>
        SHAPE_TOOL_PROFILES[s].runtime === "host" &&
        !(DAEMON_SHAPES as ReadonlyArray<string>).includes(s),
    );
    expect(others.sort()).toEqual([
      "batch",
      "browser",
      "cli",
      "eval",
      "graph",
      "research",
      "workflow",
    ]);
    for (const shape of others) {
      const { inits } = resolveBuiltinTools(shape, READS_ORIGIN);
      expect({ shape, inits }).toEqual({ shape, inits: [REGISTRATION] });
    }
    const literal = [
      { tools: ["httpRequest"], toolConfigs: { http: { allowed_origins: ["https://a.test"] } } },
    ];
    const cli = resolveBuiltinTools("cli", literal);
    expect(cli.inits).toEqual(['registerHttpConfig({"allowed_origins":["https://a.test"]});']);
    for (const shape of DAEMON_SHAPES) {
      const r = resolveBuiltinTools(shape, literal);
      expect({ shape, inits: r.inits, imports: r.imports }).toEqual({
        shape,
        inits: cli.inits,
        imports: cli.imports,
      });
    }
  });

  test("the shapes that check are exactly channel, crew and managed", () => {
    expect(SHAPES.filter((s) => SHAPE_TOOL_PROFILES[s].daemonEntry === true).sort()).toEqual([
      "channel",
      "crew",
      "managed",
    ]);
  });
});

describe("planRepositoryInits — the repositories block reaches the workspace tools", () => {
  const binding = {
    name: "app",
    host: "github",
    repo: "acme/app",
    base: "main",
    branchPrefix: "crewhaus/",
    checks: [],
    checkTimeoutMs: 600_000,
    pullRequests: {
      draft: true,
      maxFiles: 20,
      maxLines: 800,
      revalidate: "rebase",
      require: ["acceptance"],
    },
    server: { api: "https://api.github.com", git: "https://github.com" },
  } as const;
  const site = {
    tools: ["workspaceOpen", "workspacePublish"],
    toolConfigs: { codehost: { token_env: "GITHUB_TOKEN" } },
  };

  test("one literal registration, with the token variable's name and no value", () => {
    const plan = planRepositoryInits([site], {
      repositories: [binding],
      intent: { purpose: "$HOME" },
      evaluation: { grader: { type: "contains" } },
    });
    expect(plan).toEqual([
      {
        key: "repositories",
        package: "@crewhaus/tool-work",
        initSymbol: "bindWorkspaceRepositories",
        config: {
          repositories: [binding],
          tokenEnv: "GITHUB_TOKEN",
          intent: { purpose: "$HOME" },
        },
        where: "",
        literal: true,
      },
    ]);
  });

  test("a spec listing OutcomesRefresh alone plans tool-work's registrar; one listing SourcesRefresh alone plans none", () => {
    // The spec's revision is the last key, and absent when it is not known.
    const stamped = planRepositoryInits(
      [site],
      stampedBlocks({ repositories: [binding], intent: { purpose: "x" } }, "sha256:x"),
    );
    expect(Object.keys(stamped[0]?.config as object)).toEqual([
      "repositories",
      "tokenEnv",
      "intent",
      "specHash",
    ]);
    const blocks = { repositories: [binding] };
    expect(stampedBlocks(blocks, undefined)).toBe(blocks);
    const outcomes = planRepositoryInits([{ tools: ["outcomesRefresh"] }], {
      repositories: [binding],
    });
    expect(outcomes.map((p) => [p.package, p.initSymbol])).toEqual([
      ["@crewhaus/tool-work", "bindWorkspaceRepositories"],
    ]);
    expect(
      planRepositoryInits([{ tools: ["sourcesRefresh", "sourceList"] }], {
        repositories: [binding],
      }),
    ).toEqual([]);
  });

  test("nothing without the block, and nothing without a workspace tool", () => {
    expect(planRepositoryInits([site], {})).toEqual([]);
    expect(planRepositoryInits([site], undefined)).toEqual([]);
    expect(planRepositoryInits([{ tools: ["workList"] }], { repositories: [binding] })).toEqual([]);
  });

  test("a text that is a variable's name is handed over as that text", async () => {
    let got: unknown;
    const plan = await registerToolConfigs(
      [site],
      async () => ({
        bindWorkspaceRepositories: (config: unknown) => {
          got = config;
        },
      }),
      {
        env: { HOME: "/planted" },
        repositories: { repositories: [binding], intent: { purpose: "$HOME" } },
      },
    );
    expect(plan.map((p) => p.initSymbol)).toEqual(["bindWorkspaceRepositories"]);
    expect((got as { intent: { purpose: string } }).intent.purpose).toBe("$HOME");
    expect(JSON.stringify(got)).not.toContain("/planted");
    // A bundle calls the registrar with the same text; a daemon's boot checks no variable for it.
    const resolved = resolveBuiltinTools("managed", [site], {
      repositories: [binding],
      intent: { purpose: "$HOME" },
    });
    expect(resolved.inits).toEqual([
      `bindWorkspaceRepositories(${JSON.stringify({
        repositories: [binding],
        tokenEnv: "GITHUB_TOKEN",
        intent: { purpose: "$HOME" },
      })});`,
    ]);
  });

  test("the codehost block is read by a workspace tool, so it is not called unused", () => {
    expect(planToolConfigInits([site])).toEqual([]);
  });
});
