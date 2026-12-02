/**
 * `@crewhaus/permission-engine/authority` (#514, #517): every tool's class, the presets, the
 * rules an agreement writes, the preview and its conflicts, and the codegen twin.
 */
import { describe, expect, test } from "bun:test";
import { DECISION_ACTION_CLASSES } from "@crewhaus/control-contract";
import { BUILTIN_TOOLS, ACTION_CLASSES as CATEGORY_CLASSES } from "@crewhaus/tool-categories";
import { derivedActionClass } from "@crewhaus/tool-registry-manifest";
import { TOOL_FLAGS } from "@crewhaus/tool-registry-manifest/flags";
import { type PermissionRule, emptyRuleSet, evaluateWithReason } from "../index";
import {
  ACTION_CLASSES,
  NO_AGREEMENT_ROW,
  PRESETS,
  actionClassOf,
  agreementOfRecord,
  authorityView,
  conflictsWith,
  decisionPolicyLiteral,
  decisionText,
  expandAuthority,
  generatedRuleClass,
  levelFor,
  previewAuthority,
  renderDecisionPolicyField,
  resolveActionClass,
  shipCommandFamilyOf,
} from "./index";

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
      { preset: "prepare", classes: { draft: { commands: ["bun test"] } } },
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
        classes: { draft: { policy: "auto", commands: ["crewhaus work", "bun test"] } },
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
      { classes: { draft: { policy: "auto", commands: ["git", "bun test"] } } },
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
    expect(row("draft")).toMatchObject({
      limits: [
        "Writes in the workspace on its own",
        "Only these commands run on their own: bun test",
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
