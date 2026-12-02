/**
 * What the agreement stamps on a parked call: a call that changes the harness's own setup
 * is the owner's to decide, and the owner-only tools park for the owner whatever a literal
 * places them in.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_DEFAULT_RULES,
  type DecisionPolicyLiteral,
  HARNESS_MEMORY_FILES,
  type ToolCallContext,
  emptyRuleSet,
  evaluate,
} from "@crewhaus/permission-engine";
import {
  type AuthorityBlock,
  type CarriedTools,
  expandAuthority,
  flagsOf,
  mcpServerFiles,
} from "@crewhaus/permission-engine/authority";
import { operativeValuesOf } from "@crewhaus/tool-executor";
import { parkStamps, requiredClassOf, writtenArgsOf } from "./decision-policy";
import { canonicalWorkspacePath } from "./path-canonical";
import { CANONICAL_MEMORY_FILES } from "./project-memory";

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
