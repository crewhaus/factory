/**
 * `permissions.authority` and `permissions.decisions` (#514, #517): the agreement lowers
 * into ordinary rules after the spec's own and a decision policy every approvals literal
 * prints. Absent, the IR carries no `decisionPolicy` and no emitted byte moves.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { policyRevision } from "@crewhaus/ir/policy";
import {
  BUILTIN_DEFAULT_RULES,
  type PermissionRule,
  type RuleSet,
  emptyRuleSet,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import {
  HARNESS_SETUP_ROOT_PATHS,
  decisionPolicyLiteral,
  generatedRuleClass,
} from "@crewhaus/permission-engine/authority";
import { parseSpec } from "@crewhaus/spec";
import {
  CORPUS_TODAY,
  authorityPermissions,
  corpusDigests,
} from "./__fixtures__/delta-090/regenerate";
import { ABSENT_CORPUS } from "./absent-corpus";
import { AUTHORITY_BLOCK, AUTHORITY_CLI, AUTHORITY_CORPUS } from "./authority-corpus";
import { assertCfWorkerSafetyEnforced, compile, lower } from "./index";
import { MOST_NAMES, PATH_BYTES, landingFs } from "./lower/landing";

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
    compile(yaml, { ...opts, ...extra }).files.map((f) => [f.path, f.content] as const);

  test("a spec with learning.exam and no agreement lowers the same with or without a spec file, and its bundle differs by the line that names the file", () => {
    const yaml = cli("[read, write]", EXAM);
    const bare = lower(parseSpec(yaml), opts);
    const other = lower(parseSpec(yaml), { ...opts, specFile: "agent.yaml" });
    expect(JSON.stringify(other)).toBe(JSON.stringify(bare));
    const plain = filesOf(yaml);
    const files = filesOf(yaml, { specFile: "agent.yaml" });
    const line = '// Spec file: "agent.yaml"\n';
    expect(files.map(([path, content]) => [path, content.replace(line, "")])).toEqual(
      plain.map((file) => [...file]),
    );
    // One line in each file that names its source, and none in the others.
    let named = 0;
    for (const [path, content] of files) {
      const expected = /^\/\/ Source spec: /m.test(content) ? 1 : 0;
      named += expected;
      expect([path, content.split("// Spec file: ").length - 1]).toEqual([path, expected]);
    }
    expect(named).toBeGreaterThan(0);
    expect(filesOf(yaml, { specFile: "crewhaus.yaml" })).toEqual(plain);
    expect(filesOf(yaml, { specFile: "dir/crewhaus.yml" })).toEqual(plain);
    expect((bare as unknown as { permissions: Permissions }).permissions).not.toHaveProperty(
      "decisionPolicy",
    );
  }, 20_000); // Compiles a spec four times.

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

describe("the files a spec names ask where they land", () => {
  const PREPARE = "permissions:\n  authority:\n    preset: prepare\n";
  const TMP: string[] = [];
  afterAll(() => {
    for (const dir of TMP) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A spec directory holding `files` and `links` (a link's name, then its text), inside a
   * directory of its own, so that a path above it stays in the test's own files.
   */
  function harness(
    links: Readonly<Record<string, string>> = {},
    files: readonly string[] = [],
  ): string {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), "authority-landing-")));
    TMP.push(outer);
    const dir = join(outer, "steward");
    mkdirSync(dir);
    for (const file of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      if (!file.endsWith("/")) writeFileSync(join(dir, file), "x\n");
      else mkdirSync(join(dir, file), { recursive: true });
    }
    for (const [name, text] of Object.entries(links)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      symlinkSync(text, join(dir, name));
    }
    return dir;
  }
  const exam = (dataset: string, graders: string): string =>
    `memory:\n  wiki:\n    enabled: true\nlearning:\n  domain: coffee\n  exam: { dataset: ${JSON.stringify(dataset)}, graders: ${JSON.stringify(graders)} }\n`;
  const server = (command: string, ...args: string[]): string =>
    `mcp_servers:\n  x:\n    transport: stdio\n    command: ${JSON.stringify(command)}\n    args: ${JSON.stringify(args)}\n`;
  const lowered = (yaml: string, specFile: string): Permissions =>
    (lower(parseSpec(yaml), { ...opts, specFile }) as unknown as { permissions: Permissions })
      .permissions;
  /** The policy's `setupFiles` for a writer under Prepare, the spec read from `dir`. */
  const setupOf = (dir: string, block: string, name = "crewhaus.yaml"): unknown =>
    lowered(cli("[write]", `${block}${PREPARE}`), join(dir, name)).decisionPolicy?.["setupFiles"];

  test("an exam file behind a linked directory is carried as written and where it lands", () => {
    const dir = harness({ link: "real" }, ["real/exam/graders.yaml", "real/exam/x.jsonl"]);
    const block = exam("link/exam/x.jsonl", "link/exam/graders.yaml");
    expect(setupOf(dir, block)).toEqual([
      "link/exam/graders.yaml",
      "link/exam/x.jsonl",
      "real/exam/graders.yaml",
      "real/exam/x.jsonl",
    ]);
    const rules = lowered(
      cli("[write, edit]", `${block}${PREPARE}`),
      join(dir, "crewhaus.yaml"),
    ).rules;
    expect(rules).toContainEqual({ type: "alwaysAsk", pattern: "Write(real/exam/graders.yaml)" });
    expect(rules).toContainEqual({ type: "alwaysAsk", pattern: "Edit(real/exam/x.jsonl)" });
  });

  test("a path written above the spec's directory is carried where it lands inside", () => {
    const dir = harness();
    const up = `../${basename(dir)}`;
    expect(setupOf(dir, exam(`${up}/exam/x.jsonl`, `./a/../../${basename(dir)}/g.yaml`))).toEqual([
      "exam/x.jsonl",
      "g.yaml",
    ]);
    expect(setupOf(dir, server("node", `${up}/mcp/server.js`))).toEqual([
      "mcp/**",
      "mcp/server.js",
    ]);
    // One that lands outside satisfies every ask at its own path, and carries nothing.
    expect(setupOf(dir, exam("../away/x.jsonl", "../away/g.yaml"))).toBeUndefined();
  });

  test("an MCP server's file is carried where it lands, with the directory it lands in", () => {
    expect(
      setupOf(harness({ mcp: "srv" }, ["srv/server.js"]), server("node", "mcp/server.js")),
    ).toEqual(["mcp/**", "mcp/server.js", "srv/**", "srv/server.js"]);
    // The file alone is a link: its siblings are where it leads.
    expect(
      setupOf(
        harness({ "mcp/server.js": "../lib/server.js" }, ["lib/server.js"]),
        server("node", "mcp/server.js"),
      ),
    ).toEqual(["lib/**", "lib/server.js", "mcp/**", "mcp/server.js"]);
    // The directory is a link, and the file in it another.
    expect(
      setupOf(
        harness({ mcp: "srv", "srv/server.js": "../lib/server.js" }, ["lib/server.js"]),
        server("node", "mcp/server.js"),
      ),
    ).toEqual(["lib/**", "lib/server.js", "mcp/**", "mcp/server.js", "srv/**", "srv/server.js"]);
    // A module run with -m, as a package and as one file; an option's value.
    expect(
      setupOf(harness({ tools: "py/tools" }, ["py/tools/"]), server("python", "-m", "tools.main")),
    ).toEqual(["py/tools/**", "tools.py", "tools/**"]);
    expect(
      setupOf(harness({ "tools.py": "py/t.py" }, ["py/t.py"]), server("python", "-m", "tools")),
    ).toEqual(["py/**", "py/t.py", "tools.py", "tools/**"]);
    expect(
      setupOf(harness({ mcp: "srv" }, ["srv/"]), server("run", "--config=mcp/config.json")),
    ).toEqual(["mcp/**", "mcp/config.json", "srv/**", "srv/config.json"]);
  });

  test("a `..` after a link is read collapsed and as the OS opens it", () => {
    const dir = harness({ link: "deep/real" }, ["deep/real/", "deep/server.js", "server.js"]);
    expect(setupOf(dir, server("bun", "link/../server.js"))).toEqual([
      "deep/**",
      "deep/server.js",
      // The link itself: another one there would lead to another file.
      "link",
      "server.js",
    ]);
    // An exam path is joined to the directory, which collapses it.
    expect(setupOf(dir, exam("link/../x.jsonl", "g.yaml"))).toEqual(["g.yaml", "x.jsonl"]);
  });

  test("a file that does not exist yet lands where it would be made", () => {
    // Nothing there at the end of a link, and a link to nothing.
    expect(
      setupOf(harness({ link: "real" }, ["real/"]), exam("link/new/x.jsonl", "g.yaml")),
    ).toEqual(["g.yaml", "link/new/x.jsonl", "real/new/x.jsonl"]);
    expect(
      setupOf(harness({ "exam/g.yaml": "../later/g.yaml" }), exam("x.jsonl", "exam/g.yaml")),
    ).toEqual(["exam/g.yaml", "later/g.yaml", "x.jsonl"]);
    // A link to a link, the first one written as an absolute path.
    const dir = harness({ two: "three" }, ["three/"]);
    symlinkSync(join(dir, "two"), join(dir, "one"));
    expect(setupOf(dir, exam("one/x.jsonl", "g.yaml"))).toEqual([
      "g.yaml",
      "one/x.jsonl",
      "three/x.jsonl",
      "two/x.jsonl",
    ]);
  });

  test("a landing that names nothing new, or nothing inside, adds nothing", () => {
    // A loop of links lands nowhere, and a link may lead outside: the entry as written stays,
    // with each other link on the way.
    expect(
      setupOf(harness({ a: "b", b: "a", out: "../../elsewhere" }), exam("a/x.jsonl", "out/g.yaml")),
    ).toEqual(["a/x.jsonl", "b/x.jsonl", "out/g.yaml"]);
    // A directory that lands on the spec's own directory names all of it, and its file lands.
    expect(setupOf(harness({ mcp: "." }, ["server.js"]), server("node", "mcp/server.js"))).toEqual([
      "**",
      "mcp/**",
      "mcp/server.js",
      "server.js",
    ]);
    // One memory file that is a link to another: both names already ask.
    expect(setupOf(harness({ "CLAUDE.md": "AGENTS.md" }, ["AGENTS.md"]), "")).toBeUndefined();
    // A directory stored in other letters is not a link.
    expect(setupOf(harness({}, ["Eval/x.jsonl"]), exam("eval/x.jsonl", "g.yaml"))).toEqual([
      "eval/x.jsonl",
      "g.yaml",
    ]);
  });

  test("an absolute path inside the directory is carried as the relative path it is, too", () => {
    const dir = harness({ link: "real" }, ["exam/x.jsonl", "mcp/server.js", "real/mcp/server.js"]);
    const dataset = join(dir, "exam", "x.jsonl");
    expect(setupOf(dir, exam(dataset, "g.yaml"))).toEqual(
      [dataset, "exam/x.jsonl", "g.yaml"].sort(),
    );
    const script = join(dir, "mcp", "server.js");
    expect(setupOf(dir, server("node", script))).toEqual(
      [script, "mcp/**", "mcp/server.js"].sort(),
    );
    expect(setupOf(dir, server("run", `--config=${script}`))).toEqual(
      [script, "mcp/**", "mcp/server.js"].sort(),
    );
    // At the top of the directory there is no directory below it to name.
    const top = join(dir, "server.js");
    expect(setupOf(dir, server("node", top))).toEqual([top, "server.js"].sort());
    // Through a link, as the relative path through it is.
    const linked = join(dir, "link", "mcp", "server.js");
    expect(setupOf(dir, server("node", linked))).toEqual(
      [linked, "link/mcp/**", "link/mcp/server.js", "real/mcp/**", "real/mcp/server.js"].sort(),
    );
    // Another directory's files are not this one's, whatever they hold.
    const other = harness({ back: "../steward" }, ["mcp/server.js"]);
    const away = join(other, "mcp", "server.js");
    expect(setupOf(dir, server("node", away))).toEqual([away]);
  });

  test("a link kept inside a directory of the setup is carried where it leads", () => {
    const dir = harness(
      {
        "skills/a": "../elsewhere/a",
        "elsewhere/a/lib": "../../shared",
        "mcp/deep/er/util.js": "../../../lib/util.js",
        "mcp/node_modules/dep": ".store/dep",
        "eval/sentinel-baseline/b.json": "../../baselines/b.json",
        ".crewhaus/skills/s": "../../later",
        ".crewhaus/graders/g": "../../judges/g",
        ".crewhaus/datasets/d/v1.json": "../../../cases/v1.json",
        // Outside: it names no place below the directory.
        "skills/out": "../../away",
      },
      [
        "elsewhere/a/SKILL.md",
        "shared/x.js",
        "lib/util.js",
        "mcp/server.js",
        "mcp/node_modules/.store/dep/i.js",
        "baselines/b.json",
        "judges/g/index.ts",
        "cases/v1.json",
      ],
    );
    expect(setupOf(dir, server("node", "mcp/server.js"))).toEqual([
      "baselines/b.json",
      "cases/v1.json",
      "elsewhere/a/**",
      "judges/g/**",
      "later/**",
      "lib/util.js",
      "mcp/**",
      "mcp/server.js",
      "shared/**",
    ]);
  });

  test("where a link makes a directory of the setup the harness's own, or one above it, every write asks", () => {
    const mcp = server("node", "mcp/server.js");
    /** The links of a harness, its files, its server's block, and the link that makes every write ask. */
    const rows: ReadonlyArray<
      readonly [
        links: Readonly<Record<string, string>>,
        files: readonly string[],
        block: string,
        link: string | undefined,
      ]
    > = [
      [{ skills: "." }, ["foo/SKILL.md"], "", "skills"],
      [{ "skills/all": ".." }, ["foo/SKILL.md"], "", "skills/all"],
      [{ skills: ".." }, [], "", "skills"],
      [{ "skills/all": "../.." }, [], "", "skills/all"],
      [{ ".crewhaus/skills": ".." }, ["foo/SKILL.md"], "", ".crewhaus/skills"],
      [{ ".crewhaus/graders/g": "../.." }, ["index.ts"], "", ".crewhaus/graders/g"],
      [{ ".crewhaus/x": ".." }, [], "", ".crewhaus/x"],
      [{ mcp: "." }, ["server.js"], mcp, "mcp"],
      // Through a second link, which is the one that leads there.
      [{ skills: "here", here: "." }, [], "", "here"],
      [{ "skills/all": "../here", here: "." }, [], "", "here"],
      [{ skills: "kit", "kit/all": ".." }, [], "", "kit/all"],
      [{}, ["server.js"], server("node", "server.js"), undefined],
      [{}, [], server("node", "../server.js"), undefined],
      [{ "mcp/server.js": "../server.js" }, ["server.js"], mcp, undefined],
      [{ ".crewhaus": "." }, ["skills/foo/SKILL.md"], "", undefined],
      [{ "mcp/node_modules/x": "../../pkg/x" }, ["mcp/server.js", "pkg/x/i.js"], mcp, undefined],
      [{ link: "real" }, ["real/", "server.js"], server("node", "link/../server.js"), undefined],
    ];
    /** Whether every write asks, and what the compile says about it. */
    const told = (dir: string, block: string): readonly [boolean, readonly string[]] => {
      const yaml = cli("[write]", `${block}${PREPARE}`);
      const specFile = join(dir, "crewhaus.yaml");
      const setup = setupOf(dir, block);
      return [
        Array.isArray(setup) && setup.includes("**"),
        compile(yaml, { ...opts, specFile })
          .warnings.filter((w) => w.code === "authority-setup-not-followed")
          .map((w) => w.message),
      ];
    };
    for (const [links, files, block, link] of rows) {
      expect([links, block, ...told(harness(links, files), block)]).toEqual([
        links,
        block,
        link !== undefined,
        link !== undefined
          ? [expect.stringContaining(`the link ${JSON.stringify(link)} makes`)]
          : [],
      ]);
    }
    // An absolute path to a script at the top, given through a linked directory above it.
    const dir = harness({}, ["server.js"]);
    const parent = join(dirname(dir), "parent");
    symlinkSync(dirname(dir), parent);
    const script = join(parent, basename(dir), "server.js");
    expect(told(dir, server("node", script))).toEqual([false, []]);
    expect(setupOf(dir, server("node", script))).toContain("server.js");
  }, 20_000); // Compiles eighteen specs.

  test("a link directly in .crewhaus is carried where it leads, the work items' checkouts are not", () => {
    const dir = harness(
      { ".crewhaus/x.json": "../k/x.json", ".crewhaus/workspaces": "../ws", "ws/a": "../other" },
      ["k/x.json", "other/"],
    );
    expect(setupOf(dir, "")).toEqual(["k/x.json"]);
  });

  test("a directory of the setup kept outside: its links that lead back inside are carried", () => {
    const dir = harness({ skills: "../shared" });
    mkdirSync(join(dirname(dir), "shared"));
    symlinkSync(join("..", basename(dir), "drafts"), join(dirname(dir), "shared", "a"));
    expect(setupOf(dir, "")).toEqual(["drafts/**"]);
  });

  test("many links kept inside one directory are named by the directories they lead to", () => {
    const names = Array.from({ length: 70 }, (_, i) => `p${i}`);
    const dir = harness(
      Object.fromEntries(names.map((name) => [`mcp/dep/${name}`, `../../pkgs/${name}/i.js`])),
      ["mcp/server.js", ...names.map((name) => `pkgs/${name}/i.js`)],
    );
    const mcp = server("node", "mcp/server.js");
    // Each file is still named, for a command line that names it.
    expect(setupOf(dir, mcp)).toEqual(
      ["mcp/**", "mcp/server.js", "pkgs/**", ...names.map((name) => `pkgs/${name}/i.js`)].sort(),
    );
    // As many directories as that: every write asks.
    const wide = harness(Object.fromEntries(names.map((name) => [`mcp/${name}`, `../${name}`])), [
      "mcp/server.js",
      ...names.map((name) => `${name}/`),
    ]);
    expect(setupOf(wide, mcp)).toEqual(["**", "mcp/**", "mcp/server.js"]);
  });

  test("a thousand linked files are named; past that, every write asks", () => {
    const names = Array.from({ length: 1_000 }, (_, i) => `f${i}.md`);
    const dir = harness(
      Object.fromEntries(names.map((name) => [`skills/${name}`, `../kit/${name}`])),
      ["kit/"],
    );
    for (const name of names) writeFileSync(join(dir, "kit", name), "x");
    const found = names.map((name) => `kit/${name}`);
    expect(setupOf(dir, "")).toEqual([...found, "kit/**"].sort());
    writeFileSync(join(dir, "kit", "one-more.md"), "x");
    symlinkSync("../kit/one-more.md", join(dir, "skills", "one-more.md"));
    expect(setupOf(dir, "")).toEqual([...found, "**"].sort());
  }, 20_000); // Makes two thousand files.

  test("a path is followed through 40 links, and not through one more", () => {
    const chain = (count: number) =>
      harness(
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `l${i}`,
            i === count - 1 ? "end.jsonl" : `l${i + 1}`,
          ]),
        ),
        ["end.jsonl"],
      );
    const block = exam("l0", "g.yaml");
    expect(setupOf(chain(40), block)).toContain("end.jsonl");
    const over = setupOf(chain(41), block);
    expect(over).not.toContain("end.jsonl");
    // The links are carried all the same.
    expect(over).toContain("l40");
  });

  test("a directory that cannot be read whole: every write asks, and a warning says why", () => {
    const dir = harness({ "skills/a": "../elsewhere" }, ["elsewhere/SKILL.md", "skills/b.md"]);
    const yaml = cli("[write]", PREPARE);
    const specFile = join(dir, "crewhaus.yaml");
    const codes = () =>
      compile(yaml, { ...opts, specFile }).warnings.filter(
        (w) => w.code === "authority-setup-not-followed",
      );
    expect(codes()).toEqual([]);
    const readdir = spyOn(landingFs, "readdir");
    const names = Array.from({ length: MOST_NAMES }, (_, i) => ({
      name: `f${i}`,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    }));
    try {
      for (const read of [
        () => names,
        () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        },
      ]) {
        readdir.mockImplementation(read);
        const p = lowered(yaml, specFile);
        expect(p.decisionPolicy?.["setupFiles"]).toEqual(["**"]);
        expect(p.rules).toContainEqual({ type: "alwaysAsk", pattern: "Write(**)" });
        expect(codes()).toEqual([
          {
            code: "authority-setup-not-followed",
            path: "permissions.authority",
            message: expect.stringContaining("Every tool that writes a file"),
          },
        ]);
      }
    } finally {
      readdir.mockRestore();
    }
  }, 20_000); // Compiles a spec three times.

  test("following links takes a bounded amount of work, however many paths the spec names", () => {
    // Each link's text goes down and up again many times before it names the next link.
    const detour = "d/../".repeat(150);
    const links = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        `l${i}`,
        i === 39 ? "end/server.js" : `${detour}l${i + 1}`,
      ]),
    );
    const dir = harness(links, ["d/", "end/server.js"]);
    const reads = (count: number): { readonly calls: number; readonly files: unknown } => {
      const spies = [
        spyOn(landingFs, "lstat"),
        spyOn(landingFs, "readlink"),
        spyOn(landingFs, "realpath"),
        spyOn(landingFs, "readdir"),
      ];
      try {
        const args = Array.from({ length: count }, (_, i) => `${"./".repeat(i)}l0`);
        const files = setupOf(dir, server("node", ...args.map((arg) => `${arg}.js`), ...args));
        return { calls: spies.reduce((n, spy) => n + spy.mock.calls.length, 0), files };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    const few = reads(2);
    expect(few.files).toContain("end/server.js");
    expect(few.files).not.toContain("**");
    const many = reads(200);
    expect(many.files).toContain("**");
    expect(few.calls).toBeLessThan(400);
    expect(many.calls).toBeLessThan(400);
  }, 20_000); // Lowers a spec with 400 arguments.

  /** The characters that finding the setup of a spec reads in strings and looks up in sets. */
  function charactersRead(run: () => void): number {
    let read = 0;
    const spies: Array<{ mockRestore(): void }> = [];
    const text = String.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ["replace", "slice", "lastIndexOf", "split"]) {
      const real = text[name] as (...args: unknown[]) => unknown;
      text[name] = function (this: string, ...args: unknown[]) {
        const answer = real.apply(this, args);
        read += name === "slice" ? (answer as string).length : this.length;
        return answer;
      };
      spies.push({
        mockRestore: () => {
          text[name] = real;
        },
      });
    }
    const has = Set.prototype.has;
    Set.prototype.has = function (this: Set<unknown>, value: unknown) {
      if (typeof value === "string") read += value.length;
      return has.call(this, value);
    };
    try {
      run();
    } finally {
      Set.prototype.has = has;
      for (const spy of spies) spy.mockRestore();
    }
    return read;
  }

  test("a path of many names is read a fixed number of times, not once for each name", () => {
    const dir = harness({ link: "real" }, ["real/"]);
    const reads = (names: number, ...args: string[]) => {
      const long = "a/".repeat(names);
      const block = [
        exam(`${dir}/${long}x.jsonl`, `link/${long}g.yaml`),
        server("node", `${dir}/${long}server.js`, `link/${long}server.js`, ...args),
      ].join("");
      const spec = parseSpec(cli("[write]", `${block}${PREPARE}`));
      return charactersRead(() => {
        lower(spec, { ...opts, specFile: join(dir, "crewhaus.yaml") });
      });
    };
    const some = reads(4_000);
    expect(some).toBeGreaterThan(8_000);
    // Four paths of 8,000 characters, each read some ten times.
    expect(some).toBeLessThan(2_000_000);
    // Twice the names, about twice the characters.
    expect(reads(8_000)).toBeLessThan(3 * some);
    // A run of separators is one.
    expect(reads(4_000, `m${"/".repeat(100_000)}s.js`)).toBeLessThan(some + 100 * 100_000);
  }, 20_000); // Lowers a spec with paths of thousands of names.

  test("the names a path has below a link count each time the path passes one", () => {
    // Forty links, and below them as many names as an OS path has room for.
    const links = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`l${i}`, i === 39 ? "end" : `l${i + 1}`]),
    );
    const dir = harness(links, ["end/"]);
    const below = "a/".repeat(450);
    const args = Array.from({ length: 50 }, (_, i) => `l0/${below}${i}.js`);
    const spec = parseSpec(cli("[write]", `${server("node", ...args)}${PREPARE}`));
    let files: unknown;
    const read = charactersRead(() => {
      const ir = lower(spec, { ...opts, specFile: join(dir, "crewhaus.yaml") });
      files = (ir as unknown as { permissions: Permissions }).permissions.decisionPolicy?.[
        "setupFiles"
      ];
    });
    expect(files).toContain("**");
    expect(read).toBeLessThan(200_000_000);
  }, 20_000); // Lowers a spec with fifty long arguments.

  test("a place whose path is longer than the OS reads is not carried", () => {
    const dir = harness({ link: "real" }, ["real/"]);
    const ofLength = (bytes: number) => {
      const names = "abcdefghi/".repeat(Math.ceil(bytes / 10));
      return `${names.slice(0, bytes - 2).replace(/\/$/, "j")}/x`;
    };
    // `real/` and `link/` are as long as each other, and so are the two paths.
    const fits = ofLength(PATH_BYTES - 5);
    const over = ofLength(PATH_BYTES - 4);
    expect(setupOf(dir, exam(`link/${fits}`, "g.yaml"))).toEqual(
      ["g.yaml", `link/${fits}`, `real/${fits}`].sort(),
    );
    expect(setupOf(dir, exam(`link/${over}`, "g.yaml"))).toEqual(["g.yaml", `link/${over}`].sort());
    // Nor is it a name that could not be read, for a server's directory either.
    expect(setupOf(dir, server("node", `link/${over}/s.js`))).not.toContain("**");
  });

  test("at the longest path the OS reads, a name that is not there is one that could not be read", () => {
    if (process.platform === "win32") return; // no directory that deep there
    const dir = harness();
    // Up to a last name of at most 200 bytes, shorter than the longest one a directory holds.
    let deep = "deep";
    const left = () => PATH_BYTES - Buffer.byteLength(join(dir, deep)) - 1;
    while (left() > 200) deep = join(deep, "d".repeat(Math.min(200, left() - 100)));
    mkdirSync(join(dir, deep), { recursive: true });
    const missingAt = (bytes: number) => {
      const entry = `${deep}/${"n".repeat(left() - (PATH_BYTES - bytes))}`;
      expect(Buffer.byteLength(join(dir, entry))).toBe(bytes);
      return setupOf(dir, exam(entry, "g.yaml"));
    };
    expect(missingAt(PATH_BYTES - 1)).not.toContain("**");
    expect(missingAt(PATH_BYTES)).toContain("**");
  });

  test("a name that cannot be read: the entry as written, the places found, and every write", () => {
    const dir = harness({ link: "real", mcp: "srv" }, ["real/", "srv/server.js"]);
    const files = `${exam("link/x.jsonl", "g.yaml")}${server("node", "mcp/server.js")}`;
    const found = ["g.yaml", "link/x.jsonl", "mcp/**", "mcp/server.js", "srv/**", "srv/server.js"];
    expect(setupOf(dir, files)).toEqual([...found, "real/x.jsonl"].sort());
    const real = { ...landingFs };
    const refused = (code: string, name: string) => (at: string) => {
      if (basename(at) === name) throw Object.assign(new Error("refused"), { code });
    };
    for (const [read, name] of [
      ["lstat", "link"],
      ["readlink", "link"],
      ["realpath", "real"],
    ] as const) {
      const spyWith = (code: string) => {
        const refuse = refused(code, name);
        const stand = (at: string): never => {
          refuse(at);
          return real[read](at) as never;
        };
        return spyOn(landingFs, read).mockImplementation(stand);
      };
      const denied = spyWith("EACCES");
      try {
        expect([read, setupOf(dir, files)]).toEqual([read, ["**", ...found].sort()]);
      } finally {
        denied.mockRestore();
      }
      // Nothing there, or a circle of links: no program opens it, so nothing is left unread.
      for (const code of ["ENOENT", "ELOOP"]) {
        const gone = spyWith(code);
        try {
          expect([read, code, setupOf(dir, files)]).toEqual([
            read,
            code,
            expect.not.arrayContaining(["**"]),
          ]);
        } finally {
          gone.mockRestore();
        }
      }
    }
    // The spec's own directory.
    const denied = spyOn(landingFs, "realpath").mockImplementation((at) => {
      throw Object.assign(new Error(`refused ${at}`), { code: "EACCES" });
    });
    try {
      expect(setupOf(dir, "")).toEqual(["**"]);
    } finally {
      denied.mockRestore();
    }
  });

  test("a word no file can have as its name is no file that could not be read", () => {
    const dir = harness({}, ["mcp/server.js"]);
    const script = `cd mcp && ${"x".repeat(400)}/run`;
    expect(setupOf(dir, server("sh", "-c", script))).not.toContain("**");
  });

  test("a link of the setup that leads into a work item's checkout is carried there", () => {
    const item = ".crewhaus/workspaces/app/wt/item";
    const dir = harness({ "skills/x": `../${item}/kit`, "skills/y.md": `../${item}/y.md` }, [
      `${item}/kit/SKILL.md`,
      `${item}/y.md`,
    ]);
    expect(setupOf(dir, "")).toEqual([`${item}/kit/**`, `${item}/y.md`]);
    // Many of them stand for that checkout, and for no other.
    const names = Array.from({ length: 70 }, (_, i) => `s${i}`);
    const many = harness(
      Object.fromEntries(names.map((name) => [`skills/${name}`, `../${item}/${name}`])),
      names.map((name) => `${item}/${name}/`),
    );
    expect(setupOf(many, "")).toEqual([`${item}/**`]);
  });

  test("a landing is written as the one file it names, its wildcards escaped", () => {
    if (process.platform === "win32") return; // no such file name there
    const dir = harness({ "exam/g.yaml": "../real/a*b?.yaml" }, ["real/a*b?.yaml"]);
    expect(setupOf(dir, exam("x.jsonl", "exam/g.yaml"))).toEqual([
      "exam/g.yaml",
      "real/a\\*b\\?.yaml",
      "x.jsonl",
    ]);
  });

  test("a spec directory reached through a link gives the rules of its real path", () => {
    const dir = harness({ eval: "data/eval", mcp: "srv" }, ["data/eval/", "srv/server.js"]);
    const alias = join(dirname(dir), "alias");
    symlinkSync(dir, alias);
    const yaml = cli("[write]", `${server("node", "mcp/server.js")}${PREPARE}`);
    const real = lowered(yaml, join(dir, "agent.yaml"));
    expect(real.decisionPolicy?.["setupFiles"]).toContain("data/eval/graders.yaml");
    expect(lowered(yaml, join(alias, "agent.yaml"))).toEqual(real);
    // An absolute path through that other name is carried under the directory's own.
    expect(setupOf(dir, exam(join(alias, "exam", "x.jsonl"), "g.yaml"))).toContain("exam/x.jsonl");
  });

  test("the spec, the memory files, the skills and the eval inputs are carried where they land", () => {
    const dir = harness(
      {
        "crewhaus.yaml": "agent-v2.yaml",
        eval: "data/eval",
        "AGENTS.md": "docs/MEM.md",
        skills: "kit/skills",
        "agent.yaml": "v2/agent.yaml",
        // Its own directory of work items' checkouts is not the setup; what a run loads is.
        ".crewhaus": "state",
      },
      ["agent-v2.yaml", "data/eval/", "docs/MEM.md", "kit/skills/", "v2/agent.yaml", "state/"],
    );
    const yaml = cli("[write, removePath]", PREPARE);
    const landed = [
      "agent-v2.yaml",
      "data/eval/dataset.jsonl",
      "data/eval/graders.yaml",
      "data/eval/sentinel-baseline/**",
      "data/eval/sentinel.jsonl",
      "docs/MEM.md",
      "kit/skills/**",
      "state/commands/**",
      "state/datasets/**",
      "state/graders/**",
      "state/skills/**",
      "state/sub-agents/**",
    ];
    const p = lowered(yaml, join(dir, "crewhaus.yaml"));
    expect(p.decisionPolicy?.["setupFiles"]).toEqual(landed);
    expect(lowered(yaml, join(dir, "agent.yaml")).decisionPolicy?.["setupFiles"]).toEqual(
      [...landed, "agent.yaml", "v2/agent.yaml"].sort(),
    );
    for (const file of landed) {
      for (const tool of ["Write", "RemovePath"]) {
        const pattern = `${tool}(${file})`;
        expect(p.rules).toContainEqual({ type: "alwaysAsk", pattern });
        const policy = p.decisionPolicy as unknown as Parameters<typeof generatedRuleClass>[1];
        expect([pattern, generatedRuleClass(pattern, policy)]).toEqual([pattern, "govern"]);
      }
    }
    // The one setup name whose landing is left out is still spelled as it is there.
    expect(HARNESS_SETUP_ROOT_PATHS).toContain(".crewhaus/**");
  });

  test("with no link, an absolute crewhaus.yaml compiles to the bytes of no spec file", () => {
    const dir = harness({}, [
      "exam/graders.yaml",
      "mcp/server.js",
      "mcp/lib/util.js",
      "skills/a/SKILL.md",
      ".crewhaus/skills/b/SKILL.md",
      "AGENTS.md",
    ]);
    const yaml = cli(
      "[read, write, edit]",
      `${exam("exam/x.jsonl", "exam/graders.yaml")}${server("node", "mcp/server.js")}${PREPARE}`,
    );
    const filesOf = (extra: { readonly specFile?: string }) =>
      compile(yaml, { ...opts, ...extra }).files.map((f) => [f.path, f.content]);
    expect(filesOf({ specFile: join(dir, "crewhaus.yaml") })).toEqual(filesOf({}));
  }, 20_000); // Compiles a spec twice.

  test("no agreement, a relative spec file or none: the same bytes, and no file is read", () => {
    const dir = harness({ link: "real", eval: "data/eval" }, ["real/", "data/eval/"]);
    const files = exam("link/x.jsonl", "link/g.yaml");
    const spies = [
      spyOn(landingFs, "lstat"),
      spyOn(landingFs, "readlink"),
      spyOn(landingFs, "realpath"),
      spyOn(landingFs, "readdir"),
    ];
    const calls = () => spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
    try {
      const compiled = (yaml: string, specFile?: string) =>
        compile(yaml, { ...opts, ...(specFile !== undefined ? { specFile } : {}) }).files.map(
          (f) => [f.path, f.content],
        );
      const bare = cli("[write]", files);
      expect(compiled(bare, join(dir, "crewhaus.yaml"))).toEqual(compiled(bare));
      const agreed = cli("[write]", `${files}${PREPARE}`);
      expect(compiled(agreed, "crewhaus.yaml")).toEqual(compiled(agreed));
      expect(compiled(agreed, join("dir", "crewhaus.yaml"))).toEqual(compiled(agreed));
      expect(calls()).toBe(0);
      // The same spec, read from where it is: the reads happen, and the bytes say so.
      expect(compiled(agreed, join(dir, "crewhaus.yaml"))).not.toEqual(compiled(agreed));
      expect(calls()).toBeGreaterThan(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }, 20_000); // Compiles a spec eight times.
});
