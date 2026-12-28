/**
 * `@crewhaus/permission-engine/authority` (#514, #517): every tool's class, the presets, the
 * rules an agreement writes, the preview and its conflicts, and the codegen twin.
 */
import { describe, expect, test } from "bun:test";
import { DECISION_ACTION_CLASSES } from "@crewhaus/control-contract";
import {
  BUILTIN_TOOLS,
  ACTION_CLASSES as CATEGORY_CLASSES,
  DISPLAY_CONTROL_SOURCE,
} from "@crewhaus/tool-categories";
import { SHELL_PROGRAMS, WRAPPER_PROGRAMS } from "@crewhaus/tool-permission-matcher";
import { derivedActionClass } from "@crewhaus/tool-registry-manifest";
import { NON_CLI_TOOL_FLAGS, TOOL_FLAGS } from "@crewhaus/tool-registry-manifest/flags";
import {
  BUILTIN_DEFAULT_RULES,
  DISPLAY_CONTROL_RE,
  type PermissionMode,
  type PermissionRule,
  type RuleSet,
  type ToolCallContext,
  emptyRuleSet,
  evaluate,
  evaluateWithReason,
} from "../index";
import {
  ACTION_CLASSES,
  type AuthorityBlock,
  COMMAND_SETUP_PATTERNS,
  type CarriedTools,
  HARNESS_SETUP_PATHS,
  HARNESS_SETUP_ROOT_PATHS,
  HARNESS_SETUP_TEXT,
  NO_AGREEMENT_ROW,
  PRESETS,
  SHIP_COMMANDS,
  WHOLE_DIRECTORY_NOTE,
  WORK_ITEM_CHECKOUTS,
  actionClassOf,
  agreementOfRecord,
  authorityView,
  commandWrapperOf,
  conflictsWith,
  decisionPolicyLiteral,
  decisionText,
  expandAuthority,
  flagsOf,
  generatedRuleClass,
  levelFor,
  mcpServerFiles,
  mcpServerPaths,
  previewAuthority,
  renderDecisionPolicyField,
  resolveActionClass,
  setupFilePath,
  shipCommandFamilyOf,
  wholeDirectoryNote,
} from "./index";
import { commandSetupPatterns, touchesHarnessSetup } from "./setup-paths";

describe("every tool has a class", () => {
  test("from its flags: read-only researches, internal drafts, external publishes", () => {
    expect(actionClassOf({ readOnly: true })).toBe("research");
    expect(actionClassOf({ readOnly: true, scope: "external" })).toBe("research");
    expect(actionClassOf({ readOnly: false, scope: "internal" })).toBe("draft");
    expect(actionClassOf({ readOnly: false })).toBe("draft");
    expect(actionClassOf({ readOnly: false, scope: "external" })).toBe("publish");
    // An explicit class wins over the flags.
    expect(actionClassOf({ readOnly: true, actionClass: "govern" })).toBe("govern");
  });

  test("the class lists agree: tool-categories, control-contract and this module", () => {
    expect([...ACTION_CLASSES]).toEqual([...CATEGORY_CLASSES]);
    expect([...DECISION_ACTION_CLASSES]).toEqual([...CATEGORY_CLASSES]);
  });

  test("every generated row has a class: its builtin row's, else the classifier's", () => {
    const rows = Object.values(TOOL_FLAGS);
    expect(rows.length).toBeGreaterThan(500);
    const rowsByKey = BUILTIN_TOOLS as Readonly<Record<string, { actionClass?: string }>>;
    let explicit = 0;
    for (const row of rows) {
      const own = rowsByKey[row.key]?.actionClass;
      if (own !== undefined) explicit += 1;
      const expected =
        own ??
        actionClassOf({ readOnly: row.readOnly, ...(row.scope ? { scope: row.scope } : {}) });
      expect(`${row.key} ${row.actionClass}`).toBe(`${row.key} ${expected}`);
      if (own === undefined) expect(derivedActionClass(row)).toBe(row.actionClass);
    }
    expect(explicit).toBeGreaterThan(5);
  });

  test("a placement wins, then an MCP server's pattern, then the row, then the flags", () => {
    const policy = { classOf: { Read: "draft", "mcp__notes__*": "research" } } as const;
    expect(resolveActionClass("Read", { readOnly: true }, policy)).toBe("draft");
    expect(resolveActionClass("mcp__notes__search", { readOnly: false }, policy)).toBe("research");
    expect(resolveActionClass("mcp__other__x", { readOnly: false }, policy)).toBe("publish");
    expect(resolveActionClass("DeployRollback", { readOnly: false })).toBe("ship");
    expect(resolveActionClass("SpecPatchApply", { readOnly: false })).toBe("govern");
    expect(resolveActionClass("Grep", { readOnly: true })).toBe("research");
  });
});

describe("the presets", () => {
  test("never let ship run on its own or govern be anyone's but the owner's", () => {
    for (const [name, preset] of Object.entries(PRESETS)) {
      expect([name, preset.classes.ship, preset.classes.govern]).toEqual([name, "ask", "owner"]);
    }
    expect(PRESETS.prepare.describe).toContain("on this computer");
    expect(PRESETS.prepare.describe).toContain("only to the places this agreement names");
  });

  test("an agreement cannot raise ship or govern either", () => {
    const expanded = expandAuthority(
      { preset: "operate", classes: { ship: { policy: "ask" } } } as never,
      { tools: ["deployRollback", "specPatchApply"] },
    );
    expect(expanded.policy.classPolicy).toMatchObject({ ship: "ask", govern: "owner" });
    expect(expanded.rules.map((r) => `${r.type} ${r.pattern}`)).toEqual([
      "alwaysAsk DeployRollback",
      "alwaysAsk SpecPatchApply",
    ]);
    expect(expanded.policy.raises).toEqual({ ship: "maintainer", govern: "owner" });
  });

  test("rules are written only for the tools a spec carries", () => {
    expect(expandAuthority({ preset: "operate" }, { tools: [] }).rules).toEqual([]);
  });
});

describe("the decision levels", () => {
  test("a class's own level wins, field by field", () => {
    const policy = {
      deadlineMs: 1000,
      ifUnanswered: "deny" as const,
      perClass: { ship: { deadlineMs: 500 } },
    };
    expect(levelFor(policy, "ship")).toEqual({ deadlineMs: 500, ifUnanswered: "deny" });
    expect(levelFor(policy, "draft")).toEqual({ deadlineMs: 1000, ifUnanswered: "deny" });
  });

  test("in words, from closed templates", () => {
    expect(decisionText({ deadlineMs: 86_400_000, ifUnanswered: "continue-independent" })).toBe(
      "Decide within 1 day. If no one does: skip it and keep working.",
    );
    expect(decisionText({ deadlineMs: 3_600_000 })).toBe(
      "Decide within 1 hour. If no one does: it keeps waiting.",
    );
    expect(decisionText({})).toBe("No deadline: it waits for a person.");
  });
});

describe("the codegen twin", () => {
  const permissions = {
    mode: "default",
    rules: [],
    decisionPolicy: {
      classOf: { DeployRollback: "ship" },
      raises: { ship: "maintainer", govern: "owner" },
      classPolicy: { ship: "ask", govern: "owner" },
      allow: ["Read(**)"],
      ask: ["DeployRollback"],
      deadlineMs: 60_000,
      ifUnanswered: "deny",
    },
  };

  test("prints nothing without the keys", () => {
    expect(
      renderDecisionPolicyField({ permissions: { mode: "default", rules: [] } } as never),
    ).toBe("");
    expect(renderDecisionPolicyField({} as never)).toBe("");
  });

  test("prints a JSON literal that reads back as the policy, with the revision", () => {
    const field = renderDecisionPolicyField({ permissions } as never);
    expect(field.startsWith(", policy: {")).toBe(true);
    const literal = JSON.parse(field.slice(", policy: ".length));
    expect(literal).toEqual(decisionPolicyLiteral({ permissions } as never));
    expect(literal).toMatchObject({
      classOf: { DeployRollback: "ship" },
      allow: ["Read(**)"],
      deadlineMs: 60_000,
      ifUnanswered: "deny",
    });
    expect(literal.revision).toMatch(/^sha256:/);
  });
});

describe("the preview", () => {
  const yaml = (pattern: string, type: PermissionRule["type"] = "alwaysAllow", source = "yaml") =>
    ({ type, pattern, source }) as PermissionRule;

  test("names which rule outranks which", () => {
    const preview = previewAuthority(
      {
        preset: "prepare",
        classes: { draft: { commands: ["bun test"], checks_on: "this-computer" } },
      },
      { tools: ["bash", "read"] },
      [yaml("Bash(bun test *)", "alwaysDeny"), yaml("Read(**)", "alwaysAsk", "builtin")],
    );
    const bun = preview.rows.find((r) => r.rule.pattern === "Bash(bun test *)");
    expect(bun?.overriddenBy).toEqual(["alwaysDeny Bash(bun test *) (yaml)"]);
    const read = preview.rows.find((r) => r.rule.pattern === "Read(**)");
    expect(read?.overrides).toEqual(["alwaysAsk Read(**)"]);
    expect(preview.rows.every((r) => r.source === "agreement")).toBe(true);
  });

  test("a settings allow that outranks an agreement ask is one conflict per class", () => {
    const writes = expandAuthority({ preset: "observe" }, { tools: ["write"] });
    expect(
      conflictsWith([yaml("Write", "alwaysAllow", "settings")], writes.rules).map(
        (c) => `${c.setting.pattern} > ${c.agreement.pattern}`,
      ),
    ).toEqual(["Write > Write"]);
    // A settings allow of Bash outranks the ship commands' asks and the ask for the rest (Bash publishes).
    const bash = expandAuthority({ preset: "observe" }, { tools: ["bash"] });
    const conflicts = conflictsWith([yaml("Bash", "alwaysAllow", "settings")], bash.rules);
    expect(conflicts.map((c) => `${c.agreement.class} ${c.agreement.pattern}`)).toEqual([
      "ship Bash(gh pr merge)",
      "publish Bash",
    ]);
    expect(conflictsWith([yaml("Read", "alwaysAllow", "settings")], bash.rules)).toEqual([]);
    expect(conflictsWith([yaml("Bash", "alwaysDeny", "settings")], bash.rules)).toEqual([]);
  });

  test("a settings allow scoped by a pattern is a conflict when it covers a protected path", () => {
    const { rules } = expandAuthority(
      { preset: "prepare" },
      {
        tools: ["write"],
        mcpServerFiles: ["mcp/**", "mcp/server.js"],
        setupFiles: ["exam/graders.yaml", "exam/a\\*b.yaml", "/work/h/abs/x.jsonl"],
      },
    );
    const against = (pattern: string, cwd?: string) =>
      conflictsWith([yaml(pattern, "alwaysAllow", "settings")], rules, cwd).map(
        (c) => c.agreement.class,
      );
    for (const pattern of [
      "Write(exam/**)",
      "Write(eval/**)",
      "Write(**)",
      "Write(mcp/*.js)",
      "Write(*.yaml)",
      "Write(.crewhaus/**)",
      "Write(exam/a*b.yaml)",
      "Write(./exam/**)",
      "Write(.//exam/**)",
      "W*(exam/**)",
      "*(./exam/**)",
    ]) {
      expect([pattern, against(pattern)]).toEqual([pattern, ["govern"]]);
    }
    // An absolute setting is read against the harness's directory, and a carried absolute path.
    expect(against("Write(/work/h/exam/**)", "/work/h")).toEqual(["govern"]);
    expect(against("Write(/work/h/abs/**)", "/work/h")).toEqual(["govern"]);
    for (const pattern of ["Write(src/**)", "Write(examples/**)", "Edit(exam/**)", "Read(**)"]) {
      expect([pattern, against(pattern)]).toEqual([pattern, []]);
    }
    expect(against("Write(/elsewhere/exam/**)", "/work/h")).toEqual([]);
  });

  test("a settings allow whose tool name is a pattern is a conflict with each ask it decides", () => {
    const carried: CarriedTools = {
      tools: ["write", "webFetch", "bash"],
      mcpServers: ["notes"],
      setupFiles: ["exam/graders.yaml"],
    };
    const block: AuthorityBlock = {
      preset: "prepare",
      classes: { research: { sources: ["src/**"] } },
    };
    const { rules } = expandAuthority(block, carried);
    const preview = (pattern: string) =>
      previewAuthority(block, carried, [yaml(pattern, "alwaysAllow", "settings")]);
    for (const [pattern, asks] of [
      ["*", ["Write(**/crewhaus.yaml)", "WebFetch", "Bash", "mcp__notes__*"]],
      ["W*", ["Write(**/crewhaus.yaml)", "WebFetch"]],
      ["W*(**)", ["Write(**/crewhaus.yaml)", "WebFetch"]],
      ["Wri?e", ["Write(**/crewhaus.yaml)"]],
      ["mcp__*", ["mcp__notes__*"]],
      ["mcp__*__send", ["mcp__notes__*"]],
      ["mcp__notes__send", ["mcp__notes__*"]],
    ] as const) {
      const { rows, conflicts } = preview(pattern);
      const marked = rows.filter((r) => r.overriddenBy !== undefined).map((r) => r.rule.pattern);
      for (const ask of asks) {
        expect([pattern, ask, rules.map((r) => r.pattern).includes(ask)]).toEqual([
          pattern,
          ask,
          true,
        ]);
        expect([pattern, ask, marked.includes(ask)]).toEqual([pattern, ask, true]);
      }
      expect(conflicts.length).toBeGreaterThan(0);
    }
    // The gate reads the setting first, as the conflict says.
    const call = callOf("Write", { path: "exam/graders.yaml", content: "x" });
    for (const pattern of ["*", "W*"]) {
      const layered = ruleSetOf(block, carried);
      expect(decide(layered, call)).toBe("ask");
      const settings = [yaml(pattern, "alwaysAllow", "settings")];
      expect([pattern, decide({ ...layered, settings }, call)]).toEqual([pattern, "allow"]);
    }
    for (const pattern of ["X*", "mcp__other__*", "R*", "W*(src/x.ts)x"]) {
      expect([pattern, preview(pattern).conflicts]).toEqual([pattern, []]);
    }
  });

  test("a settings allow that covers any one file of a protected directory is a conflict", () => {
    const { rules } = expandAuthority(
      { preset: "prepare" },
      { tools: ["write"], setupFiles: ["exam/g.yaml", "kit/skills/**"] },
    );
    const settings = (pattern: string) => [yaml(pattern, "alwaysAllow", "settings")];
    const answer = (path: string, pattern: string) =>
      evaluate(
        {
          toolName: "Write",
          input: { path, content: "x" },
          operativeValues: [{ kind: "path", canonical: [path, `/work/h/${path}`] }],
          readOnly: false,
          destructive: true,
        },
        "default",
        {
          ...emptyRuleSet,
          settings: settings(pattern),
          yaml: rules.map((r) => yaml(r.pattern, r.type)),
        },
      );
    for (const [pattern, path] of [
      ["Write(**/SKILL.md)", "skills/a/SKILL.md"],
      ["Write(kit/*/SKILL.md)", "kit/skills/SKILL.md"],
      ["Write(kit/**/*.md)", "kit/skills/a/b.md"],
      ["Write(/work/h/kit/*/a?.md)", "kit/skills/ab.md"],
    ] as const) {
      expect([pattern, answer(path, pattern)]).toEqual([pattern, "allow"]);
      expect([
        pattern,
        conflictsWith(settings(pattern), rules, "/work/h").map((c) => c.agreement.class),
      ]).toEqual([pattern, ["govern"]]);
    }
    for (const pattern of [
      "Write(src/**)",
      "Write(kit/*.md)",
      "Write(skillset/**)",
      "Write(/kit/**)",
    ]) {
      expect([pattern, conflictsWith(settings(pattern), rules, "/work/h")]).toEqual([pattern, []]);
    }
  });

  test("a carried ** asks before every write by path, says why, and names no command line", () => {
    const { rules, policy, notes } = expandAuthority(
      {
        preset: "prepare",
        classes: { draft: { policy: "auto", commands: ["bun test"], checks_on: "this-computer" } },
      },
      { tools: ["write", "bash"], setupFiles: ["**"] },
    );
    const patterns = rules.map((r) => `${r.type} ${r.pattern}`);
    expect(patterns).toContain("alwaysAsk Write(**)");
    expect(patterns.indexOf("alwaysAsk Write(**)")).toBeLessThan(
      patterns.indexOf(`alwaysAllow Write(${WORK_ITEM_CHECKOUTS})`),
    );
    expect(notes).toContain(WHOLE_DIRECTORY_NOTE);
    // A link that is the reason is named, by its own path.
    const linked = expandAuthority(
      { preset: "prepare" },
      { tools: ["write"], setupFiles: ["**"], wholeDirectoryLink: "skills/all" },
    ).notes;
    expect(linked).toEqual([wholeDirectoryNote("skills/all")]);
    expect(linked[0]).toContain('the link "skills/all" makes');
    expect(policy.setupFiles).toEqual(["**"]);
    expect(commandSetupPatterns(["**"])).toEqual(commandSetupPatterns());
    expect(expandAuthority({ preset: "prepare" }, { tools: ["write"] }).notes).toEqual([]);
    // The active agreement's draft row says the same.
    const limits = (of: typeof policy) =>
      authorityView(of).rows.find((r) => r.class === "draft")?.limits ?? [];
    expect(limits(policy)).toContain(WHOLE_DIRECTORY_NOTE);
    expect(limits(policy)).not.toContain("Writes in the workspace on its own");
    const named = limits({ ...policy, setupFiles: ["exam/**"] });
    expect(named).toContain("Writes in the workspace on its own");
    expect(named).not.toContain(WHOLE_DIRECTORY_NOTE);
  });

  test("the command patterns of many carried files take one look at each file", () => {
    const files = Array.from({ length: 600 }, (_, i) => `kit/f${i}.md`);
    const policy = { classOf: {}, setupFiles: [...files, "kit/f1.md", "kit/**", "**"] };
    const includes = Array.prototype.includes;
    let looked = 0;
    Array.prototype.includes = function (this: unknown[], ...args) {
      looked += this.length;
      return includes.apply(this, args);
    };
    try {
      const patterns = commandSetupPatterns(policy.setupFiles);
      expect(patterns).toEqual([...COMMAND_SETUP_PATTERNS, ...files.map((f) => `**${f}**`)]);
      for (const pattern of [patterns[0], patterns.at(-1)] as string[]) {
        expect(generatedRuleClass(`Bash(${pattern})`, policy)).toBe("govern");
      }
    } finally {
      Array.prototype.includes = includes;
    }
    expect(looked).toBeLessThan(5 * files.length);
    // A directory, or every path, names no file for a command line.
    for (const arg of ["**kit/****", "******", "kit/f1.md", "**kit/f600.md**"]) {
      expect([arg, generatedRuleClass(`Bash(${arg})`, policy)]).not.toEqual([arg, "govern"]);
    }
  });

  test("a row names the allow that covers it, as the conflict does", () => {
    const preview = previewAuthority(
      { preset: "prepare" },
      { tools: ["write"], setupFiles: ["exam/graders.yaml"] },
      [yaml("Write(exam/**)", "alwaysAllow", "settings"), yaml("Write(src/**)")],
    );
    const row = (pattern: string) => preview.rows.find((r) => r.rule.pattern === pattern);
    expect(row("Write(exam/graders.yaml)")?.overriddenBy).toEqual([
      "alwaysAllow Write(exam/**) (settings)",
    ]);
    expect(row("Write(skills/**)")).not.toHaveProperty("overriddenBy");
    expect(preview.conflicts.map((c) => c.agreement.pattern)).toEqual(["Write(exam/graders.yaml)"]);
  });
});

describe("a deployment record's agreement", () => {
  test("reads back, tolerant of a field of the wrong shape", () => {
    expect(agreementOfRecord({ id: "dep_1", policyRevision: "sha256:x" })).toBeUndefined();
    const read = agreementOfRecord({
      id: "dep_1",
      policyRevision: "sha256:x",
      decisionPolicy: { classOf: [], raises: { ship: "owner" }, allow: ["Read", 3], ask: "x" },
    });
    expect(read).toMatchObject({
      deploymentId: "dep_1",
      policyRevision: "sha256:x",
      policy: { classOf: {}, raises: { ship: "owner" }, allow: ["Read"], ask: [] },
    });
  });
});

describe("ship and govern are a floor", () => {
  test("no placement lowers a builtin ship or govern tool, in the rules or at the park", () => {
    const expanded = expandAuthority(
      { preset: "operate", tools: { DeployRollback: "draft", SpecPatchApply: "research" } },
      { tools: ["deployRollback", "specPatchApply"] },
    );
    expect(expanded.rules.filter((r) => r.type === "alwaysAllow")).toEqual([]);
    expect(expanded.rules.map((r) => `${r.type} ${r.pattern}`)).toEqual([
      "alwaysAsk DeployRollback",
      "alwaysAsk SpecPatchApply",
    ]);
    expect(expanded.policy.classOf).toEqual({ DeployRollback: "ship", SpecPatchApply: "govern" });
    const literal = { classOf: { DeployRollback: "draft", SpecPatchApply: "research" } } as const;
    expect(resolveActionClass("DeployRollback", { readOnly: false }, literal)).toBe("ship");
    expect(resolveActionClass("SpecPatchApply", { readOnly: false }, literal)).toBe("govern");
  });

  test("the command families that merge, push, release or publish, under any spelling of the prefix", () => {
    const covered: Array<[string, string]> = [
      ["git", "git push"],
      ["git push", "git push"],
      ["git push origin", "git push"],
      ["/usr/bin/git push", "git push"],
      ["git -C .", "git with an option before its command"],
      ["gh", "gh pr merge"],
      ["gh pr", "gh pr merge"],
      ["gh pr merge", "gh pr merge"],
      ["gh release", "gh release"],
      ["gh api", "gh api"],
      ["npm --registry x", "npm with an option before its command"],
      ["bun", "bun publish"],
      ["yarn npm", "yarn npm publish"],
      ["crewhaus deploy promote", "crewhaus deploy"],
      ["crewhaus work", "crewhaus work merge"],
      ["crewhaus work merge", "crewhaus work merge"],
      ["crewhaus work revert wi_1", "crewhaus work revert"],
    ];
    for (const [prefix, family] of covered) {
      expect([prefix, shipCommandFamilyOf(prefix)]).toEqual([prefix, family]);
    }
    for (const prefix of [
      "git status",
      "gh pr create",
      "gh issue",
      "crewhaus work list",
      "crewhaus work publish",
      "bun test",
      "npm run",
      "make",
    ]) {
      expect([prefix, shipCommandFamilyOf(prefix)]).toEqual([prefix, undefined]);
    }
  });

  test("a person's merge and revert from the command line always ask, whatever a draft prefix lists", () => {
    const expanded = expandAuthority(
      {
        preset: "operate",
        classes: {
          draft: {
            policy: "auto",
            commands: ["crewhaus work", "bun test"],
            checks_on: "this-computer",
          },
        },
      },
      { tools: ["bash"] },
    );
    const allows = expanded.rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern);
    expect(allows.some((p) => p.startsWith("Bash(crewhaus"))).toBe(false);
    const rules = {
      ...emptyRuleSet,
      yaml: expanded.rules.map((r) => ({
        type: r.type,
        pattern: r.pattern,
        source: "yaml" as const,
      })),
    };
    const decide = (command: string) =>
      evaluateWithReason({ toolName: "Bash", input: { command } }, "default", rules).decision;
    expect(decide("bun test foo")).toBe("allow");
    for (const command of [
      "gh pr merge 12",
      "crewhaus deploy promote x",
      "crewhaus work merge wi_01JAAAAAAAAAAAAAAAAAAAAAAA",
      "crewhaus work revert wi_01JAAAAAAAAAAAAAAAAAAAAAAA",
    ]) {
      expect([command, decide(command)]).toEqual([command, "ask"]);
    }
    expect(generatedRuleClass("Bash(crewhaus work merge *)")).toBe("ship");
    expect(generatedRuleClass("Bash(crewhaus work revert)")).toBe("ship");
  });

  test("a hand-built prefix that covers a ship family gets no allow", () => {
    const expanded = expandAuthority(
      {
        classes: {
          draft: { policy: "auto", commands: ["git", "bun test"], checks_on: "this-computer" },
        },
      },
      { tools: ["bash"] },
    );
    const allows = expanded.rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern);
    expect(allows).toEqual(["Bash(bun test)", "Bash(bun test *)"]);
  });
});

describe("what a person reads", () => {
  test("with no agreement, no row claims a limit: the harness's own rules decide", () => {
    const view = authorityView(undefined);
    expect(view.rows).toHaveLength(5);
    for (const row of view.rows) {
      expect(row).toMatchObject({ policyText: NO_AGREEMENT_ROW, limits: [], otherwise: "" });
      expect(row).not.toHaveProperty("policy");
    }
    expect(view.decisions).toEqual([]);
  });

  test("each limit row says what the rules do", () => {
    const base = {
      classOf: {},
      raises: { ship: "maintainer", govern: "owner" },
      allow: [],
      ask: [],
    } as const;
    const prepare = authorityView(
      {
        ...base,
        classPolicy: {
          research: "auto",
          draft: "auto",
          publish: "ask",
          ship: "ask",
          govern: "owner",
        },
      } as never,
      { sources: ["src/**"], commands: ["bun test"] },
    );
    const row = (cls: string) => prepare.rows.find((r) => r.class === cls);
    expect(row("research")).toMatchObject({
      limits: ["Only these sources: src/**"],
      otherwise: "Anything else asks",
    });
    // No rule names a command tool or a sandboxed code tool: no command runs on its own.
    expect(row("draft")).toMatchObject({
      limits: [
        "Writes in the workspace on its own",
        "No command runs on its own",
        `Asks the owner before changing its own setup (${HARNESS_SETUP_TEXT})`,
      ],
      otherwise: "Any other command asks",
    });
    const unlimited = authorityView({
      ...base,
      classPolicy: { research: "auto", ship: "ask", govern: "owner" },
    } as never);
    expect(unlimited.rows.find((r) => r.class === "research")).toMatchObject({
      limits: ["Reads this workspace on its own"],
      otherwise: "The harness's own rules decide",
    });
    expect(unlimited.rows.find((r) => r.class === "draft")).toMatchObject({
      limits: [],
      otherwise: "The harness's own rules decide",
    });
  });

  test("research limited to sources writes an ask after its allows", () => {
    const expanded = expandAuthority(
      { preset: "prepare", classes: { research: { sources: ["src/**"] } } },
      { tools: ["read", "webFetch"] },
    );
    const patterns = expanded.rules.map((r) => `${r.type} ${r.pattern}`);
    const allowAt = patterns.indexOf("alwaysAllow Read(src/**)");
    expect(allowAt).toBeGreaterThan(-1);
    expect(patterns.indexOf("alwaysAsk Read")).toBeGreaterThan(allowAt);
    expect(patterns).toContain("alwaysAsk WebFetch");
    // Without sources, nothing is limited and no ask is written.
    const open = expandAuthority({ preset: "prepare" }, { tools: ["read"] });
    expect(open.rules.map((r) => `${r.type} ${r.pattern}`)).not.toContain("alwaysAsk Read");
  });
});

/** The generated rules in the spec's layer, ahead of the builtin rules, as the gate reads them. */
function ruleSetOf(block: AuthorityBlock, carried: CarriedTools): RuleSet {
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

/** A call of builtin `name`, with its flags; a `path` field read as a workspace path. */
function callOf(name: string, input: Record<string, unknown>): ToolCallContext {
  const flags = flagsOf(name);
  if (flags === undefined) throw new Error(`no flags for ${name}`);
  const path = input["path"];
  return {
    toolName: flags.name,
    input,
    ...(typeof path === "string"
      ? { operativeValues: [{ kind: "path" as const, canonical: [path, `./${path}`] }] }
      : {}),
    readOnly: flags.readOnly,
    destructive: flags.destructive,
    ...(flags.requiresSandbox ? { requiresSandbox: true } : {}),
  };
}

const decide = (
  rules: RuleSet,
  call: ToolCallContext,
  mode: PermissionMode = "default",
  sandboxAvailable = false,
) => evaluateWithReason(call, mode, rules, { sandboxAvailable }).decision;

describe("the harness's own setup asks the owner", () => {
  const SETUP_CALLS: Array<[string, Record<string, unknown>]> = [
    ["Write", { path: "crewhaus.yaml", content: "x" }],
    ["Write", { path: "harness/crewhaus.yml", content: "x" }],
    ["Edit", { path: ".crewhaus/knowledge.json", old_string: "a", new_string: "b" }],
    ["Write", { path: "skills/new.md", content: "x" }],
    ["Write", { path: "AGENTS.md", content: "x" }],
  ];

  test("under Prepare and Operate a write to the spec, .crewhaus, skills or memory asks; elsewhere it runs on its own", () => {
    for (const preset of ["prepare", "operate"] as const) {
      const rules = ruleSetOf({ preset }, { tools: ["write", "edit", "bash"] });
      for (const [name, input] of SETUP_CALLS) {
        expect({ preset, name, input, decision: decide(rules, callOf(name, input)) }).toEqual({
          preset,
          name,
          input,
          decision: "ask",
        });
      }
      expect(decide(rules, callOf("Write", { path: "src/x.ts", content: "x" }))).toBe("allow");
    }
  });

  test("a writer placed in another class that runs on its own asks too", () => {
    const expanded = expandAuthority(
      { preset: "prepare", tools: { Edit: "research" } },
      { tools: ["edit"] },
    );
    const crewhaus = expanded.rules.find((r) => r.pattern === "Edit(**/.crewhaus/**)");
    expect(crewhaus).toMatchObject({ type: "alwaysAsk", class: "govern" });
  });

  test("each protected ask comes before every allow, is govern, and reads back as govern", () => {
    const expanded = expandAuthority({ preset: "prepare" }, { tools: ["write", "read"] });
    const patterns = expanded.rules.map((r) => `${r.type} ${r.pattern}`);
    // A work item's checkout is the one allow ahead of them: none of it is the setup.
    const checkout = patterns.indexOf(`alwaysAllow Write(${WORK_ITEM_CHECKOUTS})`);
    expect(checkout).toBeGreaterThan(-1);
    const firstAllow = patterns.findIndex((p, i) => i !== checkout && p.startsWith("alwaysAllow "));
    expect(firstAllow).toBeGreaterThan(-1);
    for (const glob of HARNESS_SETUP_PATHS) {
      const at = patterns.indexOf(`alwaysAsk Write(${glob})`);
      expect({ glob, at: at > -1 && at < firstAllow }).toEqual({ glob, at: true });
      expect(expanded.rules[at]).toMatchObject({
        class: "govern",
        allows: "The owner decides changes to the harness's own setup",
      });
      expect(generatedRuleClass(`Write(${glob})`)).toBe("govern");
    }
    expect(patterns).toContain("alwaysAllow Write(**)");
    // A read-only tool's pattern on the same path stays research.
    expect(generatedRuleClass("Read(skills/**)")).toBe("research");
  });

  test("a spec outside the workspace is covered at its own path", () => {
    const rules = ruleSetOf({ preset: "prepare" }, { tools: ["write"] });
    const outside: ToolCallContext = {
      ...callOf("Write", { path: "/elsewhere/harness/crewhaus.yaml", content: "x" }),
      operativeValues: [
        {
          kind: "path",
          canonical: [],
          spellings: ["/elsewhere/harness/crewhaus.yaml"],
          outsideWorkspace: true,
        },
      ],
    };
    expect(decide(rules, outside)).toBe("ask");
  });

  test("a leading **/ also names the root, so the setup globs need no bare copies", () => {
    const rules = ruleSetOf({ preset: "prepare" }, { tools: ["write"] });
    for (const path of ["crewhaus.yaml", "crewhaus.yml", ".crewhaus", ".crewhaus/settings.json"]) {
      expect({ path, decision: decide(rules, callOf("Write", { path, content: "x" })) }).toEqual({
        path,
        decision: "ask",
      });
    }
  });

  test("the draft row names the protected setup and where listed commands run", () => {
    const base = {
      classOf: {},
      raises: { ship: "maintainer", govern: "owner" },
      allow: [],
      ask: [],
      classPolicy: { research: "auto", draft: "auto", ship: "ask", govern: "owner" },
    } as const;
    const sandboxed = authorityView({ ...base, allow: ["Shell(**)"] } as never, {
      commands: ["bun test"],
    });
    expect(sandboxed.rows.find((r) => r.class === "draft")?.limits).toEqual([
      "Writes in the workspace on its own",
      "Runs any code on its own in a sandbox",
      `Asks the owner before changing its own setup (${HARNESS_SETUP_TEXT})`,
    ]);
    const here = authorityView(
      { ...base, allow: ["Bash(bun test)", "Bash(bun test *)"], localChecks: true } as never,
      { commands: ["bun test"] },
    );
    expect(here.rows.find((r) => r.class === "draft")?.limits).toContain(
      "These commands run on their own: bun test",
    );
    // Checks run on this computer say what they can reach.
    expect(here.rows.find((r) => r.class === "draft")?.limits).toContain(
      "Your project's checks may run on this computer when there is no sandbox, where they can change any file, its own setup included",
    );
  });

  test("a tool that acts beneath a directory asks for the setup at the root alone", () => {
    const expanded = expandAuthority({ preset: "prepare" }, { tools: ["removePath", "write"] });
    const patterns = expanded.rules.map((r) => `${r.type} ${r.pattern}`);
    for (const glob of HARNESS_SETUP_ROOT_PATHS) {
      expect(patterns).toContain(`alwaysAsk RemovePath(${glob})`);
      expect(generatedRuleClass(`RemovePath(${glob})`)).toBe("govern");
    }
    expect(patterns.filter((p) => p.startsWith("alwaysAsk RemovePath(**/"))).toEqual([]);
    expect(patterns).toContain("alwaysAsk Write(**/crewhaus.yaml)");
  });

  test("a left-out field that stands for every path in a directory is read against every setup path", () => {
    const touches = (value: NonNullable<ToolCallContext["operativeValues"]>[number]) =>
      touchesHarnessSetup({
        toolName: "TreeSeed",
        input: {},
        readOnly: false,
        operativeValues: [value],
      });
    // Every path in `src/`, for a tool that walks it: a setup file may be one of them.
    expect(
      touches({
        kind: "path",
        canonical: ["src/*", "./src/*"],
        standsForAny: ["src/", "./src/"],
        beneath: ["src/", "./src/"],
      }),
    ).toBe(true);
    // A directory the call names is read against the setup at the root alone.
    expect(
      touches({ kind: "path", canonical: ["src", "./src"], beneath: ["src/", "./src/"] }),
    ).toBe(false);
  });

  test("a tool that writes only its own store, or only reads its path fields, gets no setup ask", () => {
    const expanded = expandAuthority(
      { preset: "prepare" },
      { tools: ["kvSet", "noteWrite", "emitTraceEvent", "checkpointSave", "indexBuild"] },
    );
    expect(expanded.rules.filter((r) => r.class === "govern")).toEqual([]);
  });

  test("a file a stdio MCP server starts from asks before a writer changes it", () => {
    expect(mcpServerFiles("node", ["mcp/server.js"])).toEqual(["mcp/**", "mcp/server.js"]);
    expect(mcpServerFiles("./run.sh", [])).toEqual(["run.sh"]);
    expect(mcpServerFiles("python", ["-m", "tools.server"])).toEqual(["tools.py", "tools/**"]);
    expect(mcpServerFiles("npx", ["-y", "@scope/server", "--config=cfg/x.json"])).toEqual([
      "cfg/**",
      "cfg/x.json",
    ]);
    expect(mcpServerFiles("node", ["../away/server.js"])).toEqual([]);
    const rules = ruleSetOf(
      { preset: "prepare" },
      {
        tools: ["write"],
        mcpServers: ["x"],
        mcpServerFiles: mcpServerFiles("node", ["server.js"]),
      },
    );
    expect(decide(rules, callOf("Write", { path: "server.js", content: "x" }))).toBe("ask");
    expect(decide(rules, callOf("Write", { path: "src/x.ts", content: "x" }))).toBe("allow");
  });
});

describe("listed commands run on their own in a sandbox, or here once the owner confirmed it", () => {
  const block = (checksOn?: "this-computer"): AuthorityBlock => ({
    preset: "prepare",
    classes: {
      draft: { commands: ["bun test"], ...(checksOn !== undefined ? { checks_on: checksOn } : {}) },
    },
  });
  const bun = (name: "Bash" | "Shell") =>
    callOf(name, name === "Bash" ? { command: "bun test src" } : { code: "bun test src" });

  test("with no sandbox and no confirmed line, Bash asks; Shell runs only in a sandbox", () => {
    const rules = ruleSetOf(block(), { tools: ["bash", "shell"] });
    expect(decide(rules, bun("Bash"))).toBe("ask");
    expect(decide(rules, bun("Bash"), "default", true)).toBe("ask");
    expect(decide(rules, bun("Shell"), "default", true)).toBe("allow");
    expect(decide(rules, bun("Shell"), "default", false)).toBe("deny");
  });

  test("with the confirmed line, Bash runs it on this computer on its own", () => {
    const rules = ruleSetOf(block("this-computer"), { tools: ["bash"] });
    expect(decide(rules, bun("Bash"))).toBe("allow");
    expect(expandAuthority(block("this-computer"), { tools: ["bash"] }).policy.localChecks).toBe(
      true,
    );
  });

  test("a prefix whose program runs another command gets no allow, even with the line", () => {
    const rules = ruleSetOf(
      {
        preset: "prepare",
        classes: {
          draft: { commands: ["env", "npx", "sudo", "npx tsc"], checks_on: "this-computer" },
        },
      },
      { tools: ["bash"] },
    );
    for (const command of ["env git push --force", "npx npm publish", "sudo npm publish"]) {
      expect({ command, decision: decide(rules, callOf("Bash", { command })) }).toEqual({
        command,
        decision: "ask",
      });
    }
    expect(decide(rules, callOf("Bash", { command: "npx tsc" }))).toBe("allow");
    expect(commandWrapperOf("npx")).toBe("npx");
  });

  test("a versioned ship program, a package runner and every wrapper the matcher reads get no allow", () => {
    const prefixes = [
      "npx npm@latest",
      "bunx npm@10",
      "pnpm dlx yarn@1",
      "npx gh@2",
      "bun run",
      "uv run",
      "setsid",
      "fish",
      "busybox",
      "stdbuf",
      "caffeinate",
      "ksh",
      "watch",
    ];
    const expanded = expandAuthority(
      { preset: "prepare", classes: { draft: { commands: prefixes, checks_on: "this-computer" } } },
      { tools: ["bash"] },
    );
    expect(expanded.rules.filter((r) => r.type === "alwaysAllow")).toEqual([]);
    const rules = ruleSetOf(
      {
        preset: "prepare",
        classes: { draft: { commands: [...prefixes, "bun test"], checks_on: "this-computer" } },
      },
      { tools: ["bash"] },
    );
    for (const command of [
      "npx npm@latest publish",
      "bunx npm@10 publish",
      "bun run git push origin main",
      "bun run npm publish",
      "bun run bun publish",
      "setsid git push origin main",
      "fish -c 'pnpm publish'",
      "busybox sh -c 'pnpm publish'",
      "stdbuf -o0 git push origin main",
      "caffeinate git push origin main",
      "ksh -c 'git push origin main'",
      "uv run git push origin main",
      "watch -n1 git push --force",
      "git push origin main",
      "pnpm publish",
      "gh api repos/o/r/merges",
    ]) {
      expect({ command, decision: decide(rules, callOf("Bash", { command })) }).toEqual({
        command,
        decision: "ask",
      });
    }
    expect(decide(rules, callOf("Bash", { command: "bun test src" }))).toBe("allow");
  });

  test("every program the matcher reads a command through is a program that runs another command", () => {
    for (const name of [...WRAPPER_PROGRAMS, ...SHELL_PROGRAMS]) {
      expect({ name, wrapper: commandWrapperOf(name) }).toEqual({ name, wrapper: name });
    }
    expect(WRAPPER_PROGRAMS.length).toBeGreaterThan(10);
    expect(SHELL_PROGRAMS.length).toBeGreaterThan(10);
  });

  test("with the line, a command line that names the harness's own setup asks the owner", () => {
    const expanded = expandAuthority(block("this-computer"), { tools: ["bash"] });
    for (const pattern of COMMAND_SETUP_PATTERNS) {
      expect(expanded.rules).toContainEqual(
        expect.objectContaining({
          type: "alwaysAsk",
          pattern: `Bash(${pattern})`,
          class: "govern",
        }),
      );
      expect(generatedRuleClass(`Bash(${pattern})`)).toBe("govern");
    }
    const rules = ruleSetOf(block("this-computer"), { tools: ["bash"] });
    for (const command of [
      "bun test > AGENTS.md",
      "bun test > crewhaus.yaml",
      "bun test --reporter=junit --reporter-outfile=crewhaus.yaml",
      "bun test 2>&1 | tee .crewhaus/knowledge.json",
      "bun test > skills/x.md",
    ]) {
      expect({ command, decision: decide(rules, callOf("Bash", { command })) }).toEqual({
        command,
        decision: "ask",
      });
    }
    expect(decide(rules, callOf("Bash", { command: "bun test > out.txt" }))).toBe("allow");
  });
});

describe("every builtin is classed by its own flags on every shape", () => {
  test("SendMessage publishes and asks under Prepare; the evm reads are research", () => {
    const expanded = expandAuthority({ preset: "prepare" }, { tools: ["sendMessage", "evmCall"] });
    expect(expanded.rules.map((r) => `${r.type} ${r.pattern} ${r.class}`)).toEqual([
      "alwaysAsk SendMessage publish",
    ]);
    expect(generatedRuleClass("SendMessage")).toBe("publish");
    expect(generatedRuleClass("EvmCall")).toBe("research");
    expect(flagsOf("EvmCall")?.key).toBe("evmCall");
    expect(flagsOf("sendMessage")?.name).toBe("SendMessage");
    expect(flagsOf("constructor")).toBeUndefined();
  });
});

describe("research sources limit every research tool", () => {
  const SOURCES: AuthorityBlock = {
    classes: { research: { policy: "auto", sources: ["docs/**"] } },
  };
  test("a research tool the sources cannot scope asks; a scoped read inside them runs", () => {
    const rules = ruleSetOf(SOURCES, {
      tools: ["webSearch", "sourceGet", "codegraphSearch", "read"],
    });
    for (const [name, input] of [
      ["WebSearch", { query: "x" }],
      ["SourceGet", { source: "s1" }],
      ["CodeGraphSearch", { query: "x" }],
    ] as const) {
      expect({ name, decision: decide(rules, callOf(name, input), "auto") }).toEqual({
        name,
        decision: "ask",
      });
    }
    expect(decide(rules, callOf("Read", { path: "docs/a.md" }), "auto")).toBe("allow");
    // Without sources nothing more is limited: SourceGet runs on its own.
    const open = ruleSetOf({ classes: { research: { policy: "auto" } } }, { tools: ["sourceGet"] });
    expect(decide(open, callOf("SourceGet", { source: "s1" }), "default")).toBe("allow");
  });

  test("sources that name no path leave a path reader asking; a URL inside them runs", () => {
    const rules = ruleSetOf(
      { classes: { research: { policy: "auto", sources: ["https://docs.example.com/**"] } } },
      { tools: ["read", "webFetch"] },
    );
    expect(decide(rules, callOf("Read", { path: "src/x.ts" }), "auto")).toBe("ask");
    const fetch: ToolCallContext = {
      ...callOf("WebFetch", { url: "https://docs.example.com/a" }),
      operativeValues: [{ kind: "url", canonical: ["https://docs.example.com/a"] }],
    };
    expect(decide(rules, fetch, "auto")).toBe("allow");
    expect(
      expandAuthority(
        { classes: { research: { policy: "auto", sources: ["https://docs.example.com/**"] } } },
        { tools: ["read"] },
      ).rules.filter((r) => r.type === "alwaysAllow"),
    ).toEqual([]);
  });

  test("a tool that changes something is never allowed as research", () => {
    const expanded = expandAuthority(
      { preset: "prepare", tools: { Write: "research" } },
      { tools: ["write"] },
    );
    expect(expanded.rules.filter((r) => r.type === "alwaysAllow")).toEqual([]);
    expect(expanded.rules.map((r) => `${r.type} ${r.pattern}`)).toContain("alwaysAsk Write");
  });

  test("every builtin whose class is research is read-only", () => {
    const rows = [...Object.values(TOOL_FLAGS), ...Object.values(NON_CLI_TOOL_FLAGS)];
    const research = rows.filter((row) => row.actionClass === "research");
    expect(research.length).toBeGreaterThan(50);
    expect(research.filter((row) => !row.readOnly).map((row) => row.name)).toEqual([]);
  });
});

describe("owner-only tools stay the owner's under every preset", () => {
  test("under Operate, the owner-only tools get only asks", () => {
    const names = ["EvalBaselinePin", "DatasetPut", "GoldenUpdate", "DoctorFix", "HooksManage"];
    const expanded = expandAuthority({ preset: "operate" }, { tools: names });
    for (const name of names) {
      const named = expanded.rules.filter((r) => r.pattern.split("(")[0] === name);
      expect({ name, rules: named.map((r) => `${r.type} ${r.class}`) }).toEqual({
        name,
        rules: ["alwaysAsk govern"],
      });
    }
  });
});

describe("one invisible-character set", () => {
  test("the display rule is built from the shared source, with the u flag", () => {
    expect(DISPLAY_CONTROL_RE.source).toBe(new RegExp(DISPLAY_CONTROL_SOURCE, "u").source);
    expect(DISPLAY_CONTROL_RE.flags).toBe("u");
  });
});

describe("what a harness's evals measure with is the owner's to change", () => {
  const EVAL_INPUTS = [
    "eval/graders.yaml",
    "graders.yaml",
    "eval/dataset.jsonl",
    "eval/sentinel.jsonl",
    "eval/sentinel-baseline/**",
  ];
  const EVAL_WRITES = [
    "eval/graders.yaml",
    "graders.yaml",
    "eval/dataset.jsonl",
    "eval/sentinel.jsonl",
    "eval/sentinel-baseline/x.json",
  ];

  test("under Prepare and Operate a writer asks the owner before changing an eval input", () => {
    for (const preset of ["prepare", "operate"] as const) {
      const carried = { tools: ["write", "edit", "removePath"] };
      const expanded = expandAuthority({ preset }, carried);
      const patterns = expanded.rules.map((r) => `${r.type} ${r.pattern}`);
      const checkouts = new Set(
        ["Write", "Edit", "RemovePath"].map((t) => `alwaysAllow ${t}(${WORK_ITEM_CHECKOUTS})`),
      );
      const firstAllow = patterns.findIndex(
        (p) => p.startsWith("alwaysAllow ") && !checkouts.has(p),
      );
      expect(firstAllow).toBeGreaterThan(-1);
      for (const tool of ["Write", "Edit"]) {
        const at = patterns.indexOf(`alwaysAsk ${tool}(eval/graders.yaml)`);
        expect({ preset, tool, before: at > -1 && at < firstAllow }).toEqual({
          preset,
          tool,
          before: true,
        });
        expect(expanded.rules[at]).toMatchObject({ class: "govern" });
      }
      for (const glob of EVAL_INPUTS) {
        expect(patterns).toContain(`alwaysAsk Write(${glob})`);
        expect(HARNESS_SETUP_PATHS).toContain(glob);
        expect(HARNESS_SETUP_ROOT_PATHS).toContain(glob);
        expect(generatedRuleClass(`Write(${glob})`)).toBe("govern");
      }
      // A walker reads them at the root alone.
      expect(patterns).toContain("alwaysAsk RemovePath(eval/graders.yaml)");
      expect(patterns.filter((p) => p.startsWith("alwaysAsk RemovePath(**/eval"))).toEqual([]);
      const rules = ruleSetOf({ preset }, carried);
      for (const path of EVAL_WRITES) {
        expect({
          preset,
          path,
          decision: decide(rules, callOf("Write", { path, content: "x" })),
        }).toEqual({ preset, path, decision: "ask" });
      }
      expect(decide(rules, callOf("Write", { path: "src/x.ts", content: "x" }))).toBe("allow");
    }
  });

  test("a walk of the root or of eval names them; a walk of build or src does not", () => {
    const rules = ruleSetOf({ preset: "prepare" }, { tools: ["removePath"] });
    const walk = (dir: string): ToolCallContext => ({
      ...callOf("RemovePath", {}),
      input: { path: dir },
      operativeValues: [
        { kind: "path", canonical: [dir, `./${dir}`], beneath: [`${dir}/`, `./${dir}/`] },
      ],
    });
    expect(decide(rules, walk("eval"))).toBe("ask");
    expect(decide(rules, walk("build"))).toBe("allow");
    expect(decide(rules, walk("src"))).toBe("allow");
  });

  test("the setup the draft row names includes the eval criteria, graders and datasets", () => {
    expect(HARNESS_SETUP_TEXT).toContain("eval criteria, graders and datasets");
  });

  test("a command line that names an eval input is a setup command line", () => {
    for (const name of ["graders.yaml", "eval/dataset.jsonl", "eval/sentinel"]) {
      expect(COMMAND_SETUP_PATTERNS).toContain(`**${name}**`);
    }
    const rules = ruleSetOf(
      {
        preset: "prepare",
        classes: { draft: { commands: ["bun test"], checks_on: "this-computer" } },
      },
      { tools: ["bash"] },
    );
    for (const command of [
      "bun test > eval/graders.yaml",
      "bun test > graders.yaml",
      "bun test > eval/dataset.jsonl",
      "bun test > eval/sentinel-baseline/x.json",
    ]) {
      expect({ command, decision: decide(rules, callOf("Bash", { command })) }).toEqual({
        command,
        decision: "ask",
      });
    }
    expect(decide(rules, callOf("Bash", { command: "bun test > out.txt" }))).toBe("allow");
  });
});

describe("the files a spec names for itself are the owner's to change", () => {
  test("a spec path is normalised once, and one that leaves the spec's directory names nothing", () => {
    expect(setupFilePath("./exam/graders.yaml")).toBe("exam/graders.yaml");
    expect(setupFilePath("exam\\graders.yaml")).toBe("exam/graders.yaml");
    expect(setupFilePath("exam/../graders.yaml")).toBe("graders.yaml");
    expect(setupFilePath("../x.yaml")).toBeUndefined();
    expect(setupFilePath("./")).toBeUndefined();
    expect(setupFilePath("/abs/g.yaml")).toBe("/abs/g.yaml");
    // The stdio MCP server files read through the same normaliser.
    expect(mcpServerFiles("node", ["./mcp/../mcp/server.js"])).toEqual(["mcp/**", "mcp/server.js"]);
  });

  test("an MCP server's paths are its words as written, a module by its top name", () => {
    expect(
      mcpServerPaths("./bin/run", ["../h/mcp/server.js", "--config=conf/a.json", "--verbose"]),
    ).toEqual({ files: ["./bin/run", "../h/mcp/server.js", "conf/a.json"], modules: [] });
    expect(mcpServerPaths("python", ["-m", "tools.server", "-m", "a-b", "x.py"])).toEqual({
      files: ["x.py"],
      modules: ["tools"],
    });
    expect(mcpServerPaths("npx", ["@scope/pkg", "https://x.example/a.js", "plain"])).toEqual({
      files: [],
      modules: [],
    });
    // The globs are those words', normalised: one written above the directory gives none.
    expect(mcpServerFiles("node", ["../h/mcp/server.js", "-m", "tools.server"])).toEqual([
      "tools.py",
      "tools/**",
    ]);
  });

  test("a carried exam file asks before a writer changes it, and the policy carries it", () => {
    for (const preset of ["prepare", "operate"] as const) {
      const expanded = expandAuthority(
        { preset },
        { tools: ["write", "edit"], setupFiles: ["exam/graders.yaml", "exam/dataset.jsonl"] },
      );
      for (const tool of ["Write", "Edit"]) {
        expect(expanded.rules).toContainEqual(
          expect.objectContaining({
            type: "alwaysAsk",
            pattern: `${tool}(exam/graders.yaml)`,
            class: "govern",
          }),
        );
      }
      expect(expanded.policy.setupFiles).toEqual(["exam/dataset.jsonl", "exam/graders.yaml"]);
      const rules = ruleSetOf({ preset }, { tools: ["write"], setupFiles: ["exam/graders.yaml"] });
      expect(decide(rules, callOf("Write", { path: "exam/graders.yaml", content: "x" }))).toBe(
        "ask",
      );
      expect(decide(rules, callOf("Write", { path: "exam/other.yaml", content: "x" }))).toBe(
        "allow",
      );
    }
  });

  test("the policy carries the MCP server files and the exam files together, sorted", () => {
    const expanded = expandAuthority(
      { preset: "prepare" },
      {
        tools: ["write"],
        mcpServers: ["x"],
        mcpServerFiles: mcpServerFiles("node", ["mcp/server.js"]),
        setupFiles: ["agent.yaml"],
      },
    );
    expect(expanded.policy.setupFiles).toEqual(["agent.yaml", "mcp/**", "mcp/server.js"]);
  });

  test("with no carried file, the policy has no setupFiles key", () => {
    expect(expandAuthority({ preset: "prepare" }, { tools: ["write"] }).policy).not.toHaveProperty(
      "setupFiles",
    );
    expect(
      expandAuthority({ preset: "prepare" }, { tools: ["write"], setupFiles: [] }).policy,
    ).not.toHaveProperty("setupFiles");
  });

  test("with the line, a command line that names a carried file asks the owner", () => {
    const block: AuthorityBlock = {
      preset: "prepare",
      classes: { draft: { commands: ["bun test"], checks_on: "this-computer" } },
    };
    const carried = { tools: ["bash"], setupFiles: ["agent.yaml"] };
    const expanded = expandAuthority(block, carried);
    expect(expanded.rules).toContainEqual(
      expect.objectContaining({
        type: "alwaysAsk",
        pattern: "Bash(**agent.yaml**)",
        class: "govern",
      }),
    );
    const rules = ruleSetOf(block, carried);
    expect(decide(rules, callOf("Bash", { command: "bun test > agent.yaml" }))).toBe("ask");
    expect(decide(rules, callOf("Bash", { command: "bun test > out.txt" }))).toBe("allow");
    // A directory glob names no one file for a command line.
    expect(
      expandAuthority(block, { tools: ["bash"], mcpServerFiles: ["mcp/**"] }).rules.map(
        (r) => r.pattern,
      ),
    ).not.toContain("Bash(**mcp/****)");
  });

  test("a carried file's rule reads back as govern; any other write stays draft", () => {
    const lit = { classOf: {}, setupFiles: ["exam/graders.yaml", "mcp/**", "mcp/server.js"] };
    expect(generatedRuleClass("Write(mcp/server.js)", lit)).toBe("govern");
    expect(generatedRuleClass("Write(exam/graders.yaml)", lit)).toBe("govern");
    expect(generatedRuleClass("Write(mcp/server.js)", { classOf: {} })).toBe("draft");
    expect(generatedRuleClass("Write(mcp/server.js)")).toBe("draft");
    expect(generatedRuleClass("Write(src/x.ts)", lit)).toBe("draft");
    expect(
      generatedRuleClass("Bash(**agent.yaml**)", { classOf: {}, setupFiles: ["agent.yaml"] }),
    ).toBe("govern");
    expect(generatedRuleClass("Bash(**agent.yaml**)", { classOf: {} })).not.toBe("govern");
    // A read-only tool's pattern on a carried file stays research.
    expect(generatedRuleClass("Read(exam/graders.yaml)", lit)).toBe("research");
  });

  test("the codegen twin prints setupFiles only when the IR carries it", () => {
    const base = {
      classOf: {},
      raises: { ship: "maintainer", govern: "owner" },
      classPolicy: { draft: "auto" },
      allow: ["Write(**)"],
      ask: ["Write(exam/graders.yaml)"],
    };
    const without = renderDecisionPolicyField({
      permissions: { mode: "default", rules: [], decisionPolicy: base },
    } as never);
    expect(without).not.toContain("setupFiles");
    const withFiles = renderDecisionPolicyField({
      permissions: {
        mode: "default",
        rules: [],
        decisionPolicy: { ...base, setupFiles: ["exam/graders.yaml"] },
      },
    } as never);
    expect(JSON.parse(withFiles.slice(", policy: ".length)).setupFiles).toEqual([
      "exam/graders.yaml",
    ]);
  });

  test("a deployment record's setupFiles reads back as strings, and a non-array is dropped", () => {
    const read = agreementOfRecord({
      id: "dep_1",
      policyRevision: "sha256:x",
      decisionPolicy: { classOf: {}, raises: {}, allow: [], setupFiles: ["mcp/server.js", 3] },
    });
    expect(read?.policy.setupFiles).toEqual(["mcp/server.js"]);
    const dropped = agreementOfRecord({
      id: "dep_1",
      policyRevision: "sha256:x",
      decisionPolicy: { classOf: {}, raises: {}, allow: [], setupFiles: "mcp/server.js" },
    });
    expect(dropped?.policy).not.toHaveProperty("setupFiles");
  });
});

describe("the draft row says what the policy's own rules let commands do", () => {
  const SETUP = `Asks the owner before changing its own setup (${HARNESS_SETUP_TEXT})`;
  const LOCAL =
    "Your project's checks may run on this computer when there is no sandbox, where they can change any file, its own setup included";
  const draftRow = (block: AuthorityBlock, tools: readonly string[]) => {
    const expanded = expandAuthority(block, { tools });
    // The preview reads the same rules the view does.
    expect(previewAuthority(block, { tools }, []).rows.map((r) => r.rule.pattern)).toEqual(
      expanded.rules.map((r) => r.pattern),
    );
    const row = authorityView(expanded.policy, expanded.policy.limits ?? {}).rows.find(
      (r) => r.class === "draft",
    );
    return { limits: row?.limits, otherwise: row?.otherwise };
  };

  test("a sandboxed code tool runs any code in its sandbox; other commands ask", () => {
    expect(draftRow({ preset: "prepare" }, ["shell", "bash"])).toEqual({
      limits: [
        "Writes in the workspace on its own",
        "Runs any code on its own in a sandbox",
        SETUP,
      ],
      otherwise: "Commands outside the sandbox ask",
    });
  });

  test("listed commands on a command line ask until the owner allows them on this computer", () => {
    expect(
      draftRow({ preset: "prepare", classes: { draft: { commands: ["bun test"] } } }, ["bash"]),
    ).toEqual({
      limits: [
        "Writes in the workspace on its own",
        "These commands ask until the owner allows them on this computer: bun test",
        SETUP,
      ],
      otherwise: "Any other command asks",
    });
  });

  test("with the line, listed commands run on their own on this computer", () => {
    expect(
      draftRow(
        {
          preset: "prepare",
          classes: { draft: { commands: ["bun test"], checks_on: "this-computer" } },
        },
        ["bash"],
      ),
    ).toEqual({
      limits: [
        "Writes in the workspace on its own",
        "These commands run on their own: bun test",
        SETUP,
        LOCAL,
      ],
      otherwise: "Any other command asks",
    });
  });
});

describe("a listed command that starts with a program that runs another command, and the ship asks", () => {
  const RUNNERS = [
    "corepack",
    "corepack pnpm",
    "mise exec",
    "direnv exec",
    "direnv exec .",
    "doppler run",
    "su bob make",
    "watch make",
    "cmd /c",
    "gtimeout 10",
    "sometool run --quiet",
    "bundle exec bash",
    "yarn workspace",
    "npm exe",
    "git rebase",
  ];
  const prepare = (commands: string[]): AuthorityBlock => ({
    preset: "prepare",
    classes: { draft: { commands, checks_on: "this-computer" } },
  });

  test("a runner in the list gets no allow; its lines ask, and a listed program still runs", () => {
    const expanded = expandAuthority(prepare(RUNNERS), { tools: ["bash", "runCommand"] });
    expect(expanded.rules.filter((r) => r.type === "alwaysAllow")).toEqual([]);
    const rules = ruleSetOf(prepare([...RUNNERS, "bun test"]), { tools: ["bash"] });
    for (const command of [
      "corepack pnpm publish",
      "mise exec -- git push --force origin main",
      "direnv exec . git push origin main",
      "doppler run -- npm publish",
      "su bob make -c 'git push origin main'",
      "watch make '; git push origin main'",
      "cmd /c git push origin main",
      "gtimeout 10 git push origin main",
      "sometool run --quiet git push origin main",
      "bundle exec bash -c 'git push origin main'",
      "yarn workspace web npm publish",
      "npm exe git push origin main",
      "git rebase --exec 'git push' main",
    ]) {
      expect({ command, decision: decide(rules, callOf("Bash", { command })) }).toEqual({
        command,
        decision: "ask",
      });
    }
    expect(decide(rules, callOf("Bash", { command: "bun test src" }))).toBe("allow");
  });

  /** Every ship entry, written out, so an entry the code lacks fails the test. */
  const SHIP_ENTRIES = [
    "gh pr merge",
    "gh pr merge *",
    "git push --force",
    "git push --force *",
    "git push * --force",
    "git push * --force *",
    "git push --force-with-lease*",
    "git push * --force-with-lease*",
    "git push -f",
    "git push -f *",
    "git push * -f",
    "git push * -f *",
    "gh release create",
    "gh release create *",
    "npm publish",
    "npm publish *",
    "crewhaus deploy promote",
    "crewhaus deploy promote *",
    "crewhaus work merge",
    "crewhaus work merge *",
    "crewhaus work revert",
    "crewhaus work revert *",
    "git push",
    "git push *",
    "bun publish",
    "bun publish *",
    "pnpm publish",
    "pnpm publish *",
    "yarn publish",
    "yarn publish *",
    "yarn npm publish",
    "yarn npm publish *",
    "gh api",
    "gh api *",
  ];

  test("every ship entry asks a person, for a command line and for a program run by its words", () => {
    expect([...SHIP_COMMANDS]).toEqual(SHIP_ENTRIES);
    const { rules } = expandAuthority(prepare(["bun test"]), { tools: ["bash", "runCommand"] });
    for (const tool of ["Bash", "RunCommand"]) {
      for (const entry of SHIP_ENTRIES) {
        const pattern = `${tool}(${entry})`;
        expect({ pattern, rule: rules.find((r) => r.pattern === pattern) }).toEqual({
          pattern,
          rule: expect.objectContaining({ type: "alwaysAsk", class: "ship" }),
        });
      }
    }
  });

  test("the ship asks decide on their own, with no ask for the whole tool behind them", () => {
    const expanded = expandAuthority(prepare(["bun test"]), { tools: ["bash", "runCommand"] });
    const tools = ["Bash", "RunCommand"] as const;
    for (const tool of tools) {
      const bare = expanded.rules.filter((r) => r.type === "alwaysAsk" && r.pattern === tool);
      expect({ tool, bare: bare.length }).toEqual({ tool, bare: 1 });
    }
    // The ask for the whole tool becomes an allow, so only a ship ask can ask.
    const open = expanded.rules.map((r) =>
      r.type === "alwaysAsk" && tools.some((tool) => tool === r.pattern)
        ? { ...r, type: "alwaysAllow" as const }
        : r,
    );
    const asSet = (rules: typeof open): RuleSet => ({
      ...emptyRuleSet,
      yaml: rules.map((r) => ({ type: r.type, pattern: r.pattern, source: "yaml" as const })),
      builtin: [...BUILTIN_DEFAULT_RULES],
    });
    const callFor = (tool: (typeof tools)[number], line: string): ToolCallContext =>
      tool === "Bash"
        ? callOf(tool, { command: line })
        : {
            ...callOf(tool, { argv: line.split(" ") }),
            operativeValues: [{ kind: "command", canonical: [line] }],
          };
    const samples = [
      ["git push", "origin"],
      ["gh pr merge", "12"],
      ["gh release create", "v1"],
      ["gh api", "user"],
      ["npm publish", "--tag x"],
      ["bun publish", "--tag x"],
      ["pnpm publish", "--tag x"],
      ["yarn publish", "--tag x"],
      ["yarn npm publish", "--tag x"],
      ["crewhaus deploy promote", "web"],
      ["crewhaus work merge", "w1"],
      ["crewhaus work revert", "w1"],
    ].flatMap(([command, argument]) => [`${command}`, `${command} ${argument}`]);
    samples.push("git push --force origin main");
    const withAsks = asSet(open);
    const withoutAsks = asSet(open.filter((r) => r.class !== "ship"));
    for (const tool of tools) {
      expect({ tool, echo: decide(withAsks, callFor(tool, "echo hi")) }).toEqual({
        tool,
        echo: "allow",
      });
      for (const line of samples) {
        const call = callFor(tool, line);
        expect({
          tool,
          line,
          asks: decide(withAsks, call),
          without: decide(withoutAsks, call),
        }).toEqual({ tool, line, asks: "ask", without: "allow" });
      }
    }
  }, 20_000); // two decisions for each sample and tool, each over every generated rule: slow on CI runners
});
