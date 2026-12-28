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
