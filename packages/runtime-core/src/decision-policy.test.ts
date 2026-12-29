/**
 * What the agreement stamps on a parked call: a call that changes the harness's own setup
 * is the owner's to decide, and the owner-only tools park for the owner whatever a literal
 * places them in.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  BUILTIN_DEFAULT_RULES,
  type DecisionPolicyLiteral,
  HARNESS_MEMORY_FILES,
  type ToolCallContext,
  emptyRuleSet,
  evaluate,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import {
  type AuthorityBlock,
  type CarriedTools,
  HARNESS_LOADED_DIRS,
  NAMED_SHELL_PATTERNS,
  expandAuthority,
  flagsOf,
  mcpServerFiles,
} from "@crewhaus/permission-engine/authority";
import { SKILLS_RELATIVE } from "@crewhaus/skills-registry";
import { operativeValuesOf } from "@crewhaus/tool-executor";
import { lower } from "../../compiler/src/index";
import { parseSpec } from "../../spec/src/index";
import { classOfTool, parkStamps, requiredClassOf, writtenArgsOf } from "./decision-policy";
import { canonicalWorkspacePath } from "./path-canonical";
import { CANONICAL_MEMORY_FILES } from "./project-memory";
import { runtimeStateRoots } from "./state-roots";

const TMP: string[] = [];
afterAll(() => {
  for (const dir of TMP) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  TMP.push(dir);
  return dir;
}

const WRITE = { name: "Write", readOnly: false, scope: "internal", destructive: true } as const;
const prepare = expandAuthority({ preset: "prepare" }, { tools: ["write"] });
const literal: DecisionPolicyLiteral = {
  revision: "sha256:0",
  classOf: prepare.policy.classOf,
  raises: prepare.policy.raises,
  allow: prepare.policy.allow,
};

function writeAt(cwd: string, raw: string): ToolCallContext {
  return {
    toolName: "Write",
    input: { path: raw, content: "x" },
    operativeValues: canonicalWorkspacePath(raw, cwd),
    readOnly: false,
    destructive: true,
  };
}

describe("the harness's own setup is the owner's to decide", () => {
  test("a write to a spec kept outside the working directory asks under the agreement's rules", () => {
    const cwd = tempDir("decision-policy-cwd-");
    const away = tempDir("decision-policy-spec-");
    const rules = {
      ...emptyRuleSet,
      yaml: prepare.rules.map((r) => ({
        type: r.type,
        pattern: r.pattern,
        source: "yaml" as const,
      })),
      builtin: [...BUILTIN_DEFAULT_RULES],
    };
    expect(evaluate(writeAt(cwd, join(away, "crewhaus.yaml")), "default", rules)).toBe("ask");
    expect(evaluate(writeAt(cwd, "crewhaus.yaml"), "default", rules)).toBe("ask");
    expect(evaluate(writeAt(cwd, join("src", "x.ts")), "default", rules)).toBe("allow");
  });

  test("its park is govern and names the owner; any other write parks as draft", () => {
    const cwd = tempDir("decision-policy-cwd-");
    const at = "2026-12-01T00:00:00.000Z";
    for (const raw of [
      "crewhaus.yaml",
      "AGENTS.md",
      join("skills", "new.md"),
      join(".crewhaus", "x.json"),
    ]) {
      expect({ raw, ...pick(parkStamps(WRITE, writeAt(cwd, raw), literal, at)) }).toEqual({
        raw,
        actionClass: "govern",
        requiredClass: "owner",
      });
    }
    expect(pick(parkStamps(WRITE, writeAt(cwd, join("src", "x.ts")), literal, at))).toEqual({
      actionClass: "draft",
      requiredClass: "maintainer",
    });
  });

  test("the memory files the agreement protects are the ones the runtime loads", () => {
    expect([...HARNESS_MEMORY_FILES]).toEqual([...CANONICAL_MEMORY_FILES]);
  });
});

describe("the owner-only tools park for the owner", () => {
  test("EvalBaselinePin, DatasetPut, GoldenUpdate, DoctorFix and HooksManage need the owner", () => {
    for (const name of [
      "EvalBaselinePin",
      "DatasetPut",
      "GoldenUpdate",
      "DoctorFix",
      "HooksManage",
    ]) {
      const flags = flagsOf(name);
      expect(flags).toBeDefined();
      const tool = {
        name,
        readOnly: flags?.readOnly ?? false,
        ...(flags?.scope !== undefined ? { scope: flags.scope } : {}),
        destructive: false,
        requireJustification: false,
      };
      expect({ name, decider: requiredClassOf(tool, undefined) }).toEqual({
        name,
        decider: "owner",
      });
      expect({ name, decider: requiredClassOf(tool, literal) }).toEqual({ name, decider: "owner" });
    }
  });
});

function pick(stamps: { readonly actionClass: string; readonly requiredClass: string }) {
  return { actionClass: stamps.actionClass, requiredClass: stamps.requiredClass };
}

/** The generated rules of `block` over `carried`, as the gate reads them, with the builtin rules. */
function rulesOf(block: AuthorityBlock, carried: CarriedTools) {
  return {
    ...emptyRuleSet,
    yaml: expandAuthority(block, carried).rules.map((r) => ({
      type: r.type,
      pattern: r.pattern,
      source: "yaml" as const,
    })),
    builtin: [...BUILTIN_DEFAULT_RULES],
  };
}

/** The literal a park reads under `block`. */
function literalOf(block: AuthorityBlock, carried: CarriedTools): DecisionPolicyLiteral {
  const expanded = expandAuthority(block, carried);
  return {
    revision: "sha256:0",
    classOf: expanded.policy.classOf,
    raises: expanded.policy.raises,
    allow: expanded.policy.allow,
    ...(expanded.policy.setupFiles !== undefined ? { setupFiles: expanded.policy.setupFiles } : {}),
  };
}

/**
 * A call of builtin `name` at `cwd` as the gate reads it: its operative values canonicalised
 * against the workspace, and the values of the fields it writes, as the runtime hands a park.
 */
function realCall(
  cwd: string,
  name: string,
  input: Record<string, unknown>,
): ToolCallContext & { readonly writtenValues?: ToolCallContext["operativeValues"] } {
  const flags = flagsOf(name);
  if (flags === undefined) throw new Error(`no flags for ${name}`);
  const canonicalizePath = (raw: string) => canonicalWorkspacePath(raw, cwd);
  const args = flags.operativeArgs as never;
  const operativeValues = operativeValuesOf(args, input, { canonicalizePath });
  const written = writtenArgsOf(flags.operativeArgs, input);
  const writtenValues =
    written === undefined
      ? undefined
      : written.length === 0
        ? []
        : (operativeValuesOf(written as never, input, { canonicalizePath }) ?? []);
  return {
    toolName: flags.name,
    input,
    ...(operativeValues !== undefined ? { operativeValues } : {}),
    ...(writtenValues !== undefined ? { writtenValues } : {}),
    readOnly: flags.readOnly,
    destructive: flags.destructive,
  };
}

function toolOf(name: string) {
  const flags = flagsOf(name);
  if (flags === undefined) throw new Error(`no flags for ${name}`);
  return {
    name: flags.name,
    readOnly: flags.readOnly,
    ...(flags.scope !== undefined ? { scope: flags.scope } : {}),
    destructive: flags.destructive,
    ...(flags.requiresSandbox === true ? { requiresSandbox: true } : {}),
    ...(flags.operativeArgs !== undefined ? { operativeArgs: flags.operativeArgs as never } : {}),
  };
}

const AT = "2026-12-01T00:00:00.000Z";

describe("a tool's own store and a work item's checkout are not the harness's setup", () => {
  const STORE_TOOLS = ["kvSet", "noteWrite", "emitTraceEvent", "write", "edit", "ledgerPost"];

  test("under Prepare, a store tool's default store runs on its own and parks as draft", () => {
    const cwd = tempDir("decision-policy-store-");
    const block: AuthorityBlock = { preset: "prepare" };
    const carried = { tools: STORE_TOOLS };
    const rules = rulesOf(block, carried);
    const lit = literalOf(block, carried);
    for (const [name, input] of [
      ["KvSet", { key: "k", value: "v" }],
      ["NoteWrite", { title: "t", body: "b" }],
      ["EmitTraceEvent", { name: "custom.x" }],
    ] as const) {
      const call = realCall(cwd, name, { ...input });
      expect({ name, decision: evaluate(call, "default", rules) }).toEqual({
        name,
        decision: "allow",
      });
      expect({ name, ...pick(parkStamps(toolOf(name), call, lit, AT)) }).toEqual({
        name,
        actionClass: "draft",
        requiredClass: "maintainer",
      });
    }
  });

  test("under Prepare, a write into .crewhaus still asks and parks for the owner", () => {
    const cwd = tempDir("decision-policy-store-");
    const block: AuthorityBlock = { preset: "prepare" };
    const carried = { tools: STORE_TOOLS };
    const rules = rulesOf(block, carried);
    const lit = literalOf(block, carried);
    for (const [name, input] of [
      ["Edit", { path: ".crewhaus/knowledge.json", old_string: "a", new_string: "b" }],
      ["Write", { path: ".crewhaus/x", content: "x" }],
      ["Write", { path: ".crewhaus/commands/x.md", content: "x" }],
    ] as const) {
      const call = realCall(cwd, name, { ...input });
      expect({ name, input, decision: evaluate(call, "default", rules) }).toEqual({
        name,
        input,
        decision: "ask",
      });
      expect({ name, input, ...pick(parkStamps(toolOf(name), call, lit, AT)) }).toEqual({
        name,
        input,
        actionClass: "govern",
        requiredClass: "owner",
      });
    }
    // A store whose path field is not a relocating one asks on its default, under .crewhaus/.
    expect(evaluate(realCall(cwd, "LedgerPost", {}), "default", rules)).toBe("ask");
  });

  test("under Operate, an edit in a work item's checkout runs on its own and parks as draft", () => {
    const cwd = tempDir("decision-policy-wt-");
    mkdirSync(join(cwd, ".crewhaus", "workspaces", "app", "wt", "wi_1", "src"), {
      recursive: true,
    });
    const block: AuthorityBlock = { preset: "operate" };
    const carried = { tools: ["write", "edit", "kvSet"] };
    const rules = rulesOf(block, carried);
    const lit = literalOf(block, carried);
    const file = ".crewhaus/workspaces/app/wt/wi_1/src/a.ts";
    for (const call of [
      realCall(cwd, "Write", { path: file, content: "x" }),
      realCall(cwd, "Edit", { path: file, old_string: "a", new_string: "b" }),
      realCall(cwd, "KvSet", { key: "k", value: "v" }),
    ]) {
      expect({ tool: call.toolName, decision: evaluate(call, "default", rules) }).toEqual({
        tool: call.toolName,
        decision: "allow",
      });
      expect(pick(parkStamps(toolOf(call.toolName), call, lit, AT)).actionClass).toBe("draft");
    }
    expect(
      evaluate(
        realCall(cwd, "Write", { path: ".crewhaus/commands/x.md", content: "x" }),
        "default",
        rules,
      ),
    ).toBe("ask");
  });
});

describe("a tool that acts beneath a directory names the setup only at the root", () => {
  test("under Prepare, a walk of build runs on its own, a walk of the root asks", () => {
    const cwd = tempDir("decision-policy-walk-");
    mkdirSync(join(cwd, "build"));
    mkdirSync(join(cwd, "src"));
    const block: AuthorityBlock = { preset: "prepare" };
    const carried = { tools: ["removePath", "knowledgeSync", "gitAdd"] };
    const rules = rulesOf(block, carried);
    const lit = literalOf(block, carried);
    expect(evaluate(realCall(cwd, "RemovePath", { path: "build" }), "default", rules)).toBe(
      "allow",
    );
    expect(evaluate(realCall(cwd, "KnowledgeSync", { dir: "." }), "default", rules)).toBe("ask");
    const add = realCall(cwd, "GitAdd", { paths: ["src"] });
    const own = parkStamps(toolOf("GitAdd"), { ...add, writtenValues: [] }, lit, AT).actionClass;
    expect(own).not.toBe("govern");
    expect(pick(parkStamps(toolOf("GitAdd"), add, lit, AT))).toEqual({
      actionClass: own,
      requiredClass: requiredClassOf(toolOf("GitAdd"), lit),
    });
    expect(
      pick(
        parkStamps(toolOf("KnowledgeSync"), realCall(cwd, "KnowledgeSync", { dir: "." }), lit, AT),
      ),
    ).toEqual({
      actionClass: "govern",
      requiredClass: "owner",
    });
  });
});

describe("a file a stdio MCP server starts from asks before it changes", () => {
  test("under Prepare, Write(mcp/server.js) asks and Write(src/x.ts) runs on its own", () => {
    const cwd = tempDir("decision-policy-mcp-");
    const rules = rulesOf(
      { preset: "prepare" },
      {
        tools: ["write"],
        mcpServers: ["x"],
        mcpServerFiles: mcpServerFiles("node", ["mcp/server.js"]),
      },
    );
    expect(
      evaluate(realCall(cwd, "Write", { path: "mcp/server.js", content: "x" }), "default", rules),
    ).toBe("ask");
    expect(
      evaluate(realCall(cwd, "Write", { path: "mcp/lib.js", content: "x" }), "default", rules),
    ).toBe("ask");
    expect(
      evaluate(realCall(cwd, "Write", { path: "src/x.ts", content: "x" }), "default", rules),
    ).toBe("allow");
  });
});

describe("with the confirmed line, a listed check that names the setup asks", () => {
  test("a redirection or a report file over the spec or a memory file asks; the check runs", () => {
    const cwd = tempDir("decision-policy-bash-");
    const rules = rulesOf(
      {
        preset: "prepare",
        classes: { draft: { commands: ["bun test", "bun run"], checks_on: "this-computer" } },
      },
      { tools: ["bash"] },
    );
    for (const command of [
      "bun test > AGENTS.md",
      "bun test > agents.md",
      "bun test > crewhaus.yaml",
      "bun test --reporter=junit --reporter-outfile=crewhaus.yaml",
      "bun run git push origin main",
    ]) {
      expect({
        command,
        decision: evaluate(realCall(cwd, "Bash", { command }), "default", rules),
      }).toEqual({
        command,
        decision: "ask",
      });
    }
    expect(evaluate(realCall(cwd, "Bash", { command: "bun test" }), "default", rules)).toBe(
      "allow",
    );
    expect(evaluate(realCall(cwd, "Bash", { command: "bun test unit" }), "default", rules)).toBe(
      "allow",
    );
  });
});

describe("what a harness's evals measure with, and the files a spec names, park for the owner", () => {
  const PRESETS = ["prepare", "operate"] as const;
  const noProperty = (stamps: object) => !Object.hasOwn(stamps, "classAllows");

  test("each eval input and carried exam or spec file asks and parks {govern, owner}", () => {
    for (const preset of PRESETS) {
      const cwd = tempDir("decision-policy-eval-");
      const protectedRoots = runtimeStateRoots(undefined, undefined, cwd, {}, undefined);
      const block: AuthorityBlock = { preset };
      const carried = { tools: ["write", "edit"], setupFiles: ["agent.yaml", "exam/graders.yaml"] };
      const rules = rulesOf(block, carried);
      const lit = literalOf(block, carried);
      const graders = [
        "eval/graders.yaml",
        "./eval/graders.yaml",
        join(cwd, "eval", "graders.yaml"),
      ];
      const calls = [
        ...graders.map((path) => realCall(cwd, "Write", { path, content: "x" })),
        ...graders.map((path) => realCall(cwd, "Edit", { path, old_string: "a", new_string: "b" })),
        ...[
          "graders.yaml",
          "eval/dataset.jsonl",
          "eval/sentinel.jsonl",
          "eval/sentinel-baseline/x.json",
          "exam/graders.yaml",
          "agent.yaml",
        ].map((path) => realCall(cwd, "Write", { path, content: "x" })),
      ];
      for (const call of calls) {
        const stamps = parkStamps(toolOf(call.toolName), call, lit, AT);
        expect({
          preset,
          tool: call.toolName,
          input: call.input,
          decision: evaluate(call, "default", rules, { protectedRoots }),
          ...pick(stamps),
          noClassAllows: noProperty(stamps),
        }).toEqual({
          preset,
          tool: call.toolName,
          input: call.input,
          decision: "ask",
          actionClass: "govern",
          requiredClass: "owner",
          noClassAllows: true,
        });
      }
      const src = realCall(cwd, "Write", { path: "src/x.ts", content: "x" });
      expect(evaluate(src, "default", rules, { protectedRoots })).toBe("allow");
      expect(pick(parkStamps(toolOf("Write"), src, lit, AT))).toEqual({
        actionClass: "draft",
        requiredClass: "maintainer",
      });
      // The gate records stay the floor's: no rule lifts them.
      const judge = evaluateWithReason(
        realCall(cwd, "Write", { path: ".crewhaus/graders/judge.ts", content: "x" }),
        "default",
        rules,
        { protectedRoots },
      );
      expect(judge.decision).toBe("deny");
      expect(judge.reason ?? "").toContain("gate records");
      expect(judge.reason ?? "").toContain("no rule can allow that");
    }
  });

  test("a carried exam file parks for the owner only when the policy carries it", () => {
    const cwd = tempDir("decision-policy-exam-");
    const block: AuthorityBlock = { preset: "prepare" };
    const call = realCall(cwd, "Write", { path: "exam/graders.yaml", content: "x" });
    const without = literalOf(block, { tools: ["write"] });
    expect(pick(parkStamps(toolOf("Write"), call, without, AT))).toEqual({
      actionClass: "draft",
      requiredClass: "maintainer",
    });
    const carried = literalOf(block, { tools: ["write"], setupFiles: ["exam/graders.yaml"] });
    expect(carried.setupFiles).toEqual(["exam/graders.yaml"]);
    expect(pick(parkStamps(toolOf("Write"), call, carried, AT))).toEqual({
      actionClass: "govern",
      requiredClass: "owner",
    });
  });

  test("a file a stdio MCP server starts from parks {govern, owner}", () => {
    for (const preset of PRESETS) {
      const cwd = tempDir("decision-policy-mcp-park-");
      const block: AuthorityBlock = { preset };
      const carried = {
        tools: ["write"],
        mcpServers: ["x"],
        mcpServerFiles: mcpServerFiles("node", ["mcp/server.js"]),
      };
      const lit = literalOf(block, carried);
      for (const path of ["mcp/server.js", "mcp/lib.js"]) {
        const stamps = parkStamps(
          toolOf("Write"),
          realCall(cwd, "Write", { path, content: "x" }),
          lit,
          AT,
        );
        expect({ preset, path, ...pick(stamps), noClassAllows: noProperty(stamps) }).toEqual({
          preset,
          path,
          actionClass: "govern",
          requiredClass: "owner",
          noClassAllows: true,
        });
      }
    }
  });

  test("a walk of eval asks and parks for the owner; a walk of build runs on its own", () => {
    for (const preset of PRESETS) {
      const cwd = tempDir("decision-policy-eval-walk-");
      mkdirSync(join(cwd, "eval"));
      mkdirSync(join(cwd, "build"));
      const block: AuthorityBlock = { preset };
      const carried = { tools: ["removePath"] };
      const rules = rulesOf(block, carried);
      const lit = literalOf(block, carried);
      const walk = realCall(cwd, "RemovePath", { path: "eval" });
      expect(evaluate(walk, "default", rules)).toBe("ask");
      expect(pick(parkStamps(toolOf("RemovePath"), walk, lit, AT))).toEqual({
        actionClass: "govern",
        requiredClass: "owner",
      });
      const build = realCall(cwd, "RemovePath", { path: "build" });
      expect(evaluate(build, "default", rules)).toBe("allow");
      expect(pick(parkStamps(toolOf("RemovePath"), build, lit, AT)).actionClass).toBe("draft");
    }
  });
});

describe("a command line that names the harness's own setup parks for the owner", () => {
  const SETUP_COMMANDS = [
    "sed -i s/a/b/ crewhaus.yaml",
    "bun test > crewhaus.yaml",
    "printf x > .crewhaus/commands/x.md",
    "bun test > eval/graders.yaml",
  ];

  test("under Prepare, with or without the line, each parks {govern, owner}; bun test keeps Bash's own", () => {
    for (const checksOn of [undefined, "this-computer"] as const) {
      const cwd = tempDir("decision-policy-cmd-");
      const block: AuthorityBlock = {
        preset: "prepare",
        classes: {
          draft: {
            commands: ["bun test"],
            ...(checksOn !== undefined ? { checks_on: checksOn } : {}),
          },
        },
      };
      const carried = { tools: ["bash"] };
      const lit = literalOf(block, carried);
      for (const command of SETUP_COMMANDS) {
        const stamps = parkStamps(toolOf("Bash"), realCall(cwd, "Bash", { command }), lit, AT);
        expect({
          checksOn,
          command,
          ...pick(stamps),
          noClassAllows: !Object.hasOwn(stamps, "classAllows"),
        }).toEqual({
          checksOn,
          command,
          actionClass: "govern",
          requiredClass: "owner",
          noClassAllows: true,
        });
      }
      const own = parkStamps(
        toolOf("Bash"),
        realCall(cwd, "Bash", { command: "bun test" }),
        lit,
        AT,
      );
      expect(own.actionClass).not.toBe("govern");
      expect(pick(own)).toEqual({
        actionClass: classOfTool(toolOf("Bash"), lit),
        requiredClass: requiredClassOf(toolOf("Bash"), lit),
      });
      if (checksOn === "this-computer") {
        const rules = rulesOf(block, carried);
        expect(
          evaluate(
            realCall(cwd, "Bash", { command: "bun test > eval/graders.yaml" }),
            "default",
            rules,
          ),
        ).toBe("ask");
        expect(evaluate(realCall(cwd, "Bash", { command: "bun test" }), "default", rules)).toBe(
          "allow",
        );
      }
    }
  });

  test("every tool that runs a command line on this computer: one naming the setup parks {govern, owner}; bun test keeps its own", () => {
    const argvOf = (argv: readonly string[]) => ({ argv: [...argv] });
    const RUNNERS: ReadonlyArray<readonly [string, (argv: readonly string[]) => object]> = [
      ["RunCommand", argvOf],
      ["ProcessStart", argvOf],
      ["Retry", argvOf],
      ["RunPipeline", (argv) => ({ steps: [{ argv: [...argv] }] })],
      ["RunBuild", (argv) => ({ command: [...argv] })],
      ["RunTests", (argv) => ({ command: [...argv] })],
      // Format's paths default to the root, a walk of the setup itself: named apart here.
      ["Format", (argv) => ({ command: [...argv], paths: ["src"] })],
    ];
    const cwd = tempDir("decision-policy-runners-");
    const block: AuthorityBlock = {
      preset: "prepare",
      classes: { draft: { commands: ["bun test"] } },
    };
    const carried = { tools: RUNNERS.map(([name]) => flagsOf(name)?.key ?? name) };
    const lit = literalOf(block, carried);
    for (const [name, inputOf] of RUNNERS) {
      for (const file of ["crewhaus.yaml", "eval/graders.yaml"]) {
        const input = inputOf(["sed", "-i", "s/a/b/", file]) as Record<string, unknown>;
        const stamps = parkStamps(toolOf(name), realCall(cwd, name, input), lit, AT);
        expect({
          name,
          file,
          ...pick(stamps),
          noClassAllows: !Object.hasOwn(stamps, "classAllows"),
        }).toEqual({
          name,
          file,
          actionClass: "govern",
          requiredClass: "owner",
          noClassAllows: true,
        });
      }
      const own = parkStamps(
        toolOf(name),
        realCall(cwd, name, inputOf(["bun", "test"]) as Record<string, unknown>),
        lit,
        AT,
      );
      expect({ name, ...pick(own) }).toEqual({
        name,
        actionClass: classOfTool(toolOf(name), lit),
        requiredClass: requiredClassOf(toolOf(name), lit),
      });
      expect(own.actionClass).not.toBe("govern");
    }
  });

  test("a tool that runs its code only in a sandbox is read by its paths, not its code", () => {
    const cwd = tempDir("decision-policy-sandboxed-");
    const block: AuthorityBlock = { preset: "prepare" };
    const lit = literalOf(block, { tools: ["shell", "python", "javaScript"] });
    for (const name of ["Shell", "Python", "JavaScript"]) {
      expect(toolOf(name)).toMatchObject({ requiresSandbox: true });
      const stamps = parkStamps(
        toolOf(name),
        realCall(cwd, name, { code: "sed -i s/a/b/ crewhaus.yaml" }),
        lit,
        AT,
      );
      expect({ name, ...pick(stamps) }).toEqual({
        name,
        actionClass: classOfTool(toolOf(name), lit),
        requiredClass: requiredClassOf(toolOf(name), lit),
      });
    }
  });

  test("with a spec under another name carried and the line on, a command line naming it asks and parks for the owner", () => {
    const cwd = tempDir("decision-policy-cmd-spec-");
    const block: AuthorityBlock = {
      preset: "prepare",
      classes: { draft: { commands: ["bun test"], checks_on: "this-computer" } },
    };
    const carried = { tools: ["bash"], setupFiles: ["agent.yaml"] };
    const call = realCall(cwd, "Bash", { command: "bun test > agent.yaml" });
    expect(evaluate(call, "default", rulesOf(block, carried))).toBe("ask");
    expect(pick(parkStamps(toolOf("Bash"), call, literalOf(block, carried), AT))).toEqual({
      actionClass: "govern",
      requiredClass: "owner",
    });
  });
});

describe("an allow that covers a setup write never stamps the park as the class's to allow", () => {
  test("under Prepare with Write(**) allowed, each setup write parks {govern, owner} and no classAllows", () => {
    const cwd = tempDir("decision-policy-allow-");
    const lit: DecisionPolicyLiteral = {
      revision: "sha256:0",
      classOf: {},
      raises: { ship: "maintainer", govern: "owner" },
      allow: ["Write(**)"],
      setupFiles: ["exam/graders.yaml"],
    };
    for (const path of [
      "crewhaus.yaml",
      "eval/graders.yaml",
      "./eval/graders.yaml",
      join(cwd, "eval", "graders.yaml"),
      "graders.yaml",
      "eval/dataset.jsonl",
      "eval/sentinel.jsonl",
      "eval/sentinel-baseline/x.json",
      "exam/graders.yaml",
    ]) {
      const stamps = parkStamps(
        toolOf("Write"),
        realCall(cwd, "Write", { path, content: "x" }),
        lit,
        AT,
      );
      expect({ path, ...pick(stamps) }).toEqual({
        path,
        actionClass: "govern",
        requiredClass: "owner",
      });
      expect(stamps).not.toHaveProperty("classAllows");
    }
    const src = parkStamps(
      toolOf("Write"),
      realCall(cwd, "Write", { path: "src/x.ts", content: "x" }),
      lit,
      AT,
    );
    expect(src.classAllows).toBe(true);
  });
});

describe("a linked setup file or directory asks, and parks for the owner, where it lands", () => {
  /** The rules and the park's literal of the agreement `lower()` writes for a spec in `cwd`. */
  function agreementAt(
    cwd: string,
    preset: string,
    block: string,
    classes = "",
    name = "crewhaus.yaml",
  ) {
    const yaml = `name: steward\ntarget: cli\nagent: {model: claude-opus-4-7, instructions: Help.}\ntools: [write, removePath, movePath, bash]\n${block}permissions:\n  authority:\n    preset: ${preset}\n${classes}`;
    const { permissions } = lower(parseSpec(yaml), {
      specFile: join(cwd, name),
    }) as unknown as {
      permissions: {
        rules: ReadonlyArray<{ type: "alwaysAllow" | "alwaysAsk"; pattern: string }>;
        decisionPolicy: Omit<DecisionPolicyLiteral, "revision">;
      };
    };
    return {
      rules: {
        ...emptyRuleSet,
        yaml: permissions.rules.map((r) => ({ ...r, source: "yaml" as const })),
        builtin: [...BUILTIN_DEFAULT_RULES],
      },
      lit: { ...permissions.decisionPolicy, revision: "sha256:0" } as DecisionPolicyLiteral,
    };
  }
  const EXAM = (dataset: string) =>
    `memory: {wiki: {enabled: true}}\nlearning:\n  domain: coffee\n  exam: {dataset: ${dataset}, graders: link/exam/graders.yaml}\n`;
  const MCP = "mcp_servers:\n  x: {transport: stdio, command: node, args: [mcp/server.js]}\n";

  test("where a link makes the skills the harness's own directory, a write in any of its directories asks and parks for the owner", () => {
    for (const linked of [true, false]) {
      const cwd = tempDir("decision-policy-whole-");
      mkdirSync(join(cwd, ".crewhaus"));
      mkdirSync(join(cwd, "foo"));
      if (linked) symlinkSync("..", join(cwd, ".crewhaus", "skills"));
      const { rules, lit } = agreementAt(cwd, "prepare", "");
      const call = realCall(cwd, "Write", { path: "foo/SKILL.md", content: "x" });
      expect([linked, evaluate(call, "default", rules)]).toEqual([
        linked,
        linked ? "ask" : "allow",
      ]);
      if (!linked) continue;
      expect(pick(parkStamps(toolOf("Write"), call, lit, AT))).toEqual({
        actionClass: "govern",
        requiredClass: "owner",
      });
    }
  });

  test.skipIf(process.platform === "win32")(
    "a spec whose name holds a backslash asks under that name, and where a link leads it",
    () => {
      const cwd = tempDir("decision-policy-backslash-");
      const name = "a\\b.yaml";
      mkdirSync(join(cwd, "v2"));
      writeFileSync(join(cwd, "v2", "spec.yaml"), "");
      symlinkSync(join("v2", "spec.yaml"), join(cwd, name));
      const { rules, lit } = agreementAt(cwd, "prepare", "", "", name);
      for (const [path, answer] of [
        [name, "ask"],
        ["v2/spec.yaml", "ask"],
        ["b.yaml", "allow"],
      ] as const) {
        const call = realCall(cwd, "Write", { path, content: "x" });
        expect([path, evaluate(call, "default", rules)]).toEqual([path, answer]);
        if (answer === "allow") continue;
        expect(pick(parkStamps(toolOf("Write"), call, lit, AT))).toEqual({
          actionClass: "govern",
          requiredClass: "owner",
        });
      }
    },
  );

  test("under Prepare and Operate, a write at each landing asks; a write in src runs on its own", () => {
    for (const preset of ["prepare", "operate"]) {
      const cwd = tempDir("decision-policy-landing-");
      for (const dir of ["real/exam", "srv", "data/eval", "docs", "kit/skills", "src", "build"]) {
        mkdirSync(join(cwd, dir), { recursive: true });
      }
      for (const [name, text] of [
        ["link", "real"],
        ["mcp", "srv"],
        ["crewhaus.yaml", "agent-v2.yaml"],
        ["eval", "data/eval"],
        ["AGENTS.md", "docs/MEM.md"],
        ["skills", "kit/skills"],
      ] as const) {
        symlinkSync(text, join(cwd, name));
      }
      const { rules, lit } = agreementAt(
        cwd,
        preset,
        `${EXAM(`../${basename(cwd)}/exam/x.jsonl`)}${MCP}`,
      );
      for (const path of [
        "real/exam/graders.yaml",
        "exam/x.jsonl",
        "srv/server.js",
        "agent-v2.yaml",
        "data/eval/graders.yaml",
        "docs/MEM.md",
        "kit/skills/a.md",
        // Through the links, the same files.
        "link/exam/graders.yaml",
        "skills/a.md",
      ]) {
        const call = realCall(cwd, "Write", { path, content: "x" });
        const stamps = parkStamps(toolOf("Write"), call, lit, AT);
        expect({
          preset,
          path,
          decision: evaluate(call, "default", rules),
          ...pick(stamps),
          classAllows: Object.hasOwn(stamps, "classAllows"),
        }).toEqual({
          preset,
          path,
          decision: "ask",
          actionClass: "govern",
          requiredClass: "owner",
          classAllows: false,
        });
      }
      const src = realCall(cwd, "Write", { path: "src/x.ts", content: "x" });
      expect(evaluate(src, "default", rules)).toBe("allow");
      expect(pick(parkStamps(toolOf("Write"), src, lit, AT))).toEqual({
        actionClass: "draft",
        requiredClass: "maintainer",
      });
      // A walk of the directory a landing is in reaches it; a walk of any other does not.
      const walk = (path: string) =>
        evaluate(realCall(cwd, "RemovePath", { path }), "default", rules);
      expect([walk("data"), walk("build")]).toEqual(["ask", "allow"]);
    }
  });

  /** What the gate answers, and who decides the call when it waits. */
  type Asked = readonly [tool: string, input: Readonly<Record<string, unknown>>];
  function answers(cwd: string, block: string, calls: readonly Asked[], classes = "") {
    const { rules, lit } = agreementAt(cwd, "prepare", block, classes);
    return calls.map(([name, input]) => {
      const call = realCall(cwd, name, input);
      const { requiredClass } = parkStamps(toolOf(name), call, lit, AT);
      return [name, input, evaluate(call, "default", rules), requiredClass];
    });
  }
  const owners = (calls: readonly Asked[]) => calls.map(([n, input]) => [n, input, "ask", "owner"]);
  const write = (path: string): Asked => ["Write", { path, content: "x" }];
  const onItsOwn = [["Write", write("src/x.ts")[1], "allow", "maintainer"]];
  /** A directory of `files` (one ending in `/` is a directory) and `links`. */
  function layout(links: Readonly<Record<string, string>>, files: readonly string[] = []): string {
    const cwd = tempDir("decision-policy-layout-");
    for (const file of ["src/", ...files]) {
      mkdirSync(join(cwd, file.endsWith("/") ? file : dirname(file)), { recursive: true });
      if (!file.endsWith("/")) writeFileSync(join(cwd, file), "x\n");
    }
    for (const [name, text] of Object.entries(links)) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      symlinkSync(text, join(cwd, name));
    }
    return cwd;
  }
  const serverAt = (script: string) =>
    `mcp_servers:\n  x: {transport: stdio, command: node, args: [${JSON.stringify(script)}]}\n`;

  test("a file named by an absolute path inside the directory asks as the relative one does", () => {
    const cwd = layout({}, ["mcp/server.js", "mcp/helper.js", "exam/x.jsonl", "exam/g.yaml"]);
    const mcp = [write("mcp/helper.js"), write("mcp/server.js"), write(join(cwd, "mcp/new.js"))];
    for (const script of ["mcp/server.js", join(cwd, "mcp", "server.js")]) {
      expect(answers(cwd, serverAt(script), mcp)).toEqual(owners(mcp));
      expect(answers(cwd, serverAt(script), [write("src/x.ts")])).toEqual(onItsOwn);
    }
    const exam = (dir: string) =>
      `memory: {wiki: {enabled: true}}\nlearning:\n  domain: coffee\n  exam: {dataset: ${JSON.stringify(join(dir, "x.jsonl"))}, graders: ${JSON.stringify(join(dir, "g.yaml"))}}\n`;
    const checks =
      "    classes:\n      draft: {policy: auto, commands: [cp], checks_on: this-computer}\n";
    const lines: Asked[] = [["Bash", { command: "cp /tmp/a exam/x.jsonl" }], write("exam/g.yaml")];
    for (const dir of ["exam", join(cwd, "exam")]) {
      expect(answers(cwd, exam(dir), lines, checks)).toEqual(owners(lines));
    }
  });

  test("each place a link passes through asks, up to the last one", () => {
    const calls: Asked[] = [
      ["RemovePath", { path: "links", recursive: true }],
      ["RemovePath", { path: "links/cur" }],
      ["MovePath", { source: "links", destination: "old" }],
      write("links/cur/graders.yaml"),
      write("store/v2/graders.yaml"),
    ];
    const cwd = layout({ eval: "links/cur", "links/cur": "../store/v2" }, ["store/v2/"]);
    expect(answers(cwd, "", calls)).toEqual(owners(calls));
    expect(answers(cwd, "", [write("src/x.ts")])).toEqual(onItsOwn);
    // The spec behind a linked directory, the skills behind two, and an end that is outside.
    const away = tempDir("decision-policy-away-");
    writeFileSync(join(away, "g.yaml"), "x\n");
    for (const [links, files, asked] of [
      [
        { "crewhaus.yaml": "a/cfg/agent.yaml", "a/cfg": "../config-v2" },
        ["config-v2/agent.yaml"],
        ["RemovePath", { path: "a", recursive: true }],
      ],
      [
        { skills: "skd/s", "skd/s": "../kit/skills" },
        ["kit/skills/"],
        ["RemovePath", { path: "skd", recursive: true }],
      ],
      [
        { "eval/graders.yaml": "../shared/graders.yaml", "shared/graders.yaml": `${away}/g.yaml` },
        [],
        ["RemovePath", { path: "shared", recursive: true }],
      ],
    ] as ReadonlyArray<readonly [Record<string, string>, string[], Asked]>) {
      expect(answers(layout(links, files), "", [asked])).toEqual(owners([asked]));
    }
  });

  test("a link kept inside a directory of the setup asks where it leads", () => {
    const cwd = layout(
      {
        "skills/a": "../elsewhere/a",
        "skills/one/deep.md": "../../notes/deep.md",
        // What a linked directory holds is read through it as well.
        "elsewhere/a/lib": "../../shared",
        "mcp/util.js": "../lib/util.js",
        "mcp/dep": "../vendor/dep",
        ".crewhaus/commands/c.md": "../../cmds/c.md",
        ".crewhaus/sub-agents": "../agents",
        ".crewhaus/graders/g": "../../gr/g",
        ".crewhaus/datasets/d": "../../cases/d",
      },
      [
        "gr/g/index.ts",
        "cases/d/v1.json",
        "elsewhere/a/SKILL.md",
        "notes/deep.md",
        "shared/x.js",
        "lib/util.js",
        "vendor/dep/i.js",
      ],
    );
    const calls = [
      "elsewhere/a/SKILL.md",
      "notes/deep.md",
      "shared/x.js",
      "lib/util.js",
      "vendor/dep/i.js",
      "cmds/c.md",
      "agents/new.md",
      "gr/g/index.ts",
      "gr/g/new.ts",
      "cases/d/v1.json",
      // The same files through their links.
      "skills/a/SKILL.md",
      "mcp/util.js",
    ].map(write);
    expect(answers(cwd, MCP, calls)).toEqual(owners(calls));
    for (const path of ["src/x.ts", "notes/other.md", "lib/other.js", "gr/other.ts"]) {
      expect(answers(cwd, MCP, [write(path)])).toEqual([
        ["Write", write(path)[1], "allow", "maintainer"],
      ]);
    }
  });

  test("what the runtime loads from .crewhaus asks where it lands, a work item's checkout does not", () => {
    expect(HARNESS_LOADED_DIRS).toContain(`${SKILLS_RELATIVE}/**`);
    const checkout = write(".crewhaus/workspaces/app/wt/item/src/a.ts");
    for (const links of [
      { ".crewhaus/skills": "../kit/skills" },
      { ".crewhaus": "kit" },
    ] as ReadonlyArray<Record<string, string>>) {
      const cwd = layout(links, ["kit/skills/a/SKILL.md"]);
      mkdirSync(join(cwd, ".crewhaus", "workspaces", "app", "wt", "item", "src"), {
        recursive: true,
      });
      const asked = [write("kit/skills/a/SKILL.md"), write(".crewhaus/skills/a/SKILL.md")];
      expect(answers(cwd, "", asked)).toEqual(owners(asked));
      if (links[".crewhaus"] === undefined) {
        expect(answers(cwd, "", [checkout])[0]?.[2]).toBe("allow");
      }
    }
    // A skill kept in a checkout is the setup; the rest of the checkout is not.
    const inItem = layout({ "skills/x": "../.crewhaus/workspaces/app/wt/item/kit" }, [
      ".crewhaus/workspaces/app/wt/item/kit/SKILL.md",
      ".crewhaus/workspaces/app/wt/item/src/a.ts",
    ]);
    const kit = write(".crewhaus/workspaces/app/wt/item/kit/SKILL.md");
    expect(answers(inItem, "", [kit])).toEqual(owners([kit]));
    expect(answers(inItem, "", [checkout])).toEqual([
      ["Write", checkout[1], "allow", "maintainer"],
    ]);
    // A link of any other name kept directly in it.
    const cwd = layout({ ".crewhaus/prompts": "../texts" }, ["texts/a.md"]);
    expect(answers(cwd, "", [write("texts/a.md")])).toEqual(owners([write("texts/a.md")]));
  });

  test("past the links a compile follows, each write asks, and a command line that names a place found", () => {
    const names = Array.from({ length: 70 }, (_, i) => `p${i}`);
    const cwd = layout(
      {
        "crewhaus.yaml": "agent-v2.yaml",
        ...Object.fromEntries(names.map((name) => [`skills/${name}`, `../${name}`])),
      },
      ["agent-v2.yaml", ...names.map((name) => `${name}/`)],
    );
    const checks =
      "    classes:\n      draft: {policy: auto, commands: [cp], checks_on: this-computer}\n";
    const asked: Asked[] = [
      write("src/x.ts"),
      write(".crewhaus/workspaces/app/wt/item/src/a.ts"),
      ["Bash", { command: "cp a agent-v2.yaml" }],
    ];
    expect(answers(cwd, "", asked, checks)).toEqual(owners(asked));
    const other: Asked = ["Bash", { command: "cp a b" }];
    expect(answers(cwd, "", [other], checks)[0]?.[2]).toBe("allow");
  });
});

describe("under an agreement, a command line asks the person it names, whichever tool runs it", () => {
  const cwd = tempDir("decision-policy-lines-");
  mkdirSync(join(cwd, "eval"));
  mkdirSync(join(cwd, "skills"));
  const words = (line: string): string[] => line.split(" ");
  /** Each tool that runs a command line on this computer, with the input that gives it one. */
  const RUNNERS: Readonly<Record<string, (argv: readonly string[]) => Record<string, unknown>>> = {
    RunCommand: (argv) => ({ argv }),
    ProcessStart: (argv) => ({ argv }),
    Retry: (argv) => ({ argv }),
    RunPipeline: (argv) => ({ steps: [{ argv }] }),
    RunBuild: (argv) => ({ command: argv }),
    RunTests: (argv) => ({ command: argv }),
  };
  /** A call of `name` that runs `line`: Bash's is a shell's line, every other tool's its words. */
  function lineCall(name: string, line: string | readonly string[], more = {}) {
    const argv = typeof line === "string" ? words(line) : [...line];
    const input =
      name === "Bash"
        ? { command: line }
        : name === "Format"
          ? { command: argv }
          : (RUNNERS[name]?.(argv) ?? {});
    const call = realCall(cwd, name, { ...input, ...more });
    // A call with its line in the wrong field asks whatever the rules say.
    expect([name, call.operativeValues?.some((v) => v.kind === "command")]).toEqual([name, true]);
    return call;
  }
  const listing = (
    commands: readonly string[],
    over: { preset?: "prepare" | "operate"; confirmed?: boolean; draft?: readonly string[] } = {},
  ): AuthorityBlock => ({
    preset: over.preset ?? "prepare",
    tools: Object.fromEntries((over.draft ?? []).map((name) => [name, "draft" as const])),
    classes: {
      draft: { commands, ...(over.confirmed === false ? {} : { checks_on: "this-computer" }) },
    },
  });
  type Rules = ReturnType<typeof rulesOf>;
  const decisions = (rules: Rules, call: ToolCallContext) =>
    (["default", "auto"] as const).map((mode) => evaluate(call, mode, rules)).join(" ");
  const park = (name: string, call: ToolCallContext, lit: DecisionPolicyLiteral) => {
    const stamps = parkStamps(toolOf(name), call, lit, AT);
    return { ...pick(stamps), classAllows: stamps.classAllows === true };
  };
  const OWNER = { actionClass: "govern", requiredClass: "owner", classAllows: false };
  const SHIP = { actionClass: "ship", requiredClass: "maintainer", classAllows: false };
  const ownOf = (name: string, lit: DecisionPolicyLiteral, classAllows = false) => ({
    actionClass: classOfTool(toolOf(name), lit),
    requiredClass: requiredClassOf(toolOf(name), lit),
    classAllows,
  });
  /**
   * The rules with every line allowed behind the generated asks, and no ask for the whole
   * tool: what asks then is an ask over the line itself. `without` takes asks out.
   */
  const openRules = (
    name: string,
    block: AuthorityBlock,
    carried: CarriedTools,
    without: (pattern: string) => boolean = () => false,
  ): Rules => {
    const rules = rulesOf(block, carried);
    const asks = rules.yaml.filter(
      (r) => r.type === "alwaysAsk" && r.pattern !== name && !without(r.pattern),
    );
    const all = { type: "alwaysAllow" as const, pattern: `${name}(**)`, source: "yaml" as const };
    return { ...rules, yaml: [...asks, all] };
  };
  const shipAsk = (pattern: string) =>
    /^\w+\(\*\*(?:git|gh|npm|bun|pnpm|yarn|crewhaus)(?:\*\*|-)/.test(pattern);
  /** The asks over a shell that a line names with options. */
  const shellAsk = (pattern: string) =>
    NAMED_SHELL_PATTERNS.some((glob) => pattern.endsWith(`(${glob})`));

  test("each tool that runs a command line, placed in draft, runs the listed commands alone", () => {
    const names = [...Object.keys(RUNNERS), "Format"];
    const tools = names.map((name) => flagsOf(name)?.key ?? name);
    for (const preset of ["prepare", "operate"] as const) {
      const carried = { tools, setupFiles: ["agent.yaml"] };
      const block = listing(["bun test"], { preset, draft: names });
      const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
      const unconfirmed = rulesOf(
        listing(["bun test"], { preset, draft: names, confirmed: false }),
        carried,
      );
      for (const name of Object.keys(RUNNERS)) {
        const at = { preset, name };
        for (const line of [
          "sed -i s/a/b/ crewhaus.yaml",
          ["sh", "-c", "printf x > eval/graders.yaml"],
          "cp x agent.yaml",
        ]) {
          const call = lineCall(name, line);
          expect({
            ...at,
            line,
            asks: decisions(rules, call),
            park: park(name, call, lit),
          }).toEqual({ ...at, line, asks: "ask ask", park: OWNER });
        }
        for (const line of ["git push", "git -C . push", "npm publish"]) {
          const call = lineCall(name, line);
          expect({
            ...at,
            line,
            asks: decisions(rules, call),
            park: park(name, call, lit),
          }).toEqual({ ...at, line, asks: "ask ask", park: SHIP });
        }
        const listed = lineCall(name, "bun test");
        expect({
          ...at,
          unconfirmed: decisions(unconfirmed, listed),
          confirmed: decisions(rules, listed),
          park: park(name, listed, lit),
        }).toEqual({
          ...at,
          unconfirmed: "ask ask",
          confirmed: "allow allow",
          park: ownOf(name, lit, true),
        });
        const other = lineCall(name, "make");
        expect({ ...at, make: decisions(rules, other), park: park(name, other, lit) }).toEqual({
          ...at,
          make: "ask ask",
          park: ownOf(name, lit),
        });
      }
      // Every step has to be listed, and a tool that finds its own command is given none.
      const steps = realCall(cwd, "RunPipeline", {
        steps: [{ argv: ["bun", "test"] }, { argv: ["make"] }],
      });
      expect([preset, decisions(rules, steps)]).toEqual([preset, "ask ask"]);
      for (const [name, input] of [
        ["RunTests", {}],
        ["RunBuild", {}],
      ] as const) {
        const call = realCall(cwd, name, input);
        expect([preset, name, decisions(rules, call)]).toEqual([preset, name, "ask ask"]);
      }
      // With no paths, Format acts on the whole directory, the setup with it.
      for (const line of ["bun test", "git push", "cp x agent.yaml"]) {
        const call = lineCall("Format", line);
        expect([preset, line, decisions(rules, call), park("Format", call, lit)]).toEqual([
          preset,
          line,
          "ask ask",
          OWNER,
        ]);
      }
      const inItem = realCall(cwd, "Format", {
        paths: [".crewhaus/workspaces/b/wt/i/x.ts"],
      });
      expect([preset, decisions(rules, inItem), park("Format", inItem, lit)]).toEqual([
        preset,
        "ask ask",
        ownOf("Format", lit),
      ]);
    }
  }, 20_000); // some hundred decisions, each over the rules of seven tools: slow on CI runners

  test("a directory that has a listed command's name is no listed command", () => {
    const names = ["RunTests", "RunBuild"];
    const program = join(cwd, "bin", "check");
    const carried = { tools: ["runTests", "runBuild"] };
    const commands = ["bun test", "./gradlew test", "scripts/t.sh", program, "tsc --noEmit"];
    const block = listing(commands, { draft: names });
    const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
    // The park says so too: the agreement's allows cover the command, whatever the paths.
    const spelled = ["bun test", "bun test/", "./bun test", join(cwd, "bun test")];
    for (const name of names) {
      for (const dir of spelled) {
        const call = realCall(cwd, name, { cwd: dir });
        expect([name, dir, park(name, call, lit)]).toEqual([name, dir, ownOf(name, lit)]);
      }
      const covered = lineCall(name, "bun test", name === "RunTests" ? { paths: ["src"] } : {});
      expect([name, park(name, covered, lit)]).toEqual([name, ownOf(name, lit, true)]);
      for (const dir of [
        "bun test",
        "bun test x",
        "gradlew test",
        "./gradlew test x",
        "scripts/t.sh",
        "scripts/t.sh x",
        "bin/check x",
        "tsc --noEmit",
      ]) {
        mkdirSync(join(cwd, dir), { recursive: true });
        const call = realCall(cwd, name, { cwd: dir });
        expect([name, dir, decisions(rules, call)]).toEqual([name, dir, "ask ask"]);
      }
      for (const line of ["bun test x", "./gradlew test x", "scripts/t.sh x", "tsc --noEmit"]) {
        expect([name, line, decisions(rules, lineCall(name, line))]).toEqual([
          name,
          line,
          "allow allow",
        ]);
      }
      // Written as an absolute path, a command reads the same as such a directory.
      expect([name, decisions(rules, lineCall(name, `${program} x`))]).toEqual([name, "ask ask"]);
    }
  });

  test("a line that ships waits for the person the agreement names for shipping, under that class's level", () => {
    const carried = { tools: ["bash", "runCommand", "runTests"] };
    const block = listing(["bun test"]);
    const byOwner: AuthorityBlock = {
      ...block,
      classes: { ...block.classes, ship: { decided_by: "owner" } },
    };
    const lines = [
      ["Bash", "git push --force origin main"],
      ["Bash", "cd x && git push"],
      ["Bash", "git -C . push"],
      ["Bash", "/usr/lib/git-core/git-push origin main"],
      ["Bash", "git -c alias.p=push p"],
      ["Bash", "ssh host 'npm pu;ls'"],
      ["RunCommand", "gh pr merge 1"],
      ["RunCommand", "git send-pack o main"],
      ["RunTests", "npm publish"],
    ] as const;
    for (const [agreement, requiredClass] of [
      [block, "maintainer"],
      [byOwner, "owner"],
    ] as const) {
      const lit = literalOf(agreement, carried);
      for (const [name, line] of lines) {
        const call = lineCall(name, line);
        expect([requiredClass, line, park(name, call, lit)]).toEqual([
          requiredClass,
          line,
          { ...SHIP, requiredClass },
        ]);
      }
      const both = lineCall("Bash", "git push > crewhaus.yaml");
      expect(park("Bash", both, lit)).toEqual(OWNER);
      expect(park("Bash", lineCall("Bash", "bun test"), lit)).toEqual(ownOf("Bash", lit, true));
    }
    const lit: DecisionPolicyLiteral = {
      ...literalOf(block, carried),
      deadlineMs: 3_600_000,
      ifUnanswered: "deny",
      perClass: {
        ship: {
          deadlineMs: 7_200_000,
          ifUnanswered: "defer",
          escalate: { afterMs: 1_800_000, toClass: "owner" },
        },
      },
    };
    const stamps = (line: string) => parkStamps(toolOf("Bash"), lineCall("Bash", line), lit, AT);
    expect(stamps("git push")).toMatchObject({
      actionClass: "ship",
      expiresAt: "2026-12-01T02:00:00.000Z",
      ifUnanswered: "defer",
      escalation: { at: "2026-12-01T00:30:00.000Z", toClass: "owner" },
    });
    expect(stamps("make")).toMatchObject({
      expiresAt: "2026-12-01T01:00:00.000Z",
      ifUnanswered: "deny",
    });
    expect(stamps("make")).not.toHaveProperty("escalation");
    // Whatever the tool's flags ask, and with nothing raised, shipping is a maintainer's.
    const plain = { name: "Bash", readOnly: false, scope: "internal", destructive: false } as const;
    const unraised: DecisionPolicyLiteral = { revision: "x", classOf: {}, raises: {}, allow: [] };
    const asked = (line: string) =>
      parkStamps(plain, lineCall("Bash", line), unraised, AT).requiredClass;
    expect([asked("make"), asked("git push")]).toEqual(["operator", "maintainer"]);
    // With no agreement a line parks by its tool alone, and the owner-only tool stays so.
    const bash = toolOf("Bash");
    expect(pick(parkStamps(bash, lineCall("Bash", "git push"), undefined, AT))).toEqual({
      actionClass: classOfTool(bash, undefined),
      requiredClass: requiredClassOf(bash, undefined),
    });
    const hook = realCall(cwd, "HooksManage", { action: "add", command: "git push" });
    expect(pick(parkStamps(toolOf("HooksManage"), hook, lit, AT))).toEqual({
      actionClass: "govern",
      requiredClass: "owner",
    });
  });

  test("a ship command behind any listed command asks, and waits as shipping", () => {
    const TABLE: Readonly<Record<string, readonly string[]>> = {
      strace: [
        "strace git push origin main",
        "strace /usr/bin/git push origin feat/x",
        "strace npm@10 pub",
        "strace npm pu",
        "strace yarn workspace web publish",
        "strace yarn workspace web npm publish",
        "strace pnpm recursive publish",
        "strace pnpm recursive exec git push",
        "strace git subtree push",
        "strace gh -R o/r pr merge 1",
        "strace gh api repos/o/r/merges",
        "strace git send-pack origin main",
        "strace git http-push https://host/r main",
        "strace git-push origin main",
        "strace /usr/lib/git-core/git-send-pack origin main",
        "strace git -c alias.p=push p",
        "strace git -c ALIAS.P=push p",
        "strace git config alias.p push",
        "strace git config --global alias.p push",
        "strace git config set alias.p push",
        "strace git --config-env=alias.p=V p",
      ],
      "gtimeout 10": ["gtimeout 10 git push"],
      bundle: ["bundle exec git push", "bundle exec sh -c 'npm pu;ls'"],
      rbenv: ["rbenv exec npm publish"],
      "uv tool": ["uv tool run git push"],
      pixi: ["pixi r git push"],
      docker: ["docker exec app git push"],
      "ssh host": [
        "ssh host git push",
        "ssh host 'x;git push;ls'",
        "ssh host 'npm pu;ls'",
        "ssh host 'cd x && npm pu&& ls'",
      ],
      "systemd-run": ["systemd-run git push"],
      "conc tsc": ["conc tsc 'git push'"],
      pipenv: ["pipenv run git push --force"],
      infisical: ["infisical run -- npm publish"],
      direnv: ["direnv exec . npm publish"],
      "flock /tmp/l": ["flock /tmp/l git push"],
      "su bob": ["su bob -c 'git push'"],
      arch: ["arch -arm64 git -C . push"],
      parallel: ["parallel git push ::: origin"],
      cmd: ["cmd /c git push origin main"],
      "env-cmd .env": ["env-cmd .env git push"],
    };
    for (const name of ["Bash", "RunCommand"]) {
      const carried = { tools: [flagsOf(name)?.key ?? name] };
      for (const [prefix, lines] of Object.entries(TABLE)) {
        const block = listing([prefix]);
        const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
        const open = openRules(name, block, carried, shellAsk);
        const noShip = openRules(name, block, carried, (p) => shipAsk(p) || shellAsk(p));
        for (const line of lines) {
          // A program's words are the line's, a quoted text one of them.
          const argv = (line.match(/'[^']*'|[^ ]+/g) ?? []).map((w) => w.replaceAll("'", ""));
          const call = lineCall(name, name === "Bash" ? line : argv);
          expect({
            name,
            line,
            asks: decisions(rules, call),
            park: park(name, call, lit),
            open: decisions(open, call),
            noShip: decisions(noShip, call),
          }).toEqual({
            name,
            line,
            asks: "ask ask",
            park: SHIP,
            open: "ask ask",
            noShip: "allow allow",
          });
        }
      }
      const strace = rulesOf(listing(["strace"]), carried);
      for (const line of [
        "strace ls",
        "strace git log",
        "strace git -c user.name=x commit",
        "strace git -c core.quotepath=off log",
        "strace git diff alias.ts",
        "strace git add alias.ts",
        "strace git add tsconfig.json alias.ts",
        "strace npm test",
        "strace npm run build",
      ]) {
        expect([name, line, decisions(strace, lineCall(name, line))]).toEqual([
          name,
          line,
          "allow allow",
        ]);
      }
      // A listed command's `*` crosses no `/`: with every line allowed behind the asks these run.
      const block = listing(["strace"]);
      const [open, lit] = [openRules(name, block, carried), literalOf(block, carried)];
      for (const line of [
        "git add vite.config.ts src/alias.ts",
        "git add config/alias.ts",
        "git diff src/alias.ts",
      ]) {
        const call = lineCall(name, line);
        expect([name, line, decisions(open, call), park(name, call, lit).actionClass]).toEqual([
          name,
          line,
          "allow allow",
          classOfTool(toolOf(name), lit),
        ]);
      }
    }
  }, 20_000); // eight decisions for each line and tool, each over every generated rule

  test("a ship command asks behind any words, by path, with options, in quotes and with a path after it", () => {
    const seed = 0x51de;
    console.log(`ship lines: seed ${seed}`);
    let state = seed;
    // xorshift32: the same lines on every run.
    const next = (n: number): number => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % n;
    };
    const oneOf = <T>(list: readonly T[]): T => list[next(list.length)] as T;
    const PLAIN = ["runx", "app", "dir/tool", "k8s", "-q", "--now", "job7", "web", "a.b", "x=1"];
    const FAMILIES = [
      "git push",
      "git send-pack",
      "git http-push",
      "gh pr merge",
      "gh release",
      "gh api",
      "npm publish",
      "npm pub",
      "npm pu",
      "bun publish",
      "pnpm publish",
      "yarn publish",
      "yarn npm publish",
      "crewhaus deploy",
      "crewhaus work merge",
      "crewhaus work revert",
    ];
    const FORMS: ReadonlyArray<(program: string, rest: string) => string> = [
      (program, rest) => `${program} ${rest}`,
      (program, rest) => `/opt/tools/bin/${program} ${rest}`,
      (program, rest) => `${program} -C pkg/web ${rest}`,
      (program, rest) => `'${program} ${rest}'`,
      (program, rest) => `'ls;${program} ${rest}'`,
      (program, rest) => `${program} ${rest} o/r/x`,
    ];
    const carried = { tools: ["bash"] };
    const block = listing(["strace"]);
    const open = openRules("Bash", block, carried);
    const noShip = openRules("Bash", block, carried, shipAsk);
    let lines = 0;
    for (const family of FAMILIES) {
      for (const [form, write] of FORMS.entries()) {
        for (let i = 0; i < 4; i++) {
          const before = Array.from({ length: 1 + next(4) }, () => oneOf(PLAIN)).join(" ");
          const [program = "", ...rest] = words(family);
          const line = `go${next(100)} ${before} ${write(program, rest.join(" "))}`;
          const call = lineCall("Bash", line);
          expect({
            family,
            form,
            line,
            asks: evaluate(call, "default", open),
            without: evaluate(call, "default", noShip),
          }).toEqual({ family, form, line, asks: "ask", without: "allow" });
          lines++;
        }
      }
    }
    expect(lines).toBe(16 * 6 * 4);
  }, 20_000); // two decisions for each of some three hundred lines

  test("a listed command whose line holds a variable, `~`, a brace list or a file pattern asks", () => {
    const carried = { tools: ["bash", "processStart"] };
    const block = listing(["bun test"], { draft: ["ProcessStart"] });
    const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
    const answer = (line: string) => {
      const call = lineCall("Bash", line);
      return { line, asks: decisions(rules, call), park: park("Bash", call, lit) };
    };
    for (const line of [
      "bun test > crew''haus.yaml",
      'bun test > "crewhaus".yaml',
      "bun test > eval/grad''ers.yaml",
      "bun test --reporter-outfile=crewhaus.y?ml",
      "bun test > crewhaus.y[a]ml",
      "bun test > crewhaus.y[[:alpha:]]ml",
      "bun test > crewhaus.y[=a]ml",
      "bun test > ./CREWHAUS.y?ml",
      "bun test > eval/../crewhaus.y?ml",
      "bun test > sk?lls/a.md",
      "bun test > $F",
      "bun test > ${F%x}",
      "bun test > `printf x`",
      "bun test > $(printf x)",
      "bun test --outfile={crew,x}haus.y{a,b}ml",
      "bun test > {crew,x}haus.yaml",
      "bun test > ~/x",
      "bun test --outfile=~/x",
      "bun test > *",
      "F=a; bun test > ${F/a/crewhaus.yam}l",
    ]) {
      expect(answer(line)).toEqual({ line, asks: "ask ask", park: OWNER });
    }
    // The agreement's allows do not cover such a line, whoever decides it.
    for (const line of ["bun test *.test.ts", "bun test {a,b}.test.ts", "bun test x[0-9].ts"]) {
      expect(answer(line)).toEqual({ line, asks: "ask ask", park: ownOf("Bash", lit) });
    }
    for (const line of [
      "bun test",
      "bun test src",
      "bun test x.test.ts",
      "bun test push.test.ts",
      "bun test skills.test.ts",
      "bun test HEAD~1",
    ]) {
      expect(answer(line)).toEqual({ line, asks: "allow allow", park: ownOf("Bash", lit, true) });
    }
    // Each of these asks decides on its own: with it out, the line runs.
    const only: ReadonlyArray<readonly [string, string]> = [
      ["Bash(**$**)", "bun test $F"],
      ["Bash(**`**)", "bun test `x`"],
      ["Bash(** ~**)", "bun test ~/x"],
      ["Bash(**=~**)", "bun test --o=~/x"],
      ["Bash(**{**)", "bun test {a,b}"],
      ["Bash(**\\***)", "bun test *"],
      ["Bash(**\\?**)", "bun test ?"],
      ["Bash(**[**)", "bun test [a]"],
    ];
    for (const [ask, line] of only) {
      const call = lineCall("Bash", line);
      expect([
        ask,
        decisions(openRules("Bash", block, carried), call),
        decisions(
          openRules("Bash", block, carried, (p) => p === ask),
          call,
        ),
      ]).toEqual([ask, "ask ask", "allow allow"]);
    }
    // No shell reads a file pattern in the words of a program started with them.
    const started = lineCall("ProcessStart", ["bun", "test", "*.ts"]);
    expect([decisions(rules, started), park("ProcessStart", started, lit)]).toEqual([
      "allow allow",
      ownOf("ProcessStart", lit, true),
    ]);
  }, 20_000); // some hundred decisions, each over every generated rule

  test("a variable or a substitution asks the owner whichever tool runs the line", () => {
    const names = Object.keys(RUNNERS);
    const carried = { tools: ["bash", ...names.map((name) => flagsOf(name)?.key ?? name)] };
    const TABLE: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
      strace: [
        ["strace", "sh", "-c", "V=push; git $V"],
        ["strace", "sh", "-c", "git `cat v`"],
        ["strace", "sh", "-c", "cp x $'crew\\x68aus.yaml'"],
        ["strace", "--o=$F", "ls"],
      ],
      "ssh host": [
        ["ssh", "host", "cat x > $F"],
        ["ssh", "host", "V=push; git $V"],
      ],
      docker: [["docker", "exec", "app", "sh", "-c", "cp x $(cat f)"]],
      bundle: [["bundle", "exec", "sh", "-c", "f=crewhaus; cp x $f.yaml"]],
    };
    for (const [prefix, lines] of Object.entries(TABLE)) {
      const block = listing([prefix], { draft: names });
      const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
      for (const name of names) {
        // With these two asks out, and those over a named shell, the same call is allowed.
        const quiet = openRules(name, block, carried, (p) => /\*\*[$`]\*\*/.test(p) || shellAsk(p));
        for (const argv of lines) {
          const call = lineCall(name, argv);
          expect({
            name,
            argv,
            asks: decisions(rules, call),
            park: park(name, call, lit),
            quiet: decisions(quiet, call),
          }).toEqual({ name, argv, asks: "ask ask", park: OWNER, quiet: "allow allow" });
        }
      }
      for (const argv of lines) {
        const line = argv.map((w) => (/[\s$`]/.test(w) ? `"${w}"` : w)).join(" ");
        expect([line, decisions(rules, lineCall("Bash", line))]).toEqual([line, "ask ask"]);
      }
    }
    // A shell's other signs are read in its own line alone.
    const block = listing(["strace"], { draft: names });
    const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
    for (const name of names) {
      const plain = lineCall(name, ["strace", "HEAD~1", "~x", "{a}", "*.ts"]);
      expect([name, decisions(rules, plain), park(name, plain, lit)]).toEqual([
        name,
        "allow allow",
        ownOf(name, lit, true),
      ]);
    }
  }, 60_000); // four decisions for each line and tool, each over the rules of seven tools

  test("a listed command that names a shell with options asks, whichever tool runs it", () => {
    const names = ["Bash", ...Object.keys(RUNNERS)];
    const carried = { tools: names.map((name) => flagsOf(name)?.key ?? name) };
    const commands = [
      "strace",
      "find",
      "ssh host",
      "bun test",
      "git show",
      "npm run refresh",
      "sh scripts/c.sh",
    ];
    const block = listing(commands, { draft: names });
    const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
    // Such a line asks whatever the shell is handed, also in signs that only that shell has.
    const handed: ReadonlyArray<readonly string[]> = [
      ["strace", "sh", "-c", "cp x crewhaus.(yaml|x)"],
      ["strace", "fish", "-c", "cp x (cat f)"],
      ["strace", "-f", "/bin/bash", "-lc", "make"],
      ["strace", "/opt/bin/ZSH", "-f", "-c", "make"],
      ["strace", "env", "A=1", "sh", "-ec", "make"],
      ["strace", "bash", "+B", "-c", "make"],
      ["strace", "pwsh", "-Command", "make"],
      ["strace", "cmd", "/c", "make"],
      ["strace", "bash.exe", "-c", "make"],
      ["strace", "cmd.exe", "/c", "make"],
      ["strace", "C:/w/cmd", "/c", "make"],
      ["strace", "powershell.exe", "-c", "make"],
      // The last word: it reads its script from its input.
      ["strace", "sh"],
      ["strace", "/bin/zsh"],
      ["ssh", "host", "bash"],
      ["strace", "env", "A=1", "zsh"],
      ["strace", "bash.exe"],
      ["strace", "pwsh"],
      ["bun", "test", "-t", "sh -c works"],
    ];
    // A tool that starts a program with its words finds no file pattern in them, so these are
    // the shell's own; in a `Bash` line the same signs ask by themselves.
    const patterns: ReadonlyArray<readonly string[]> = [
      ["strace", "sh", "-c", "cp x crewhaus.y?ml"],
      ["strace", "sh", "-c", "cp x {crew,x}haus.y?ml"],
      ["strace", "sh", "-c", "cp x ~/h/x"],
      ["find", ".", "-exec", "sh", "-c", "cp x crewhaus.y?ml", "{}", "+"],
    ];
    const plain: ReadonlyArray<readonly string[]> = [
      ["git", "show", "HEAD", "-c"],
      ["npm", "run", "refresh", "--", "-x"],
      ["sh", "scripts/c.sh"],
      ["sh", "scripts/c.sh", "-v"],
      ["strace", "sh", "c.sh"],
      ["strace", "dash", "x", "-c"],
      ["strace", "publicsh", "-c"],
      ["strace", "publicsh"],
      ["strace", "cmd"],
      ["strace", "x.zsh"],
    ];
    for (const name of names) {
      const open = openRules(name, block, carried);
      const quiet = openRules(name, block, carried, shellAsk);
      const callOf = (argv: readonly string[]) =>
        lineCall(
          name,
          name === "Bash" ? argv.map((w) => (/[ (;]/.test(w) ? `'${w}'` : w)).join(" ") : argv,
        );
      for (const argv of name === "Bash" ? handed : [...handed, ...patterns]) {
        const call = callOf(argv);
        const stamps = park(name, call, lit);
        expect({
          name,
          argv,
          asks: decisions(rules, call),
          classAllows: stamps.classAllows,
        }).toEqual({ name, argv, asks: "ask ask", classAllows: false });
        // The asks over the shell decide on their own.
        expect([name, argv, evaluate(call, "default", open)]).toEqual([name, argv, "ask"]);
        expect([name, argv, evaluate(call, "default", quiet)]).toEqual([name, argv, "allow"]);
      }
      for (const argv of plain) {
        const call = callOf(argv);
        expect([name, argv, decisions(rules, call), park(name, call, lit)]).toEqual([
          name,
          argv,
          "allow allow",
          ownOf(name, lit, true),
        ]);
      }
    }
    // A shell that is the last word reads its script from its input: the line asks whatever
    // that input is, whether a `Bash` line redirects it or a tool takes it beside the words.
    for (const line of [
      "strace zsh <<< 'cp x crewhaus.(yaml|yml)'",
      "strace zsh<f",
      "ssh host bash < x.txt",
      "strace sh <<E\ngit pus(h)\nE",
    ]) {
      expect([line, decisions(rules, lineCall("Bash", line))]).toEqual([line, "ask ask"]);
    }
    const fed = lineCall("RunCommand", ["ssh", "host", "bash"], { stdin: "git pus(h)" });
    expect(decisions(rules, fed)).toBe("ask ask");
    // Who decides is the tool's own class, unless the text can be read to name the setup.
    const own = lineCall("RunTests", ["strace", "sh", "-c", "make"]);
    expect(park("RunTests", own, lit)).toEqual(ownOf("RunTests", lit));
  }, 60_000); // four decisions for each line and tool, each over the rules of seven tools

  test("any shell line that may name the setup waits for the owner, listed or not", () => {
    const carried = {
      tools: ["bash", "runCommand"],
      setupFiles: ["exam/x.jsonl", "kit/**", "mcp/my server.js", "my tools/**"],
    };
    const lit = literalOf(listing(["bun test"], { confirmed: false }), carried);
    const parked = (line: string) => [line, park("Bash", lineCall("Bash", line), lit)];
    for (const line of [
      "cp x $F",
      "ls ~/x",
      "ls *",
      "cp x sub/crewh*.yaml",
      "cp x ../h/eval/data*",
      "cd eval && cp x data*",
      "cd .. && cp x h/AGENTS.m?",
      "cp x exam/?.jsonl",
      "cd exam && cp x ?.jsonl",
      "cp x ki[t]/a",
      "cp x {crew{a,h},b}aus.yaml",
      'cp x "crew"haus.y?ml',
      "cp x .//graders.y?ml",
      "cp x ./eval/.//data*.jsonl",
      "cp x .crewh*/commands/a.md",
      "shopt -s dotglob; cp x *haus/a.md",
      "shopt -s extglob\ncp x @(crewhaus).yaml",
      "bash -O extglob -c 'cp x crewhaus.@(yaml)'",
      "bash -O dotglob -c 'cp x *haus/commands/a.md'",
      // A name that holds a blank, however the line writes it.
      "cp x mcp/my\\ server.js",
      "cp x my\\ serve?.js",
      'cp x "mcp/my server".j?',
      "cp x mcp/m?\\ server.js",
      "cd mcp && cp x my?server.js",
      "cp x my\\ tool?/a.js",
      `cp x ${"?".repeat(20_000)}`,
    ]) {
      expect(parked(line)).toEqual([line, OWNER]);
    }
    for (const line of [
      "ls *.ts",
      "ls sub/*.ts",
      "ls packages/*/package.json",
      "cp x *haus/a.md",
      "[ -f x.ts ]",
      "find . -exec wc {} +",
      "awk '{print}' a",
      "ls a",
    ]) {
      expect(parked(line)).toEqual([line, ownOf("Bash", lit)]);
    }
    // A Bash call whose values were not read is taken at its `command`.
    for (const [command, stamps] of [
      ["cp x crewhaus.yaml", OWNER],
      ["cp x .//graders.y?ml", OWNER],
      ["cp x ./eval/.//data*.jsonl", OWNER],
      ["git push", SHIP],
      ["ls *.ts", ownOf("Bash", lit)],
    ] as const) {
      const call = { toolName: "Bash", input: { command }, readOnly: false, destructive: true };
      expect([command, park("Bash", call, lit)]).toEqual([command, stamps]);
    }
    // A line that an argv hands to a shell is read as one; the argv's own words are not.
    for (const [argv, stamps] of [
      [["sh", "-c", "cp x $F"], OWNER],
      [["sh", "-c", "cp x crewhaus.y?ml"], OWNER],
      [["sh", "-c", "ls *.ts"], ownOf("RunCommand", lit)],
      [["bash", "-O", "extglob", "-c", "cp x crewhaus.@(yaml)"], OWNER],
      [["bash", "-O", "dotglob", "-c", "cp x *haus/commands/a.md"], OWNER],
      [["cp", "x", "$F"], OWNER],
      [["cp", "x", "*.yaml"], ownOf("RunCommand", lit)],
    ] as const) {
      expect([argv, park("RunCommand", lineCall("RunCommand", argv), lit)]).toEqual([argv, stamps]);
    }
  });

  test("a file pattern that matches one of the setup's names waits for the owner", () => {
    const seed = 0x9a77;
    console.log(`file patterns: seed ${seed}`);
    let state = seed;
    // xorshift32: the same patterns on every run.
    const next = (n: number): number => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % n;
    };
    const SETUP = [
      "crewhaus.yaml",
      "sub/crewhaus.yml",
      "AGENTS.md",
      "graders.yaml",
      "eval/dataset.jsonl",
      "eval/sentinel-baseline/a.json",
      "skills/a.md",
      "exam/x.jsonl",
      "kit/n/b.ts",
    ];
    const carried = { tools: ["bash"], setupFiles: ["exam/x.jsonl", "kit/**"] };
    const lit = literalOf(listing(["bun test"]), carried);
    const FORMS: ReadonlyArray<(letter: string) => string> = [
      () => "?",
      () => "*",
      (letter) => `[${letter}]`,
      () => "[!0]",
      (letter) => `[0-9${letter}]`,
      (letter) => `[=${letter}]`,
      (letter) => `{${letter},zz}`,
      (letter) => `*${letter}*`,
    ];
    let matched = 0;
    for (let i = 0; i < 400; i++) {
      const file = SETUP[next(SETUP.length)] as string;
      const letters = [...file];
      for (let k = 0; k <= next(3); k++) {
        const at = next(letters.length);
        const form = FORMS[next(FORMS.length)] as (letter: string) => string;
        const letter = letters[at] as string;
        if (/^[a-z]$/i.test(letter)) letters[at] = form(letter);
      }
      const pattern = letters.join("");
      if (pattern === file || !new Bun.Glob(pattern).match(file)) continue;
      matched++;
      const line = `cp x ${["", "./", "sub/../"][next(3)]}${pattern}`;
      expect({ file, line, park: park("Bash", lineCall("Bash", line), lit) }).toEqual({
        file,
        line,
        park: OWNER,
      });
    }
    expect(matched).toBeGreaterThan(200);
  }, 20_000); // each of some three hundred lines is read against every one of the setup's names

  test("a change of directory leaves the setup named", () => {
    const setupFiles = ["exam/x.jsonl", "kit/**"];
    const listed = ["bun test", "cd eval", "cd exam", "printf x", "cp x"];
    const carried = { tools: ["bash", "runCommand"], setupFiles };
    const block = listing(listed);
    const [rules, lit] = [rulesOf(block, carried), literalOf(block, carried)];
    const calls = [
      ...[
        "cd eval && printf x > dataset.jsonl",
        "cd eval && cp x sentinel.jsonl",
        "cd eval && cp x sentinel-baseline/a.json",
        "bun test --cwd eval --reporter-outfile=dataset.jsonl",
        "bun test --cwd skills --reporter-outfile=x.md",
        "bun test --cwd=skills --reporter-outfile=x.md",
        "bun test --cwd ./skills --reporter-outfile=x.md",
        "bun test --o x.md --cwd skills",
        "bun test --o x.md --cwd=skills",
        "bun test --o x.md --cwd ./skills",
        "bun test --cwd sub/skills --o x.md",
        "cd exam && printf x > x.jsonl",
        "bun test --cwd kit --o x",
        "bun test --cwd kit/sub --o x",
      ].map((line) => ["Bash", lineCall("Bash", line)] as const),
      ["RunCommand", lineCall("RunCommand", "cp x dataset.jsonl", { cwd: "eval" })] as const,
      ["RunCommand", lineCall("RunCommand", "cp x y.md", { cwd: "skills" })] as const,
    ];
    const open = {
      Bash: openRules("Bash", block, carried),
      RunCommand: openRules("RunCommand", block, carried),
    };
    for (const [name, call] of calls) {
      expect([
        call.input,
        decisions(rules, call),
        decisions(open[name], call),
        park(name, call, lit),
      ]).toEqual([call.input, "ask ask", "ask ask", OWNER]);
    }
    // A directory counts wherever its name ends: glued to an option, and in text handed on.
    const ends = listing(["tar", "strace", "bundle", "bun test"]);
    const both = { tools: ["bash", "runCommand"], setupFiles: ["kit/**", "tools/mcp/**"] };
    const [endRules, endLit] = [rulesOf(ends, both), literalOf(ends, both)];
    const naming = (dir: string): string[][] => [
      ["tar", `-C${dir}`, "-xf", "a"],
      ["tar", "-xf", "a", `-C${dir}`],
      ["bun", "test", `-t${dir}`, "--o", "x.md"],
      ["strace", `--cwd=${dir}`, "x"],
      ["strace", `-v${dir}:/s`, "x"],
      ["strace", `--dirs=${dir},src`, "x"],
      ...[
        `cd ${dir};cp x a.md`,
        `cd ${dir}&&cp x a.md`,
        `ls ${dir}|cp x a.md`,
        `(cd ${dir})`,
        `cd ${dir}\tx`,
        `cd ${dir}\ncp x a.md`,
        `cd ${dir}>l;cp x a.md`,
        `cd ${dir}<l;cp x a.md`,
        `cd '${dir}';cp x a.md`,
        `cd "${dir}";cp x a.md`,
        `cp x {src,${dir}}/a.md`,
        `copy x ${dir}\\a.md`,
      ].map((text) => ["bundle", "exec", "sh", "-c", text]),
    ];
    const quote = (w: string) => (/^[\w./:,=-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`);
    for (const dir of ["skills", "SKILLS", "kit", "tools/mcp"]) {
      for (const argv of naming(dir)) {
        for (const [name, call] of [
          ["RunCommand", lineCall("RunCommand", argv)],
          ["Bash", lineCall("Bash", argv.map(quote).join(" "))],
        ] as const) {
          expect([name, argv, decisions(endRules, call), park(name, call, endLit)]).toEqual([
            name,
            argv,
            "ask ask",
            OWNER,
          ]);
        }
      }
    }
    for (const line of ["tar -Csrc -xf a", "bun test --kitty x", "bun test skills.test.ts x"]) {
      for (const name of ["Bash", "RunCommand"]) {
        const call = lineCall(name, line);
        expect([name, line, decisions(endRules, call)]).toEqual([name, line, "allow allow"]);
      }
    }
    // Unlisted, such a line waits for the owner all the same.
    const other = lineCall("Bash", "flock l sh -c 'cd skills;cp a b'");
    expect(park("Bash", other, endLit)).toEqual(OWNER);
    // Where every write by path asks, a listed command that names nothing still runs.
    const whole = { tools: ["bash"], setupFiles: ["**"] };
    const [wholeRules, wholeLit] = [rulesOf(block, whole), literalOf(block, whole)];
    expect(decisions(wholeRules, lineCall("Bash", "bun test"))).toBe("allow allow");
    const named = lineCall("Bash", "bun test > crewhaus.yaml");
    expect([decisions(wholeRules, named), park("Bash", named, wholeLit)]).toEqual([
      "ask ask",
      OWNER,
    ]);
  }, 60_000); // some three hundred decisions, each over every generated rule

  test("a line that is not only listed commands asks", () => {
    const carried = { tools: ["bash"] };
    const block = listing(["bun test", "ls", ":", "cd", "/usr/bin/cd"]);
    // By its text, whatever is allowed behind the asks.
    const open = openRules("Bash", block, carried);
    for (const line of [
      "exec {fd}< <(a); . /dev/fd/$fd",
      "env -S 'a.b=1 git push'",
      "env -S '\"A B=1\" git push'",
      "bash +c 'git push'",
      "bash +s",
      "declare -n r=d; r=git; $d push",
      "d=git; : ${!x:=push}; $d $x",
      ": ${BASH_ALIASES[g]:=git push}; g",
      'set -- push; eval "git $*"',
      'echo "$(#c)"; git push',
      'alias "$(echo g=x)"; g',
      "zz$#",
      "enable -n printf; IFS=$(printf x); c=a; eval $c",
      `f() { eval "$x"; }; x='cd dl; ./deploy.sh'; f`,
    ]) {
      expect([line, decisions(open, lineCall("Bash", line))]).toEqual([line, "ask ask"]);
    }
    // Because one of its commands is not listed.
    const rules = rulesOf(block, carried);
    for (const line of [
      "ls | sudo -s",
      "ls | su -",
      ": | cd a && ./x.sh",
      "/usr/bin/cd a && ./x.sh",
      "shopt -so allexport",
      "fc -s",
      "xargs -I= sh -c =",
    ]) {
      expect([line, decisions(rules, lineCall("Bash", line))]).toEqual([line, "ask ask"]);
    }
    for (const line of ["ls", "/usr/bin/cd a"]) {
      expect([line, decisions(rules, lineCall("Bash", line))]).toEqual([line, "allow allow"]);
    }
  }, 20_000); // two decisions for each line, each over every generated rule
});
