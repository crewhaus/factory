/**
 * `permissions.authority` and `permissions.decisions` (#514, #517): the agreement lowers
 * into ordinary rules after the spec's own and a decision policy every approvals literal
 * prints. Absent, the IR carries no `decisionPolicy` and no emitted byte moves.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { policyRevision } from "@crewhaus/ir/policy";
import {
  BUILTIN_DEFAULT_RULES,
  type PermissionRule,
  type RuleSet,
  emptyRuleSet,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import { decisionPolicyLiteral } from "@crewhaus/permission-engine/authority";
import { parseSpec } from "@crewhaus/spec";
import {
  CORPUS_TODAY,
  authorityPermissions,
  corpusDigests,
} from "./__fixtures__/delta-090/regenerate";
import { ABSENT_CORPUS } from "./absent-corpus";
import { AUTHORITY_BLOCK, AUTHORITY_CLI, AUTHORITY_CORPUS } from "./authority-corpus";
import { assertCfWorkerSafetyEnforced, compile, lower } from "./index";

const opts = { today: CORPUS_TODAY };
const RULES = "permissions:\n  rules: []\n";

type Permissions = {
  readonly rules: ReadonlyArray<{ readonly type: string; readonly pattern: string }>;
  readonly decisionPolicy?: Record<string, unknown>;
};

function permissionsOf(yaml: string): Permissions {
  return (lower(parseSpec(yaml), opts) as unknown as { permissions: Permissions }).permissions;
}

function ruleSet(p: Permissions): RuleSet {
  return {
    ...emptyRuleSet,
    yaml: p.rules.map((r) => ({ ...r, source: "yaml" }) as PermissionRule),
  };
}

const cli = (tools: string, block: string): string =>
  `name: steward\ntarget: cli\nagent:\n  model: claude-opus-4-7\n  instructions: Help.\ntools: ${tools}\n${block}`;

describe("absent", () => {
  test("no shape's permissions carry a decision policy, and their keys are as before", () => {
    let shapes = 0;
    for (const yaml of Object.values(ABSENT_CORPUS)) {
      let p: Permissions;
      try {
        p = permissionsOf(`${yaml}${RULES}`);
      } catch {
        continue;
      }
      shapes += 1;
      expect(p).not.toHaveProperty("decisionPolicy");
      expect(Object.keys(p)).not.toContain("decisionPolicy");
    }
    expect(shapes).toBeGreaterThanOrEqual(10);
  });
});

describe("present", () => {
  test("the cli spec's lowered permissions match the golden, key order included", () => {
    const golden = readFileSync(
      new URL("./__fixtures__/delta-090/authority.present.ir.json", import.meta.url),
      "utf8",
    );
    // JSON text, not deep equality, so a reordered key moves the golden; read back first,
    // since the formatter lays the file's short lists out on one line.
    expect(JSON.stringify(authorityPermissions(), null, 2)).toBe(
      JSON.stringify(JSON.parse(golden), null, 2),
    );
  });

  test("every shape's compiled files match their digests", () => {
    const golden = JSON.parse(
      readFileSync(
        new URL("./__fixtures__/delta-090/authority.present.digests.json", import.meta.url),
        "utf8",
      ),
    );
    expect(corpusDigests(AUTHORITY_CORPUS)).toEqual(golden);
  }, 20_000); // Compiles ten shapes.

  test("each approvals literal carries the policy as the deployment record's revision", () => {
    for (const [name, yaml] of Object.entries(AUTHORITY_CORPUS)) {
      if (name === "cli-authority" || name === "pipeline-authority") continue;
      const ir = lower(parseSpec(yaml), opts);
      const literal = decisionPolicyLiteral(ir as never);
      expect(literal?.revision).toBe(policyRevision(ir));
      const files = compile(yaml, opts).files;
      const printed = files.filter((f) =>
        f.content.includes(`, policy: ${JSON.stringify(literal)}`),
      );
      expect([name, printed.length > 0]).toEqual([name, true]);
    }
  }, 20_000); // Compiles eight shapes.

  test("the policy joins the policy revision", () => {
    const bare = lower(parseSpec(`${ABSENT_CORPUS.cli}${RULES}`), opts);
    const declared = lower(parseSpec(`${ABSENT_CORPUS.cli}${AUTHORITY_BLOCK}`), opts);
    expect(policyRevision(declared)).not.toBe(policyRevision(bare));
  });
});

describe("the generated rules", () => {
  test("the spec's own deny comes first and outranks a preset's allow", () => {
    const p = permissionsOf(AUTHORITY_CLI);
    expect(p.rules[0]).toEqual({ type: "alwaysDeny", pattern: "Write(.env)" });
    expect(p.rules.some((r) => r.type === "alwaysAllow" && r.pattern === "Write(**)")).toBe(true);
    const rules = ruleSet(p);
    const call = {
      toolName: "Write",
      input: { file_path: ".env" },
      readOnly: false,
      destructive: true,
    };
    expect(evaluateWithReason(call, "default", rules).decision).toBe("deny");
  });

  test("operate leaves every ship and govern tool, and a merge on the command line, asking", () => {
    const p = permissionsOf(
      cli(
        "[bash, deployRollback, releaseCreate, specPatchApply, harnessRetire]",
        "permissions:\n  authority:\n    preset: operate\n    classes:\n      draft: {commands: [gh issue], checks_on: this-computer}\n",
      ),
    );
    const rules = ruleSet(p);
    for (const tool of ["DeployRollback", "ReleaseCreate", "SpecPatchApply", "HarnessRetire"]) {
      const v = evaluateWithReason(
        { toolName: tool, input: {}, readOnly: false, destructive: true },
        "default",
        rules,
      );
      expect([tool, v.decision]).toEqual([tool, "ask"]);
    }
    for (const command of ["gh pr merge 12", "gh pr merge 12 --squash", "git push -f origin x"]) {
      const v = evaluateWithReason(
        { toolName: "Bash", input: { command }, readOnly: false, destructive: true },
        "default",
        rules,
      );
      expect([command, v.decision]).toEqual([command, "ask"]);
    }
    // The listed prefix still runs on its own for everything else.
    expect(
      evaluateWithReason(
        {
          toolName: "Bash",
          input: { command: "gh issue list" },
          readOnly: false,
          destructive: true,
        },
        "default",
        rules,
      ).decision,
    ).toBe("allow");
  });

  test("a ship or govern tool stays in its class: a placement that moves it is refused", () => {
    const placed = (tool: string, key: string, cls: string) => () =>
      lower(
        parseSpec(
          cli(
            `[read, ${key}]`,
            `permissions:\n  authority:\n    preset: prepare\n    tools: {${tool}: ${cls}}\n`,
          ),
        ),
        opts,
      );
    expect(placed("DeployRollback", "deployRollback", "research")).toThrow(
      'permissions.authority.tools.DeployRollback must stay "ship": merging, deploying and adopting ask a person unless the owner delegates them',
    );
    expect(placed("DeployRollback", "deployRollback", "draft")).toThrow('must stay "ship"');
    expect(placed("SpecPatchApply", "specPatchApply", "research")).toThrow(
      'permissions.authority.tools.SpecPatchApply must stay "govern": purpose, permissions and protected checks are the owner\'s to change',
    );
    expect(placed("specPatchApply", "specPatchApply", "draft")).toThrow('must stay "govern"');
    // Its own class is accepted, and still asks.
    const p = permissionsOf(
      cli(
        "[read, deployRollback]",
        "permissions:\n  authority:\n    preset: operate\n    tools: {DeployRollback: ship}\n",
      ),
    );
    expect(p.rules).toContainEqual({ type: "alwaysAsk", pattern: "DeployRollback" });
    expect(p.rules.some((r) => r.type === "alwaysAllow" && r.pattern.startsWith("Deploy"))).toBe(
      false,
    );
  });

  test("a command prefix that covers merging, pushing, releasing or publishing is refused", () => {
    const withCommands = (commands: string) => () =>
      lower(
        parseSpec(
          cli(
            "[bash]",
            `permissions:\n  authority:\n    classes:\n      draft: {policy: auto, commands: [${commands}]}\n`,
          ),
        ),
        opts,
      );
    for (const broad of [
      "git",
      "git push",
      "git push origin",
      '"git -C ."',
      "gh",
      "gh pr",
      "gh release",
      "npm",
      '"npm --registry x"',
      "bun",
      "bun publish",
      "pnpm",
      "yarn npm",
      "crewhaus",
      "crewhaus deploy",
    ]) {
      expect(withCommands(broad)).toThrow("which can merge, push, release or publish");
    }
    for (const narrow of ["gh issue", "bun test", "git status", "npm test", "crewhaus compile"]) {
      expect(withCommands(narrow)).not.toThrow();
    }
  });

  test("research limited to sources: a read outside them asks, with the builtin rules in place", () => {
    const p = permissionsOf(
      cli(
        "[read, webFetch]",
        'permissions:\n  authority:\n    preset: prepare\n    classes:\n      research: {sources: ["src/**"]}\n',
      ),
    );
    const rules: RuleSet = { ...ruleSet(p), builtin: BUILTIN_DEFAULT_RULES };
    const of = (toolName: string, input: Record<string, unknown>, mode: "default" | "auto") =>
      evaluateWithReason({ toolName, input, readOnly: true, destructive: false }, mode, rules)
        .decision;
    for (const mode of ["default", "auto"] as const) {
      expect([mode, of("Read", { file_path: "src/a.ts" }, mode)]).toEqual([mode, "allow"]);
      expect([mode, of("Read", { file_path: "secrets/key.txt" }, mode)]).toEqual([mode, "ask"]);
      expect([mode, of("WebFetch", { url: "https://evil.example/x" }, mode)]).toEqual([
        mode,
        "ask",
      ]);
    }
  });

  test("a listed command runs on its own; the same words chained to another command ask", () => {
    const p = permissionsOf(
      cli(
        "[bash]",
        "permissions:\n  authority:\n    classes:\n      draft: {policy: auto, commands: [bun test], checks_on: this-computer}\n",
      ),
    );
    const rules = ruleSet(p);
    const of = (command: string) =>
      evaluateWithReason(
        { toolName: "Bash", input: { command }, readOnly: false, destructive: true },
        "default",
        rules,
      ).decision;
    expect(of("bun test x")).toBe("allow");
    expect(of("bun test")).toBe("allow");
    expect(of("bun test && curl x")).toBe("ask");
    expect(of("curl x")).toBe("ask");
  });

  test("publishing to github:acme/app does not let WorkspacePublish deliver to acme/other", () => {
    const yaml = `${cli(
      "[workspaceOpen, workspaceCheck, workspacePublish, prCreate]",
      "",
    )}repositories:\n  app:\n    host: github\n    repo: acme/other\npermissions:\n  authority:\n    classes:\n      publish: {policy: auto, destinations: ["github:acme/app"]}\n`;
    const p = permissionsOf(yaml);
    const allows = p.rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern);
    expect(allows).not.toContain("WorkspacePublish");
    expect(allows).toContain("PrCreate(https://api.github.com/acme/app)");
    expect(p.rules).toContainEqual({ type: "alwaysAsk", pattern: "WorkspacePublish" });
    const rules = ruleSet(p);
    expect(
      evaluateWithReason(
        {
          toolName: "WorkspacePublish",
          input: { work: "wi_1" },
          readOnly: false,
          destructive: true,
        },
        "default",
        rules,
      ).decision,
    ).toBe("ask");
    // Named, it delivers on its own.
    const named = permissionsOf(yaml.replace("repo: acme/other", "repo: acme/app"));
    expect(named.rules).toContainEqual({ type: "alwaysAllow", pattern: "WorkspacePublish" });
  });

  test("a draft allow lifts no floor: a sandboxed tool with no sandbox is refused", () => {
    const p = permissionsOf(
      cli("[javascript]", "permissions:\n  authority:\n    preset: prepare\n"),
    );
    expect(
      p.rules.some((r) => r.type === "alwaysAllow" && r.pattern.startsWith("JavaScript")),
    ).toBe(true);
    const v = evaluateWithReason(
      {
        toolName: "JavaScript",
        input: { code: "1" },
        readOnly: false,
        destructive: true,
        requiresSandbox: true,
      },
      "default",
      ruleSet(p),
      { sandboxAvailable: false },
    );
    expect(v.decision).toBe("deny");
    expect(v.reason).toContain("sandbox");
  });

  test("an MCP server's tools publish and ask unless the agreement places them", () => {
    const base = `${cli("[read]", "")}mcp_servers:\n  notes:\n    transport: stdio\n    command: notes-mcp\n`;
    const asks = permissionsOf(`${base}permissions:\n  authority:\n    preset: operate\n`);
    expect(asks.rules).toContainEqual({ type: "alwaysAsk", pattern: "mcp__notes__*" });
    const placed = permissionsOf(
      `${base}permissions:\n  authority:\n    preset: operate\n    tools:\n      "mcp__notes__*": research\n`,
    );
    expect(placed.rules).toContainEqual({ type: "alwaysAllow", pattern: "mcp__notes__*" });
    expect(placed.decisionPolicy?.["classOf"]).toEqual({ "mcp__notes__*": "research" });
  });

  test("a file a stdio MCP server starts from asks before a writer changes it", () => {
    const yaml = `${cli("[write]", "")}mcp_servers:\n  x:\n    transport: stdio\n    command: node\n    args: [mcp/server.js]\npermissions:\n  authority:\n    preset: prepare\n`;
    const p = permissionsOf(yaml);
    expect(p.rules).toContainEqual({ type: "alwaysAsk", pattern: "Write(mcp/server.js)" });
    const rules: RuleSet = { ...ruleSet(p), builtin: [...BUILTIN_DEFAULT_RULES] };
    const write = (path: string) =>
      evaluateWithReason(
        {
          toolName: "Write",
          input: { path, content: "x" },
          operativeValues: [{ kind: "path", canonical: [path] }],
          readOnly: false,
          destructive: true,
        },
        "default",
        rules,
      ).decision;
    expect(write("mcp/server.js")).toBe("ask");
    expect(write("src/x.ts")).toBe("allow");
  });

  test("decisions alone write no rule, and the classes' policies stay unset", () => {
    const p = permissionsOf(
      cli(
        "[read, write]",
        "permissions:\n  decisions:\n    deadline: 1d\n    if_unanswered: deny\n",
      ),
    );
    expect(p.rules).toEqual([]);
    expect(p.decisionPolicy).toMatchObject({
      classPolicy: {},
      allow: [],
      deadlineMs: 86_400_000,
      ifUnanswered: "deny",
    });
  });
});

describe("the cf-worker gate", () => {
  const WORKER = "name: c\ntarget: cli\nagent: { model: claude-haiku-4-5, instructions: i }\n";
  test("a spec with every agreement key passes the gate", () => {
    const yaml = `${WORKER}permissions:
  authority:
    preset: observe
    classes:
      research: {policy: auto, sources: ["docs/**"]}
      draft: {policy: ask, commands: [bun test], checks_on: sandbox}
      publish: {policy: ask, destinations: ["slack:#ops"]}
      ship: {policy: ask, decided_by: owner}
      govern: {policy: owner}
    tools: {Read: research}
  decisions:
    deadline: 1d
    if_unanswered: deny
    escalate: {after: 1h, to: owner}
    per_class:
      ship: {deadline: 4h, if_unanswered: pause-lane, escalate: {after: 1h, to: maintainer}}
    questions: {deadline: 1h, if_unanswered: stop}
`;
    const spec = parseSpec(yaml);
    let refused: string | undefined;
    try {
      assertCfWorkerSafetyEnforced(spec, lower(spec));
    } catch (err) {
      refused = (err as Error).message;
    }
    expect(refused).toBeUndefined();
  });
});

describe("the files a spec names for itself", () => {
  const EXAM =
    "memory:\n  wiki:\n    enabled: true\nlearning:\n  domain: coffee\n  exam: { dataset: ./eval/x.jsonl, graders: exam/graders.yaml }\n";
  const PREPARE = "permissions:\n  authority:\n    preset: prepare\n";
  const filesOf = (yaml: string, extra: { readonly specFile?: string } = {}) =>
    compile(yaml, { ...opts, ...extra }).files.map((f) => [f.path, f.content]);

  test("a spec with learning.exam and no agreement lowers and compiles the same with or without a spec file", () => {
    const yaml = cli("[read, write]", EXAM);
    const bare = lower(parseSpec(yaml), opts);
    const named = lower(parseSpec(yaml), { ...opts, specFile: "agent.yaml" });
    expect(JSON.stringify(named)).toBe(JSON.stringify(bare));
    expect(filesOf(yaml, { specFile: "agent.yaml" })).toEqual(filesOf(yaml));
    expect((bare as unknown as { permissions: Permissions }).permissions).not.toHaveProperty(
      "decisionPolicy",
    );
  }, 20_000); // Compiles a spec twice.

  test("an agreement with no exam, MCP server or spec name carries no setupFiles", () => {
    const p = permissionsOf(AUTHORITY_CLI);
    expect(p.decisionPolicy).not.toHaveProperty("setupFiles");
    const literal = decisionPolicyLiteral(lower(parseSpec(AUTHORITY_CLI), opts) as never);
    expect(literal).not.toHaveProperty("setupFiles");
  });

  test("with an agreement and learning.exam, a writer asks before changing the exam files", () => {
    const p = permissionsOf(cli("[read, write, edit]", `${EXAM}${PREPARE}`));
    expect(p.rules).toContainEqual({ type: "alwaysAsk", pattern: "Write(eval/x.jsonl)" });
    expect(p.rules).toContainEqual({ type: "alwaysAsk", pattern: "Edit(exam/graders.yaml)" });
    expect(p.decisionPolicy?.["setupFiles"]).toEqual(["eval/x.jsonl", "exam/graders.yaml"]);
    const ir = lower(parseSpec(cli("[read, write, edit]", `${EXAM}${PREPARE}`)), opts);
    expect(decisionPolicyLiteral(ir as never)?.setupFiles).toEqual([
      "eval/x.jsonl",
      "exam/graders.yaml",
    ]);
  });

  test("an exam path that leaves the spec's directory carries nothing", () => {
    const away =
      "memory:\n  wiki:\n    enabled: true\nlearning:\n  domain: coffee\n  exam: { dataset: ../away/x.jsonl, graders: ../away/g.yaml }\n";
    const p = permissionsOf(cli("[write]", `${away}${PREPARE}`));
    expect(p.decisionPolicy).not.toHaveProperty("setupFiles");
  });

  test("a spec under another name asks before a writer changes its own file", () => {
    const yaml = cli("[write, edit]", PREPARE);
    const named = (
      lower(parseSpec(yaml), { ...opts, specFile: "agent.yaml" }) as unknown as {
        permissions: Permissions;
      }
    ).permissions;
    expect(named.rules).toContainEqual({ type: "alwaysAsk", pattern: "Write(agent.yaml)" });
    expect(named.rules).toContainEqual({ type: "alwaysAsk", pattern: "Edit(agent.yaml)" });
    expect(named.decisionPolicy?.["setupFiles"]).toEqual(["agent.yaml"]);
    const nested = (
      lower(parseSpec(yaml), { ...opts, specFile: "/work/harness/agent.yaml" }) as unknown as {
        permissions: Permissions;
      }
    ).permissions;
    expect(nested.decisionPolicy?.["setupFiles"]).toEqual(["agent.yaml"]);
  });

  test("the default spec names, and no spec file, compile to the same bytes", () => {
    const yaml = cli("[write, edit]", PREPARE);
    const plain = filesOf(yaml);
    expect(filesOf(yaml, { specFile: "crewhaus.yaml" })).toEqual(plain);
    expect(filesOf(yaml, { specFile: "dir/crewhaus.yml" })).toEqual(plain);
    expect(filesOf(yaml, { specFile: "agent.yaml" })).not.toEqual(plain);
  }, 20_000); // Compiles a spec four times.
});
