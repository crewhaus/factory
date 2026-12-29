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
import {
  SHELL_PROGRAMS,
  WRAPPER_PROGRAMS,
  compilePattern,
  matchesPattern,
} from "@crewhaus/tool-permission-matcher";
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
  SHIP_COMMAND_FAMILIES,
  WHOLE_DIRECTORY_NOTE,
  WORK_ITEM_CHECKOUTS,
  actionClassOf,
  agreementOfRecord,
  authorityView,
  commandToolOf,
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
import {
  NAMED_SHELL_PATTERNS,
  commandReader,
  commandSetupPatterns,
  commandValue,
  touchesHarnessSetup,
} from "./setup-paths";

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
      "ship Bash(**git** push**)",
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

  test("the command patterns of many carried entries are read back with one look at each entry", () => {
    const files = Array.from({ length: 600 }, (_, i) => `kit/f${i}.md`);
    const policy = {
      classOf: {},
      setupFiles: [...files, "kit/f1.md", "kit/**", "mcp/lib/**", "**"],
    };
    const includes = Array.prototype.includes;
    let looked = 0;
    Array.prototype.includes = function (this: unknown[], ...args) {
      looked += this.length;
      return includes.apply(this, args);
    };
    try {
      const patterns = commandSetupPatterns(policy.setupFiles);
      // A file by its last name; a directory of one name where that name ends; one with a `/`
      // in its path wherever the path stands.
      expect(patterns).toEqual([
        ...COMMAND_SETUP_PATTERNS,
        ...files.map((_, i) => `**f${i}.md**`),
        "**kit/**",
        ...[" ", "\t", "\n", ";", "&", "|", "<", ">", ")", "'", '"', ":", ",", "}"].map(
          (end) => `**kit${end}**`,
        ),
        "**mcp/lib**",
      ]);
      const classes = patterns.map((p) => generatedRuleClass(`Bash(${p})`, policy));
      expect(new Set(classes)).toEqual(new Set(["govern"]));
    } finally {
      Array.prototype.includes = includes;
    }
    // Each pattern read back looks through the ship commands, never through the carried files.
    expect(looked).toBeLessThan(20 * files.length);
    // Every path names nothing for a command line, and a pattern no entry gives is no setup's.
    for (const arg of ["******", "**", "kit/f1.md", "**kit/f1.md**", "**f600.md**"]) {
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
    expect(generatedRuleClass("Bash(**crewhaus** merge**)")).toBe("ship");
    expect(generatedRuleClass("Bash(**crewhaus** revert**)")).toBe("ship");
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
    for (const name of ["graders.yaml", "dataset.jsonl", "sentinel.jsonl", "sentinel-baseline"]) {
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
    // A directory is named in front of what it holds.
    expect(
      expandAuthority(block, { tools: ["bash"], mcpServerFiles: ["mcp/**"] }).rules.map(
        (r) => r.pattern,
      ),
    ).toContain("Bash(**mcp/**)");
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
    "**git** push**",
    "**git-push**",
    "**git** send-pack**",
    "**git-send-pack**",
    "**git** http-push**",
    "**git-http-push**",
    "**gh** merge**",
    "**gh** release**",
    "**gh** api**",
    "**npm** pu**",
    "**bun** publish**",
    "**pnpm** publish**",
    "**yarn** publish**",
    "**crewhaus** deploy**",
    "**crewhaus** merge**",
    "**crewhaus** revert**",
    "**git**alias.**=**",
    "**git** config** alias.**",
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
      ["git push", "origin feat/x"],
      ["git-push", "origin feat/x"],
      ["git send-pack", "o/r main"],
      ["git-send-pack", "o/r main"],
      ["git http-push", "https://host/r main"],
      ["git-http-push", "https://host/r main"],
      ["git -c alias.p=push p", "origin feat/x"],
      ["git config alias.p push", "--file a/b"],
      ["gh pr merge", "https://github.com/o/r/pull/12"],
      ["gh release create", "v1 dist/a.tgz"],
      ["gh api", "repos/o/r/merges"],
      ["npm publish", "./pkg/web --tag x"],
      ["npm pub", "pkg/web"],
      ["npm pu", "pkg/web"],
      ["bun publish", "--cwd packages/web"],
      ["pnpm publish", "packages/web"],
      ["yarn publish", "packages/web"],
      ["yarn npm publish", "--tag a/b"],
      ["crewhaus deploy promote", "apps/web"],
      ["crewhaus work merge", "o/r/w1"],
      ["crewhaus work revert", "o/r/w1"],
    ].flatMap(([command, argument]) => [`${command}`, `${command} ${argument}`]);
    samples.push("git push --force origin main");
    // Each ship ask decides at least one of them.
    for (const entry of SHIP_ENTRIES) {
      const glob = compilePattern(`RunCommand(${entry})`);
      const named = samples.filter((line) =>
        matchesPattern(
          glob,
          "RunCommand",
          {},
          {
            polarity: "restrict",
            operativeValues: [{ kind: "command", canonical: [line] }],
          },
        ),
      );
      expect({ entry, named: named.length > 0 }).toEqual({ entry, named: true });
    }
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

describe("every builtin that runs a command line on this computer is held to the listed commands", () => {
  /** Reviewed by name: a builtin that joins these is looked at first. */
  const COMMAND_TOOL_NAMES = [
    "Bash",
    "Format",
    "HooksManage",
    "ProcessStart",
    "Retry",
    "RunBuild",
    "RunCommand",
    "RunPipeline",
    "RunTests",
  ];
  /** The ones whose calls a listed command can cover. */
  const LISTED = COMMAND_TOOL_NAMES.filter((name) => name !== "Format" && name !== "HooksManage");
  const rows = [...Object.values(TOOL_FLAGS), ...Object.values(NON_CLI_TOOL_FLAGS)];
  const found = rows.filter((row) => commandToolOf(row) !== undefined);
  const keyOf = (name: string): string => flagsOf(name)?.key ?? name;
  const listing = (
    commands: readonly string[],
    placed: Record<string, "draft" | "research" | "publish"> = {},
    confirmed = true,
  ): AuthorityBlock => ({
    preset: "prepare",
    tools: placed,
    classes: { draft: { commands, ...(confirmed ? { checks_on: "this-computer" } : {}) } },
  });

  test("whatever class it is placed in, it is allowed nothing but the listed commands", () => {
    expect(found.map((row) => row.name).sort()).toEqual(COMMAND_TOOL_NAMES);
    for (const { key, name } of found) {
      for (const cls of ["draft", "research", "publish", undefined] as const) {
        for (const confirmed of [true, false]) {
          const placed = cls === undefined ? {} : { [name]: cls };
          const allowed = expandAuthority(listing(["bun test"], placed, confirmed), {
            tools: [key],
          })
            .rules.filter((r) => r.type === "alwaysAllow")
            .map((r) => r.pattern);
          expect({ name, cls, confirmed, allowed }).toEqual({
            name,
            cls,
            confirmed,
            allowed:
              confirmed && LISTED.includes(name)
                ? [`${name}(bun test)`, `${name}(bun test *)`]
                : [],
          });
        }
      }
    }
  });

  test("a call that names a directory and no command is no listed command", () => {
    const tools = ["runTests", "runBuild"];
    const rules = ruleSetOf(listing(["bun test"], { RunTests: "draft", RunBuild: "draft" }), {
      tools,
    });
    for (const tool of tools) {
      for (const cwd of ["bun test", "bun test x"]) {
        const call: ToolCallContext = {
          ...callOf(tool, { cwd }),
          operativeValues: [{ kind: "path", canonical: [cwd, `./${cwd}`, `/work/h/${cwd}`] }],
        };
        expect({ tool, cwd, decision: decide(rules, call) }).toEqual({
          tool,
          cwd,
          decision: "ask",
        });
      }
      const call: ToolCallContext = {
        ...callOf(tool, { command: ["bun", "test", "x"] }),
        operativeValues: [{ kind: "command", canonical: ["bun test x"] }],
      };
      expect(decide(rules, call)).toBe("allow");
    }
  });

  test("each generated rule's class is read back from its pattern", () => {
    const tools = COMMAND_TOOL_NAMES.map(keyOf);
    const placed = Object.fromEntries(
      COMMAND_TOOL_NAMES.filter((n) => n !== "HooksManage").map((n) => [n, "draft" as const]),
    );
    const { rules, policy } = expandAuthority(listing(["bun test", "tsc --noEmit"], placed), {
      tools,
      setupFiles: ["exam/x.jsonl", "kit/**"],
    });
    const asks = rules.filter((r) => r.type === "alwaysAsk");
    expect(asks.length).toBeGreaterThan(8 * 13);
    for (const rule of asks) {
      expect([rule.pattern, generatedRuleClass(rule.pattern, policy)]).toEqual([
        rule.pattern,
        rule.class,
      ]);
    }
    // Each kind of ask is among them, a writer's path asks too.
    for (const [pattern, cls] of [
      ["Bash(**git** push**)", "ship"],
      ["RunTests(**npm** pu**)", "ship"],
      ["Bash(**git**alias.**=**)", "ship"],
      ["Bash(** zsh -**)", "draft"],
      ["RunTests(**/bash -**)", "draft"],
      ["RunTests(** bash)", "draft"],
      ["Retry(** cmd /**)", "draft"],
      ["RunPipeline(**x.jsonl**)", "govern"],
      ["Retry(**skills **)", "govern"],
      ["Retry(**skills;**)", "govern"],
      ["Bash(**$**)", "govern"],
      ["RunCommand(**$**)", "govern"],
      ["RunTests(**`**)", "govern"],
      ["Bash(**{**)", "govern"],
      ["Bash(**\\***)", "draft"],
      ["Format(crewhaus.yaml)", "govern"],
      ["Format(exam/x.jsonl)", "govern"],
      ["RunTests(./bun test)", "draft"],
      ["HooksManage", "govern"],
      ["RunBuild", "draft"],
    ] as const) {
      expect([pattern, asks.find((r) => r.pattern === pattern)?.class]).toEqual([pattern, cls]);
    }
    // Every tool a listed command can run with asks over each shell that is handed its script.
    for (const name of LISTED) {
      const patterns = asks.map((r) => r.pattern);
      for (const glob of NAMED_SHELL_PATTERNS) expect(patterns).toContain(`${name}(${glob})`);
    }
    const names = commandReader(NAMED_SHELL_PATTERNS);
    for (const shell of [...SHELL_PROGRAMS, "pwsh", "powershell"]) {
      for (const line of [
        `strace ${shell} -c x`,
        `strace /opt/bin/${shell} -lc x`,
        ...(shell.endsWith("sh") ? [`strace ${shell} +B`] : []),
        `strace ${shell}`,
        `strace /opt/bin/${shell}`,
        `ssh host ${shell}`,
      ]) {
        expect([line, names(commandValue(line))]).toEqual([line, true]);
      }
      for (const line of [
        `strace ${shell} c.sh`,
        `strace a.${shell}`,
        `${shell} a.sh`,
        // The words a program is started with are read one by one as well.
        shell,
        `/bin/${shell}`,
      ]) {
        expect([line, names(commandValue(line))]).toEqual([line, false]);
      }
    }
    // Only a shell's own line asks over a file pattern, `~` or a brace list.
    for (const arg of ["**\\***", "**\\?**", "**[**", "** ~**", "**=~**", "**{**"]) {
      expect([
        arg,
        asks.filter((r) => r.pattern.endsWith(`(${arg})`)).map((r) => r.pattern),
      ]).toEqual([arg, [`Bash(${arg})`]]);
    }
  });

  test("the draft row says that listed commands run on their own only with a tool that runs them", () => {
    const said = (tools: readonly string[]) => {
      const { policy } = expandAuthority(listing(["bun test"]), { tools });
      return authorityView(policy, policy.limits ?? {}).rows.find((r) => r.class === "draft")
        ?.limits;
    };
    const runs = "These commands run on their own: bun test";
    expect(said(["hooksManage"])).not.toContain(runs);
    expect(said(["format"])).not.toContain(runs);
    expect(said(["runTests"])).toContain(runs);
  });

  test("a listed command that one of these asks covers gets no allow, and the preview says it asks", () => {
    const commands = ["bun test", "bun test skills", "strace sh -c", "cp x agent.yaml"];
    const block = listing(commands, { RunTests: "draft" });
    const tools = ["bash", "runTests"];
    const { rules, policy, notes } = expandAuthority(block, { tools, setupFiles: ["agent.yaml"] });
    expect(rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern)).toEqual([
      "Bash(bun test)",
      "Bash(bun test *)",
      "RunTests(bun test)",
      "RunTests(bun test *)",
    ]);
    expect(notes).toEqual(
      commands
        .slice(1)
        .map(
          (command) =>
            `${command} asks each time: it names the harness's own setup or holds text that asks first.`,
        ),
    );
    const row = authorityView(policy, policy.limits ?? {}).rows.find((r) => r.class === "draft");
    expect(row?.limits).toContain("These commands run on their own: bun test");
    expect(row?.limits).toContain(
      "These commands ask each time: bun test skills, strace sh -c, cp x agent.yaml",
    );
  });

  test("a listed command that asks with one tool alone is said to ask there", () => {
    const block = listing(["ls ~/x", "bun test", "/usr/bin/make"], {
      RunCommand: "draft",
      RunTests: "draft",
    });
    const tools = ["bash", "runCommand", "runTests"];
    const { rules, policy, notes } = expandAuthority(block, { tools });
    const allowed = rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern);
    expect(allowed).toContain("RunCommand(ls ~/x)");
    expect(allowed).not.toContain("Bash(ls ~/x)");
    expect(notes).toEqual([
      "ls ~/x asks each time in Bash: it names the harness's own setup or holds text that asks first.",
    ]);
    const said = (view: ReturnType<typeof authorityView>) =>
      view.rows
        .find((r) => r.class === "draft")
        ?.limits.filter((line) => line.startsWith("These commands"));
    expect(said(authorityView(policy, policy.limits ?? {}))).toEqual([
      "These commands run on their own: bun test",
      "These commands ask each time in Bash: ls ~/x",
      "These commands ask each time in RunTests: /usr/bin/make",
    ]);
    // A tool placed in `ship` asks as a whole: the listed commands are said of the others.
    const shipped = expandAuthority(
      { ...block, tools: { Bash: "ship", RunCommand: "draft", RunTests: "draft" } },
      { tools },
    ).policy;
    expect(said(authorityView(shipped, shipped.limits ?? {}))).toEqual([
      "These commands run on their own: ls ~/x, bun test",
      "These commands ask each time in RunTests: /usr/bin/make",
    ]);
  });

  test("each listed command is read once, however many tools run it", () => {
    const names = LISTED.filter((name) => name !== "Bash");
    const block = listing(
      Array.from({ length: 5 }, (_, i) => `tool${i} check`),
      Object.fromEntries(names.map((name) => [name, "draft" as const])),
    );
    const readings = (tools: readonly string[]): number => {
      const { toLowerCase } = String.prototype;
      let count = 0;
      String.prototype.toLowerCase = function (this: string) {
        if (/^tool\d check$/.test(this)) count += 1;
        return toLowerCase.call(this);
      };
      try {
        expect(expandAuthority(block, { tools: tools.map(keyOf) }).rules.length).toBeGreaterThan(9);
      } finally {
        String.prototype.toLowerCase = toLowerCase;
      }
      return count;
    };
    const one = readings(names.slice(0, 1));
    expect(one).toBeGreaterThan(0);
    expect(readings(names)).toBe(one);
  });

  test("a listed command that ends in an option runs on its own only as written", () => {
    const block = listing(["tsc --noEmit", "python -c", "python -m pytest", "tool --mode=fast"]);
    const { rules } = expandAuthority(block, { tools: ["bash"] });
    expect(rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern)).toEqual([
      "Bash(tsc --noEmit)",
      "Bash(python -c)",
      "Bash(python -m pytest)",
      "Bash(python -m pytest *)",
      "Bash(tool --mode=fast)",
      "Bash(tool --mode=fast *)",
    ]);
    const text = (pattern: string) => rules.find((r) => r.pattern === pattern)?.allows;
    expect(text("Bash(tsc --noEmit)")).toBe("Runs tsc --noEmit on its own, exactly as written");
    expect(text("Bash(python -m pytest)")).toBe("Runs python -m pytest on its own");
    // The last word is read without its quotes.
    const quoted = ['python "-c"', "ruby '-e'", "node -'e'", 'tool "--mode=fast"'];
    const byQuote = expandAuthority(listing(quoted), { tools: ["bash"] }).rules;
    expect(byQuote.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern)).toEqual([
      'Bash(python "-c")',
      "Bash(ruby '-e')",
      "Bash(node -'e')",
      'Bash(tool "--mode=fast")',
      'Bash(tool "--mode=fast" *)',
    ]);
    const set = ruleSetOf(block, { tools: ["bash"] });
    for (const [command, decision] of [
      ["tsc --noEmit", "allow"],
      ["tsc --noEmit x", "ask"],
      ["python -c 'x'", "ask"],
      ["python -m pytest a", "allow"],
      ["tool --mode=fast a", "allow"],
    ] as const) {
      expect([command, decide(set, callOf("Bash", { command }))]).toEqual([command, decision]);
    }
  });

  test("a settings allow over one of these asks is a conflict, and the preview marks the ask", () => {
    const tools = ["bash", "runCommand", "runTests", "format"];
    const block = listing(["bun test"], { Format: "draft" });
    const { rules } = expandAuthority(block, { tools });
    const TABLE: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["(git *)", ["ship"]],
      ["(git push origin main)", ["ship"]],
      ["(git -C . push)", ["ship"]],
      ["(npm *)", ["ship"]],
      ["(strace git push *)", ["ship"]],
      // By all the words of a command, wherever the allow's own end.
      ["(gh pr *)", ["ship"]],
      ["(gh pr **)", ["ship"]],
      ["(gh pr m*)", ["ship"]],
      ["(git pu* origin)", ["ship"]],
      ["(crewhaus work *)", ["ship"]],
      ["(yarn npm *)", ["ship"]],
      ["(git config *)", ["ship"]],
      ["(git config set *)", ["ship"]],
      ["(git config --global alias.*)", ["ship"]],
      ["(git -c alias*)", ["ship"]],
      ["(git-push *)", ["ship"]],
      // With options in front of a word.
      ["(git -C *)", ["ship"]],
      ["(git -C . pu* origin)", ["ship"]],
      ["(git -*)", ["ship"]],
      ["(gh -R o/r pr *)", ["ship"]],
      ["(gh pr -R o/r *)", ["ship"]],
      ["(pnpm -r *)", ["ship"]],
      // A wildcard in an option's value, or right behind a word, stands for the words after it.
      ["(gh -R my-org/*)", ["ship"]],
      ["(git -C packages/*)", ["ship"]],
      ["(git --git-dir=/x/*)", ["ship"]],
      ["(yarn workspace*)", ["ship"]],
      ["(git subtree*)", ["ship"]],
      ["(npm run g*)", ["ship"]],
      // Inside the name of a word that runs another command.
      ["(npm r*)", ["ship"]],
      ["(npm ru*)", ["ship"]],
      ["(npm e*)", ["ship"]],
      ["(pnpm e*)", ["ship"]],
      ["(pnpm r*)", ["ship"]],
      ["(yarn w*)", ["ship"]],
      ["(git su*)", ["ship"]],
      ["(git b*)", ["ship"]],
      ["(git -C . sub*)", ["ship"]],
      ["(yarn workspace web e*)", ["ship"]],
      // A program an ask reads a command through: what it runs can't be told.
      ["(bash -c *)", ["ship", "govern"]],
      ["(sudo *)", ["ship", "govern"]],
      ["(env *)", ["ship", "govern"]],
      ["(xargs *)", ["ship", "govern"]],
      ["(eval *)", ["ship", "govern"]],
      ["(timeout 60 *)", ["ship", "govern"]],
      ["(sudo -u me env A=1 *)", ["ship", "govern"]],
      ["(env git*)", ["ship", "govern"]],
      ["(sudo make*)", ["ship", "govern"]],
      ["(sudo git push *)", ["ship"]],
      ["(/usr/bin/env *)", ["ship", "govern"]],
      // Any program of a directory.
      ["(node_modules/.bin/*)", ["ship"]],
      ["(./bin/*)", ["ship"]],
      ["(~/bin/*)", ["ship"]],
      ["(bin/**)", ["ship"]],
      ["(/opt/homebrew**)", ["ship"]],
      ["(bin/gi*)", ["ship"]],
      // The program by a path, at a version and behind other words.
      ["(/usr/bin/git *)", ["ship"]],
      ["(npm@10 *)", ["ship"]],
      ["(env git *)", ["ship"]],
      // Behind a word that runs another command.
      ["(git subtree *)", ["ship"]],
      ["(yarn workspace web *)", ["ship"]],
      ["(npm run *)", ["ship"]],
      ["(git -C . subtree *)", ["ship"]],
      ["(git submodule *)", ["ship"]],
      ["(git submodule --quiet foreach *)", ["ship"]],
      ["(git bisect run *)", ["ship"]],
      ["(yarn workspace web pub*)", ["ship"]],
      ["(pnpm recursive exec *)", ["ship"]],
      ["(gh pr view *)", []],
      ["(gh issue *)", []],
      ["(gh -R o/r issue *)", []],
      ["(git log *)", []],
      ["(git --no-pager log *)", []],
      ["(git -C . status *)", []],
      ["(git -c user.name=x commit *)", []],
      ["(npm test *)", []],
      ["(npm run build *)", []],
      // A word that goes on names what runs, unless a runner or a ship command starts that way.
      ["(npm run test:*)", []],
      ["(bun run lint*)", []],
      ["(yarn run lint:*)", []],
      ["(pnpm run build:*)", []],
      // An option that holds its value takes no other.
      ["(git --git-dir=/x log *)", []],
      ["(git -C. log *)", []],
      ["(gh --repo=o/r issue *)", []],
      ["(npm --prefix=web test *)", []],
      // A runner's own commands that run no other.
      ["(git submodule status *)", []],
      ["(git bisect log *)", []],
      ["(git subtree split *)", []],
      ["(yarn workspace web test *)", []],
      ["(pnpm recursive test *)", []],
      ["(pnpm multi test *)", []],
      ["(pnpm m test *)", []],
      ["(git diff *)", []],
      ["(git add *)", []],
      ["(make*)", []],
      ["(sudo make *)", []],
      ["(env A=1 make *)", []],
      ["(timeout 60 make *)", []],
      ["(bash scripts/*)", []],
      ["(bash scripts/check.sh *)", []],
      ["(bin/check*)", []],
      ["(./gradlew *)", []],
      // A sign behind a `\` is the sign itself.
      ["(git log \\*)", []],
      ["(gh -R my-org\\*)", []],
      // Their `run` starts no other command.
      ["(gh run *)", []],
      ["(gh workflow run *)", []],
      ["(crewhaus run *)", []],
      ["(crewhaus eval run *)", []],
      ["(npm t*)", []],
      ["(yarn test*)", []],
      ["(pnpm build*)", []],
      ["(git log*)", []],
      ["(git st*)", []],
      ["(git com*)", []],
      ["(tsc@5*)", []],
      ["(crewhaus eval *)", []],
      ["(mkdir skills.d *)", []],
      ["(**)", ["ship", "govern"]],
      ["(*)", ["ship", "govern"]],
      ["", ["ship", "govern"]],
      ["(sed ** crewhaus.yaml)", ["govern"]],
      ["(git status)", []],
      ["(bun test *)", []],
      ["(strace *)", []],
    ];
    const read = (pattern: string) => {
      const setting: PermissionRule = { type: "alwaysAllow", pattern, source: "settings" };
      const { rows, conflicts } = previewAuthority(block, { tools }, [setting]);
      const marked = rows.filter((r) => r.overriddenBy !== undefined);
      return {
        // Which ask of each class the conflict names; the tool's own class is the bare ask.
        named: conflictsWith([setting], rules).map((c) => [c.agreement.class, c.agreement.pattern]),
        rows: marked.map((r) => r.rule.pattern),
        preview: conflicts.map((c) => [c.agreement.class, c.agreement.pattern]),
        marked: [...new Set(marked.map((r) => r.class))].filter(
          (c) => c === "ship" || c === "govern",
        ),
      };
    };
    for (const tool of ["Bash", "RunCommand"]) {
      for (const [scope, classes] of TABLE) {
        const { named, preview, marked } = read(`${tool}${scope}`);
        const fixed = named.filter(([cls]) => cls === "ship" || cls === "govern");
        expect([tool, scope, fixed.map(([cls]) => cls)]).toEqual([tool, scope, [...classes]]);
        expect([tool, scope, preview]).toEqual([tool, scope, named]);
        expect([tool, scope, marked]).toEqual([tool, scope, [...classes]]);
        // The rest is the ask for the whole tool, never the one over how a line is written.
        expect(named.filter(([cls]) => cls === "publish")).toEqual([["publish", tool]]);
      }
    }
    // The words of an allow are read once from each place, however many ways lead there.
    const long = `Bash(pnpm ${"m -a ".repeat(60)}m test*)`;
    expect(read(long).named).toEqual([["publish", "Bash"]]);
    // An allow whose tool is a pattern is compared by its own text too.
    expect(read("Ba*(sudo *)").named.map(([cls]) => cls)).toEqual(["ship", "govern", "publish"]);
    expect(read("Ba*(strace git push *)").named).toEqual([
      ["ship", "Bash(**git** push**)"],
      ["publish", "Bash"],
    ]);
    // The preview marks an ask over how a line is written only under an allow for every call.
    expect(read("Bash(bun test *)").rows).toEqual(["Bash"]);
    expect(read("Bash(**)").rows).toContain("Bash(**$**)");
    // A pattern for the programs of a directory is compared by their names.
    for (const [scope, ask] of [["/usr/lib/git-core/git-*", "**git-push**"]]) {
      expect(read(`RunCommand(${scope})`).named).toEqual([
        ["ship", `RunCommand(${ask})`],
        ["publish", "RunCommand"],
      ]);
    }
    expect(read("RunTests(git *)").named).toEqual([
      ["ship", "RunTests(**git** push**)"],
      ["publish", "RunTests"],
    ]);
    // `Format` writes the paths it is given: those are compared as paths.
    expect(read("Format(skills/**)").named).toEqual([
      ["govern", "Format(skills/**)"],
      ["draft", "Format"],
    ]);
    expect(read("Format(.)").named).toEqual([
      ["govern", "Format(crewhaus.yaml)"],
      ["draft", "Format"],
    ]);
    expect(read("Format(src/**)").named).toEqual([["draft", "Format"]]);
    expect(read("Format(git *)").named).toEqual([
      ["ship", "Format(**git** push**)"],
      ["draft", "Format"],
    ]);
  }, 60_000); // each of some forty settings is compared with every generated rule of four tools, twice

  test("a settings allow is reported as ship exactly when it covers a ship command's line", () => {
    const { rules } = expandAuthority(listing(["bun test"]), { tools: ["bash", "runCommand"] });
    const ships = rules.filter((r) => r.class === "ship");
    // Each family's command plain, by a path, and behind each program the matcher reads through,
    // alone and with a word after it. The allows are cut from the ship program on.
    const OWN_WORDS: Readonly<Record<string, string>> = {
      timeout: "timeout 60",
      nice: "nice -n 5",
    };
    const frames: ReadonlyArray<readonly [string, string]> = [
      ["", ""],
      ["/usr/bin/", ""],
      ["node_modules/.bin/", ""],
      ...WRAPPER_PROGRAMS.map((name) => [`${OWN_WORDS[name] ?? name} `, ""] as const),
      ...SHELL_PROGRAMS.map((name) => [`${name} -c '`, "'"] as const),
    ];
    const lines = frames.flatMap(([before, after]) =>
      SHIP_COMMAND_FAMILIES.flatMap((family) =>
        ["", " x"].map((more) => `${before}${family.join(" ")}${more}${after}`),
      ),
    );
    let seed = 90_089;
    console.log(`settings allows: seed ${seed}`);
    const next = (below: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * below);
    };
    const allows = new Set<string>();
    while (allows.size < 400) {
      const [before, after] = frames[next(frames.length)] ?? ["", ""];
      const words = [...(SHIP_COMMAND_FAMILIES[next(SHIP_COMMAND_FAMILIES.length)] ?? [])];
      const at = next(words.length);
      const word = words[at] ?? "";
      const how = next(4);
      if (how === 0) {
        // Cut inside a word, or right behind it.
        const kept = [...words.slice(0, at), word.slice(0, 1 + next(word.length))];
        allows.add(`${before}${kept.join(" ")}*${after}`);
      } else if (how === 1) {
        words[at] = "*";
        allows.add(`${before}${words.join(" ")}${after}`);
      } else if (how === 2) {
        allows.add(`${before}${words.slice(0, at + 1).join(" ")} *${after}`);
      } else {
        // Another command of the same program.
        const other = [...words.slice(0, Math.max(at, 1)), "status"];
        allows.add(`${before}${other.join(" ")}${next(2) === 0 ? " *" : ""}${after}`);
      }
    }
    const counts = { covered: 0, quiet: 0 };
    for (const allow of allows) {
      const tool = next(2) === 0 ? "Bash" : "RunCommand";
      const rule = compilePattern(`${tool}(${allow})`);
      const covered = lines.some((line) =>
        matchesPattern(
          rule,
          tool,
          {},
          { polarity: "allow", operativeValues: [{ kind: "command", canonical: [line] }] },
        ),
      );
      counts[covered ? "covered" : "quiet"] += 1;
      const setting: PermissionRule = {
        type: "alwaysAllow",
        pattern: `${tool}(${allow})`,
        source: "settings",
      };
      expect([tool, allow, conflictsWith([setting], ships).length > 0]).toEqual([
        tool,
        allow,
        covered,
      ]);
    }
    expect(counts.covered).toBeGreaterThan(200);
    expect(counts.quiet).toBeGreaterThan(40);
  }, 60_000); // four hundred settings, each compared with some nine hundred lines and the ship asks
});
