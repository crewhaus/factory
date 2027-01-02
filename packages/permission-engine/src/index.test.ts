import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_BOOKKEEPING_RULES,
  BUILTIN_DEFAULT_RULES,
  DISPLAY_CONTROL_RE,
  type EvaluateOptions,
  type JustificationJudge,
  MAX_INPUT_DEPTH,
  PermissionConfigError,
  type PermissionRule,
  RULE_BASED_JUDGE_MODEL,
  type RuleSet,
  type ToolCallContext,
  __resetRuleBasedJudgeWarningForTests,
  appendSettingsRule,
  emptyRuleSet,
  escapeDisplayControls,
  evaluate,
  evaluateJustification,
  evaluateWithReason,
  loadSettingsRules,
  parsePermissionsConfig,
  ruleBasedJustificationJudge,
  tagRules,
} from "./index";

const readCall: ToolCallContext = {
  toolName: "Read",
  input: { path: "x" },
  readOnly: true,
  destructive: false,
};
const bashRm: ToolCallContext = {
  toolName: "Bash",
  input: { command: "rm -rf /tmp/foo" },
  readOnly: false,
  destructive: true,
};
const bashLs: ToolCallContext = {
  toolName: "Bash",
  input: { command: "ls" },
  readOnly: false,
  destructive: true,
};
const writeCall: ToolCallContext = {
  toolName: "Write",
  input: { file_path: "/tmp/x" },
  readOnly: false,
  destructive: true,
};

function rule(
  type: PermissionRule["type"],
  pattern: string,
  source: PermissionRule["source"] = "yaml",
): PermissionRule {
  return { type, pattern, source };
}

describe("escapeDisplayControls", () => {
  test("each control is written as an escape, in lowercase hex", () => {
    for (const [raw, shown] of [
      ["\u0000", "\\u0000"],
      ["\u001b", "\\u001b"],
      ["\n", "\\u000a"],
      ["\t", "\\u0009"],
      ["\u007f", "\\u007f"],
      ["\u009b", "\\u009b"],
      ["\u202e", "\\u202e"],
      ["\u200b", "\\u200b"],
      ["\u034f", "\\u034f"],
      ["\u{E0041}", "\\u{e0041}"],
    ] as const) {
      expect(escapeDisplayControls(`a${raw}b${raw}`)).toBe(`a${shown}b${shown}`);
      expect(DISPLAY_CONTROL_RE.test(escapeDisplayControls(raw))).toBe(false);
    }
  });

  test("`keep` keeps what it names and nothing else", () => {
    expect(escapeDisplayControls("a\tb\nc\u202ed", "\t")).toBe("a\tb\\u000ac\\u202ed");
  });

  test("ordinary text, an emoji with its selector and other scripts stay, also in a second pass", () => {
    for (const text of [
      "",
      "run_01 caf\u00e9 \\u202e",
      "ok\u2764\ufe0f",
      "\u0633\u0644\u0627\u0645",
    ]) {
      expect(escapeDisplayControls(text)).toBe(text);
    }
    const once = escapeDisplayControls("x\u009b31m\u{E0041}");
    expect(escapeDisplayControls(once)).toBe(once);
  });
});

describe("evaluate — modes", () => {
  test("bypass always allows", () => {
    expect(evaluate(bashRm, "bypass", emptyRuleSet)).toBe("allow");
    expect(evaluate(writeCall, "bypass", emptyRuleSet)).toBe("allow");
  });

  test("plan allows read-only, denies everything else (rules ignored)", () => {
    expect(evaluate(readCall, "plan", emptyRuleSet)).toBe("allow");
    expect(evaluate(writeCall, "plan", emptyRuleSet)).toBe("deny");
    // Even a permissive rule cannot override plan mode's no-write rule.
    const allowAllRules: RuleSet = {
      ...emptyRuleSet,
      yaml: [rule("alwaysAllow", "*")],
    };
    expect(evaluate(writeCall, "plan", allowAllRules)).toBe("deny");
  });

  test("default falls back to ask when no rule matches", () => {
    expect(evaluate(readCall, "default", emptyRuleSet)).toBe("ask");
    expect(evaluate(writeCall, "default", emptyRuleSet)).toBe("ask");
  });

  test("auto auto-allows read-only and asks for destructive when no rule matches", () => {
    expect(evaluate(readCall, "auto", emptyRuleSet)).toBe("allow");
    expect(evaluate(bashLs, "auto", emptyRuleSet)).toBe("ask");
  });
});

describe("evaluate — rule types", () => {
  test("alwaysAllow matches → allow", () => {
    const rs: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAllow", "Read")] };
    expect(evaluate(readCall, "default", rs)).toBe("allow");
  });

  test("alwaysDeny matches → deny", () => {
    // `**` glob crosses `/`, so this matches `rm -rf /tmp/foo`.
    const rs: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysDeny", "Bash(rm**)")] };
    expect(evaluate(bashRm, "default", rs)).toBe("deny");
  });

  test("alwaysAsk matches → ask", () => {
    const rs: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAsk", "Bash(*)")] };
    expect(evaluate(bashLs, "default", rs)).toBe("ask");
  });

  test("a malformed alwaysAllow is skipped (a broken grant is not honored)", () => {
    const rs: RuleSet = {
      ...emptyRuleSet,
      yaml: [rule("alwaysAllow", "Bash(unclosed"), rule("alwaysAllow", "Read")],
    };
    // First rule errors → skipped (fail closed: no grant); second matches → allow.
    expect(evaluate(readCall, "default", rs)).toBe("allow");
  });

  // SECURITY: a malformed guard rule must NOT silently fail open. An attacker
  // who can influence a sub-agent definition could otherwise ship a deny whose
  // pattern fails to compile and watch it get dropped.
  test("a malformed alwaysDeny fails CLOSED (gates instead of being dropped)", () => {
    const rs: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysDeny", "Bash(unclosed")] };
    expect(evaluate(bashRm, "default", rs)).toBe("deny");
  });

  test("a malformed alwaysAsk fails CLOSED (gates instead of being dropped)", () => {
    const rs: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAsk", "Bash(unclosed")] };
    expect(evaluate(bashLs, "default", rs)).toBe("ask");
  });
});

describe("T9 — rule precedence", () => {
  test("settings (deny) beats yaml (allow): higher source wins", () => {
    const rs: RuleSet = {
      ...emptyRuleSet,
      settings: [rule("alwaysDeny", "Bash(*)", "settings")],
      yaml: [rule("alwaysAllow", "Bash(*)", "yaml")],
    };
    expect(evaluate(bashLs, "default", rs)).toBe("deny");
  });

  test("flag (allow) beats settings (deny)", () => {
    const rs: RuleSet = {
      ...emptyRuleSet,
      flag: [rule("alwaysAllow", "Bash(*)", "flag")],
      settings: [rule("alwaysDeny", "Bash(*)", "settings")],
    };
    expect(evaluate(bashLs, "default", rs)).toBe("allow");
  });

  test("hook decision overrides builtin default", () => {
    const rs: RuleSet = {
      ...emptyRuleSet,
      hooks: [rule("alwaysDeny", "Read", "hook")],
      builtin: [...BUILTIN_DEFAULT_RULES],
    };
    expect(evaluate(readCall, "default", rs)).toBe("deny");
  });

  test("first rule within a source wins over later rules in same source", () => {
    const rs: RuleSet = {
      ...emptyRuleSet,
      yaml: [
        rule("alwaysAllow", "Bash(ls)"),
        rule("alwaysDeny", "Bash(*)"), // would also match, but loses to first
      ],
    };
    expect(evaluate(bashLs, "default", rs)).toBe("allow");
  });

  // Regression — issue #17. A catch-all `Bash(**)` compiled to a regex that
  // only matched "" or a string starting with "/", so the rule never fired and
  // the decision fell through to the mode default. In `auto` a non-destructive
  // Bash call falls through to ALLOW, which makes the difference visible.
  test("a catch-all alwaysAsk Bash(**) actually gates (#17)", () => {
    const call: ToolCallContext = {
      toolName: "Bash",
      input: { command: "echo hi" },
      readOnly: false,
      destructive: false,
    };
    expect(evaluate(call, "auto", emptyRuleSet)).toBe("allow"); // no rule → fallback
    const rs: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAsk", "Bash(**)")] };
    expect(evaluate(call, "auto", rs)).toBe("ask");
    expect(evaluate(bashLs, "default", rs)).toBe("ask");
  });

  // Regression — the builtin floor is written with `**` precisely so it catches
  // arguments containing "/". A newline must not slip past it either.
  test("builtin Bash(rm**) floor fires on a multi-line command (#17)", () => {
    const call: ToolCallContext = {
      toolName: "Bash",
      input: { command: "rm -rf /tmp/foo\necho done" },
      readOnly: false,
      destructive: false,
    };
    const rs: RuleSet = { ...emptyRuleSet, builtin: [...BUILTIN_DEFAULT_RULES] };
    expect(evaluate(call, "auto", rs)).toBe("ask");
  });

  test("property: random RuleSet — decision matches highest-priority matching source", () => {
    const tools = ["Read", "Bash", "Write"];
    const types: PermissionRule["type"][] = ["alwaysAllow", "alwaysDeny", "alwaysAsk"];
    const sources: PermissionRule["source"][] = ["flag", "settings", "yaml", "hook", "builtin"];
    const sourceKeyMap = {
      flag: "flag",
      settings: "settings",
      yaml: "yaml",
      hook: "hooks",
      builtin: "builtin",
    } as const;

    for (let trial = 0; trial < 200; trial++) {
      const ruleCount = 1 + Math.floor(Math.random() * 8);
      const all: PermissionRule[] = [];
      for (let i = 0; i < ruleCount; i++) {
        const tool = tools[Math.floor(Math.random() * tools.length)] as string;
        const t = types[Math.floor(Math.random() * types.length)] as PermissionRule["type"];
        const s = sources[Math.floor(Math.random() * sources.length)] as PermissionRule["source"];
        all.push({ type: t, pattern: tool, source: s });
      }

      const rs: RuleSet = {
        flag: all.filter((r) => r.source === "flag"),
        settings: all.filter((r) => r.source === "settings"),
        yaml: all.filter((r) => r.source === "yaml"),
        hooks: all.filter((r) => r.source === "hook"),
        builtin: all.filter((r) => r.source === "builtin"),
      };
      const target = tools[Math.floor(Math.random() * tools.length)] as string;

      // Compute oracle: walk the priority order ourselves.
      const priority: PermissionRule["source"][] = ["flag", "settings", "yaml", "hook", "builtin"];
      let oracle: ReturnType<typeof evaluate> = "ask"; // default fallback
      for (const src of priority) {
        const list = rs[sourceKeyMap[src]];
        const match = list.find((r) => r.pattern === target);
        if (match) {
          oracle =
            match.type === "alwaysAllow" ? "allow" : match.type === "alwaysDeny" ? "deny" : "ask";
          break;
        }
      }

      const call: ToolCallContext = {
        toolName: target,
        input: {},
        readOnly: false,
        destructive: false,
      };
      const decision = evaluate(call, "default", rs);
      expect(decision).toBe(oracle);
    }
  });
});

describe("parsePermissionsConfig — happy path", () => {
  test("parses mode + rules", () => {
    const out = parsePermissionsConfig(
      {
        mode: "auto",
        rules: [
          { type: "alwaysAllow", pattern: "Read" },
          { type: "alwaysDeny", pattern: "Bash(rm *)" },
        ],
      },
      "yaml",
    );
    expect(out.mode).toBe("auto");
    expect(out.rules).toHaveLength(2);
  });

  test("undefined / null → empty rules", () => {
    expect(parsePermissionsConfig(undefined, "yaml")).toEqual({ rules: [] });
    expect(parsePermissionsConfig(null, "yaml")).toEqual({ rules: [] });
  });

  test("rejects unknown rule type", () => {
    expect(() =>
      parsePermissionsConfig({ rules: [{ type: "neverAllow", pattern: "x" }] }, "yaml"),
    ).toThrow(PermissionConfigError);
  });

  test("rejects unknown top-level keys (strict)", () => {
    expect(() => parsePermissionsConfig({ extra: 1 }, "yaml")).toThrow(PermissionConfigError);
  });
});

describe("T8 — bypass mode security lockdown", () => {
  test("rejects mode: bypass from yaml source", () => {
    expect(() => parsePermissionsConfig({ mode: "bypass", rules: [] }, "yaml")).toThrow(
      PermissionConfigError,
    );
    expect(() => parsePermissionsConfig({ mode: "bypass", rules: [] }, "yaml")).toThrow(
      /bypass mode cannot be set from yaml/,
    );
  });

  test("rejects mode: bypass from settings source", () => {
    expect(() => parsePermissionsConfig({ mode: "bypass", rules: [] }, "settings")).toThrow(
      PermissionConfigError,
    );
    expect(() => parsePermissionsConfig({ mode: "bypass", rules: [] }, "settings")).toThrow(
      /bypass mode cannot be set from settings/,
    );
  });

  test("the schema's mode enum does NOT include 'bypass' (defense in depth)", () => {
    // Even if the explicit string-check at the top of parsePermissionsConfig were
    // bypassed (e.g. via a clever Object.create(null) shape), the Zod enum would
    // still reject it. We assert by trying a shape where `mode` is a frozen string
    // primitive — both layers should still reject.
    const maliciousShape = Object.create(null) as { mode: string };
    maliciousShape.mode = "bypass";
    expect(() => parsePermissionsConfig(maliciousShape, "yaml")).toThrow(PermissionConfigError);
  });

  test("bypass IS a legal runtime mode for evaluate() — it just can't enter via config", () => {
    expect(evaluate(bashRm, "bypass", emptyRuleSet)).toBe("allow");
  });
});

describe("tagRules", () => {
  test("attaches source to each rule", () => {
    const out = tagRules(
      [
        { type: "alwaysAllow", pattern: "Read" },
        { type: "alwaysDeny", pattern: "Bash(rm *)" },
      ],
      "yaml",
    );
    expect(out[0]?.source).toBe("yaml");
    expect(out[1]?.source).toBe("yaml");
  });
});

describe("Section 18 — requiresSandbox floor", () => {
  const pythonCall: ToolCallContext = {
    toolName: "Python",
    input: { code: "print('hi')" },
    readOnly: false,
    destructive: true,
    requiresSandbox: true,
  };

  test("denies in default mode when no rule + no sandbox", () => {
    const r = evaluateWithReason(pythonCall, "default", emptyRuleSet);
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("requires a sandbox");
  });

  test("denies even with rule when sandbox not available", () => {
    const rules: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAllow", "Python")] };
    const r = evaluateWithReason(pythonCall, "default", rules, { sandboxAvailable: false });
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("requires a sandbox");
  });

  test("denies in default mode with sandbox but no allow rule", () => {
    const r = evaluateWithReason(pythonCall, "default", emptyRuleSet, {
      sandboxAvailable: true,
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("alwaysAllow rule");
  });

  test("allows when sandbox available AND alwaysAllow matches", () => {
    const rules: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAllow", "Python")] };
    const r = evaluateWithReason(pythonCall, "default", rules, { sandboxAvailable: true });
    expect(r.decision).toBe("allow");
  });

  test("denies when sandbox available but alwaysAsk matches (ask is not allow)", () => {
    const rules: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAsk", "Python")] };
    const r = evaluateWithReason(pythonCall, "default", rules, { sandboxAvailable: true });
    expect(r.decision).toBe("deny");
  });

  test("auto mode still applies floor — denies without alwaysAllow even when destructive auto-asks would say ask", () => {
    const r = evaluateWithReason(pythonCall, "auto", emptyRuleSet, { sandboxAvailable: true });
    expect(r.decision).toBe("deny");
  });

  test("plan mode unaffected by sandbox floor — still denies non-readOnly", () => {
    const r = evaluateWithReason(pythonCall, "plan", emptyRuleSet, { sandboxAvailable: true });
    expect(r.decision).toBe("deny");
  });

  test("bypass mode unaffected — bypass is a deliberate operator override", () => {
    const r = evaluateWithReason(pythonCall, "bypass", emptyRuleSet);
    expect(r.decision).toBe("allow");
  });

  test("non-sandbox tools unaffected by sandboxAvailable=false", () => {
    const r = evaluateWithReason(readCall, "default", emptyRuleSet, {
      sandboxAvailable: false,
    });
    // readCall doesn't set requiresSandbox; floor doesn't apply.
    expect(r.decision).toBe("ask");
  });
});

describe("0.8.0 — the runtime-state floor (protectedRoots)", () => {
  // What the runtime hands the floor: its session-log root and proofs root,
  // absolute and workspace-relative (design/0.8.0-provability-release.md §5.2).
  const ROOTS = [
    "/srv/ws/.crewhaus/sessions",
    "/srv/ws/.crewhaus/proofs",
    ".crewhaus/sessions",
    ".crewhaus/proofs",
  ];
  const writeTo = (rel: string, over: Partial<ToolCallContext> = {}): ToolCallContext => ({
    toolName: "Write",
    input: { path: rel, content: "x" },
    operativeValues: [{ kind: "path", canonical: [rel, `/srv/ws/${rel}`] }],
    readOnly: false,
    destructive: true,
    ...over,
  });
  const LOG = ".crewhaus/sessions/sess_00000000000000aa.jsonl";
  const allowEverywhere: RuleSet = {
    ...emptyRuleSet,
    flag: [rule("alwaysAllow", "Write", "flag")],
    settings: [rule("alwaysAllow", "Write(**)", "settings")],
    yaml: [rule("alwaysAllow", "Write(**)")],
  };

  test("a write into the session logs is denied whatever a rule allows, in default, auto and plan", () => {
    for (const mode of ["default", "auto", "plan"] as const) {
      const r = evaluateWithReason(writeTo(LOG), mode, allowEverywhere, { protectedRoots: ROOTS });
      expect(r.decision).toBe("deny");
      expect(r.reason).toContain("the runtime keeps its own record of the run");
    }
  });

  test("the proof bundles and artifacts are walled off the same way, the roots themselves included", () => {
    for (const rel of [
      ".crewhaus/proofs/support-bot/sess_00000000000000aa/turn-1.json",
      ".crewhaus/proofs/support-bot/artifacts/prf_0123456789abcdef.json",
      ".crewhaus/sessions",
    ]) {
      const r = evaluateWithReason(writeTo(rel), "auto", allowEverywhere, {
        protectedRoots: ROOTS,
      });
      expect(r.decision).toBe("deny");
    }
  });

  test("every spelling counts: an absolute path, a symlinked one, a case the filesystem folds", () => {
    const absolute: ToolCallContext = {
      ...writeTo(LOG),
      operativeValues: [{ kind: "path", canonical: [`/srv/ws/${LOG}`], outsideWorkspace: true }],
    };
    expect(
      evaluateWithReason(absolute, "auto", allowEverywhere, { protectedRoots: ROOTS }).decision,
    ).toBe("deny");
    const viaLink: ToolCallContext = {
      ...writeTo("logs/sess.jsonl"),
      operativeValues: [
        { kind: "path", canonical: [LOG, `/srv/ws/${LOG}`], spellings: ["logs/sess.jsonl"] },
      ],
    };
    expect(
      evaluateWithReason(viaLink, "auto", allowEverywhere, { protectedRoots: ROOTS }).decision,
    ).toBe("deny");
    const shouted: ToolCallContext = {
      ...writeTo(".CREWHAUS/Sessions/x.jsonl"),
      operativeValues: [
        { kind: "path", canonical: [".CREWHAUS/Sessions/x.jsonl"], caseInsensitive: true },
      ],
    };
    expect(
      evaluateWithReason(shouted, "auto", allowEverywhere, { protectedRoots: ROOTS }).decision,
    ).toBe("deny");
  });

  test("an extract or a patch: a destination inside a root is denied here; the workspace root is the tool's to check", () => {
    // ArchiveExtract's destination and GitApplyPatch's cwd are walked
    // (`beneath: "all"`). Named inside the session logs, the floor denies.
    const extractInto = (dest: string): ToolCallContext => ({
      toolName: "ArchiveExtract",
      input: { archive: "a.tar", destination: dest },
      operativeValues: [
        { kind: "path", canonical: ["a.tar", "/srv/ws/a.tar"] },
        {
          kind: "path",
          canonical: [dest, `/srv/ws/${dest}`],
          beneath: [`${dest}/`, `/srv/ws/${dest}/`],
        },
      ],
      readOnly: false,
      destructive: true,
    });
    const rules: RuleSet = {
      ...emptyRuleSet,
      flag: [rule("alwaysAllow", "ArchiveExtract", "flag")],
    };
    expect(
      evaluateWithReason(extractInto(".crewhaus/sessions/unpacked"), "auto", rules, {
        protectedRoots: ROOTS,
      }).decision,
    ).toBe("deny");
    // Named at the WORKSPACE ROOT, the floor cannot tell a write that lands
    // in a root from one that does not — a patch's files, an archive's
    // members — and a git pathspec or a patch's `cwd` defaults to `.`, so it
    // leaves the call to the rules, and the tool checks its own targets
    // against the roots the runtime hands it on the bridge (tool-safety
    // `protectedRootsOf`).
    const patchAtRoot: ToolCallContext = {
      toolName: "GitApplyPatch",
      input: { cwd: ".", patch: "…" },
      operativeValues: [{ kind: "path", canonical: [".", "/srv/ws"], beneath: ["", "/srv/ws/"] }],
      readOnly: false,
      destructive: true,
    };
    const patchRules: RuleSet = {
      ...emptyRuleSet,
      flag: [rule("alwaysAllow", "GitApplyPatch", "flag")],
    };
    expect(
      evaluateWithReason(patchAtRoot, "auto", patchRules, { protectedRoots: ROOTS }).decision,
    ).toBe("allow");
    // Named at a workspace directory that HOLDS a root, everything beneath
    // it is the call's: `.crewhaus` holds the session logs.
    const above = evaluateWithReason(extractInto(".crewhaus"), "auto", rules, {
      protectedRoots: ROOTS,
    });
    expect(above.decision).toBe("deny");
    expect(above.reason).toBe(
      "`ArchiveExtract` is not read-only and acts on everything beneath `.crewhaus`, where the runtime keeps its own record of the run (session logs, spilled tool results, proof bundles) or the files that control it (the harness's run files, settings, gate records, environment files, compiled bundle and dependencies, Hangar's directory) — no rule can allow that",
    );
  });

  test("a writer that acts beneath a directory holding a root is denied: StateImport and StoreMigrate cannot fill the logs from `.crewhaus` (I12)", () => {
    // What the runtime hands the floor for a `beneath: "all"` path field:
    // the directory's spellings, and the prefixes everything under it starts with.
    const beneath = (dir: string) => ({
      kind: "path" as const,
      canonical: [dir, `/srv/ws/${dir}`],
      beneath: [`${dir}/`, `./${dir}/`, `/srv/ws/${dir}/`],
    });
    const rules: RuleSet = {
      ...emptyRuleSet,
      flag: [
        rule("alwaysAllow", "StateImport", "flag"),
        rule("alwaysAllow", "StoreMigrate", "flag"),
      ],
    };
    // StateImport {stateDir: ".crewhaus", files: [sessions/<sid>.jsonl]}.
    const stateImport: ToolCallContext = {
      toolName: "StateImport",
      input: { stateDir: ".crewhaus", mode: "merge" },
      operativeValues: [beneath(".crewhaus")],
      readOnly: false,
      destructive: true,
    };
    // StoreMigrate {dir: "fake", to: ".crewhaus"}.
    const storeMigrate: ToolCallContext = {
      toolName: "StoreMigrate",
      input: { dir: "fake", to: ".crewhaus" },
      operativeValues: [beneath("fake"), beneath(".crewhaus")],
      readOnly: false,
      destructive: true,
    };
    for (const call of [stateImport, storeMigrate]) {
      for (const mode of ["default", "auto"] as const) {
        const r = evaluateWithReason(call, mode, rules, { protectedRoots: ROOTS });
        expect({ tool: call.toolName, mode, decision: r.decision }).toEqual({
          tool: call.toolName,
          mode,
          decision: "deny",
        });
        expect(r.reason).toContain("acts on everything beneath `.crewhaus`");
      }
    }
    // A case the filesystem folds is the same directory.
    const shouted: ToolCallContext = {
      ...stateImport,
      operativeValues: [{ ...beneath(".CREWHAUS"), caseInsensitive: true }],
    };
    expect(evaluateWithReason(shouted, "auto", rules, { protectedRoots: ROOTS }).decision).toBe(
      "deny",
    );
  });

  test("acting beneath the workspace root, a sibling, or a directory read alone is not the floor's", () => {
    const rules: RuleSet = { ...emptyRuleSet, flag: [rule("alwaysAllow", "*", "flag")] };
    const call = (operativeValues: ToolCallContext["operativeValues"]): ToolCallContext => ({
      toolName: "StoreMigrate",
      input: {},
      ...(operativeValues !== undefined ? { operativeValues } : {}),
      readOnly: false,
      destructive: true,
    });
    for (const values of [
      // GitAdd / GitCommit / StoreMigrate's own default: the workspace root.
      [{ kind: "path" as const, canonical: [".", "/srv/ws"], beneath: ["", "./", "/srv/ws/"] }],
      // A sibling of the record, and the store a KvSet works in.
      [{ kind: "path" as const, canonical: [".crewhaus/state"], beneath: [".crewhaus/state/"] }],
      [{ kind: "path" as const, canonical: ["src"], beneath: ["src/", "/srv/ws/src/"] }],
      // `.crewhaus` named as itself alone (TempDir without `clear`): no `beneath`.
      [{ kind: "path" as const, canonical: [".crewhaus", "/srv/ws/.crewhaus"] }],
      // A walk that skips hidden names never opens `.crewhaus` under `a`.
      [
        {
          kind: "path" as const,
          canonical: ["a"],
          beneath: ["a/"],
          beneathSkipsHidden: true,
        },
      ],
    ]) {
      expect(
        evaluateWithReason(call(values), "auto", rules, {
          protectedRoots: [...ROOTS, "a/.crewhaus/sessions"],
        }).decision,
      ).toBe("allow");
    }
    // An absolute-only root (sessions kept outside the workspace) is read
    // inside alone: no workspace directory holds it.
    expect(
      evaluateWithReason(
        call([{ kind: "path", canonical: ["/var/x"], beneath: ["/var/x/"] }]),
        "auto",
        rules,
        { protectedRoots: ["/var/x/sessions"] },
      ).decision,
    ).toBe("allow");
  });

  test("Windows spellings: a drive path is absolute, so the workspace root is still the rules' (I2, round 3)", () => {
    // What runtimeStateRoots hands the floor on Windows (path.win32), and
    // what the runtime's canonicaliser spells the workspace root as there:
    // `[".", toPosix(realpath)]`, its prefixes `["", "./", "C:/srv/ws/"]`.
    const WIN_ROOTS = [
      "C:\\srv\\ws\\.crewhaus\\sessions",
      "C:\\srv\\ws\\.crewhaus\\tool-results",
      "C:\\srv\\ws\\.crewhaus\\proofs",
      ".crewhaus\\sessions",
      ".crewhaus\\tool-results",
      ".crewhaus\\proofs",
    ];
    const rules: RuleSet = { ...emptyRuleSet, flag: [rule("alwaysAllow", "*", "flag")] };
    const at = (
      toolName: string,
      operativeValues: NonNullable<ToolCallContext["operativeValues"]>,
    ): ToolCallContext => ({
      toolName,
      input: {},
      operativeValues,
      readOnly: false,
      destructive: true,
    });
    const workspaceRoot = {
      kind: "path" as const,
      canonical: [".", "C:/srv/ws"],
      beneath: ["", "./", "C:/srv/ws/"],
      caseInsensitive: true,
    };
    // GitCommit with no paths, GitAdd `.`, Lint, Format, Typecheck: each
    // acts beneath the workspace root, in default and auto mode alike.
    for (const tool of ["GitCommit", "GitAdd", "Lint", "Format", "Typecheck", "CopyPath"]) {
      for (const mode of ["default", "auto"] as const) {
        const r = evaluateWithReason(at(tool, [workspaceRoot]), mode, rules, {
          protectedRoots: WIN_ROOTS,
        });
        expect({ tool, mode, decision: r.decision, reason: r.reason }).toEqual({
          tool,
          mode,
          decision: "allow",
          reason: undefined,
        });
      }
    }
    // A different drive, its root outside the workspace: read inside alone.
    expect(
      evaluateWithReason(
        at("StoreMigrate", [
          { kind: "path", canonical: ["D:/x"], beneath: ["D:/x/"], caseInsensitive: true },
        ]),
        "auto",
        rules,
        { protectedRoots: ["D:\\x\\sessions"] },
      ).decision,
    ).toBe("allow");
    // The floor itself holds on Windows: `.crewhaus` named beneath ...
    const crewhaus = evaluateWithReason(
      at("StateImport", [
        {
          kind: "path",
          canonical: [".crewhaus", "C:/srv/ws/.crewhaus"],
          beneath: [".crewhaus/", "./.crewhaus/", "C:/srv/ws/.crewhaus/"],
          caseInsensitive: true,
        },
      ]),
      "auto",
      rules,
      { protectedRoots: WIN_ROOTS },
    );
    expect(crewhaus.decision).toBe("deny");
    expect(crewhaus.reason).toContain("acts on everything beneath `.crewhaus`");
    // ... and a write into a root, by its drive spelling in any case or a
    // `..` that cannot climb past the drive (`C:\..` is `C:\`).
    for (const spelled of [
      "C:/srv/ws/.crewhaus/sessions/sess_00000000000000aa.jsonl",
      "c:\\SRV\\ws\\.crewhaus\\Sessions\\x.jsonl",
      "C:/../../srv/ws/.crewhaus/proofs/x.json",
    ]) {
      const write: ToolCallContext = {
        toolName: "Write",
        input: { path: spelled, content: "x" },
        operativeValues: [
          { kind: "path", canonical: [spelled], outsideWorkspace: true, caseInsensitive: true },
        ],
        readOnly: false,
        destructive: true,
      };
      expect({
        spelled,
        decision: evaluateWithReason(write, "auto", rules, { protectedRoots: WIN_ROOTS }).decision,
      }).toEqual({
        spelled,
        decision: "deny",
      });
    }
    // On POSIX a name `C:` is a directory: `C:/../` climbs back out of it,
    // read from a tool's input strings as written.
    const mcpWrite: ToolCallContext = {
      toolName: "mcp__fs__write_file",
      input: { path: `C:/../${LOG}`, content: "x" },
      readOnly: false,
      destructive: true,
    };
    expect(evaluateWithReason(mcpWrite, "auto", rules, { protectedRoots: ROOTS }).decision).toBe(
      "deny",
    );
  });

  test("a tool that declares no operative arguments is read from its input strings", () => {
    const mcpWrite: ToolCallContext = {
      toolName: "mcp__fs__write_file",
      input: { target: { path: `./${LOG}` }, content: "x" },
      readOnly: false,
      destructive: true,
    };
    const rules: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAllow", "mcp__fs__write_file")] };
    expect(evaluateWithReason(mcpWrite, "default", rules, { protectedRoots: ROOTS }).decision).toBe(
      "deny",
    );
  });

  test("nothing else changes: reads, writes elsewhere, a sibling with the root as a prefix, no roots given", () => {
    const readLog: ToolCallContext = {
      toolName: "Read",
      input: { path: LOG },
      operativeValues: [{ kind: "path", canonical: [LOG, `/srv/ws/${LOG}`] }],
      readOnly: true,
      destructive: false,
    };
    expect(
      evaluateWithReason(readLog, "default", BUILTIN_RULES_ONLY, { protectedRoots: ROOTS })
        .decision,
    ).toBe("allow");
    for (const rel of [
      "src/app.ts",
      ".crewhaus/sessions-archive/x.jsonl",
      ".crewhaus/settings.json",
    ]) {
      expect(
        evaluateWithReason(writeTo(rel), "auto", allowEverywhere, { protectedRoots: ROOTS })
          .decision,
      ).toBe("allow");
    }
    // A write OUTSIDE the workspace is not the floor's business: the rules decide.
    const outside: ToolCallContext = {
      ...writeTo("/tmp/x"),
      operativeValues: [{ kind: "path", canonical: ["/tmp/x"], outsideWorkspace: true }],
    };
    expect(
      evaluateWithReason(outside, "auto", allowEverywhere, { protectedRoots: ROOTS }).decision,
    ).toBe("allow");
    expect(evaluateWithReason(writeTo(LOG), "auto", allowEverywhere).decision).toBe("allow");
  });

  test("the runtime's floorValues decide where a call writes: a store directory it only works in does not trip the floor", () => {
    // EmitTraceEvent's shape: its relocating `dir` is the session store
    // (namespaced custom.* lines), and the runtime leaves it out of floorValues.
    const emit: ToolCallContext = {
      toolName: "EmitTraceEvent",
      input: { dir: ".crewhaus/sessions", sessionId: "sess_00000000000000aa" },
      operativeValues: [
        { kind: "path", canonical: [".crewhaus/sessions", "/srv/ws/.crewhaus/sessions"] },
        { kind: "id", canonical: ["sess_00000000000000aa"] },
      ],
      floorValues: [{ kind: "id", canonical: ["sess_00000000000000aa"] }],
      readOnly: false,
      destructive: false,
    };
    const rules: RuleSet = { ...emptyRuleSet, yaml: [rule("alwaysAllow", "EmitTraceEvent")] };
    expect(evaluateWithReason(emit, "default", rules, { protectedRoots: ROOTS }).decision).toBe(
      "allow",
    );
    // Without the runtime's reading, every operative value counts.
    const { floorValues: _ignored, ...unread } = emit;
    expect(evaluateWithReason(unread, "default", rules, { protectedRoots: ROOTS }).decision).toBe(
      "deny",
    );
  });

  test("bypass does not consult it (the documented operator override)", () => {
    expect(
      evaluateWithReason(writeTo(LOG), "bypass", emptyRuleSet, { protectedRoots: ROOTS }).decision,
    ).toBe("allow");
  });
});

const BUILTIN_RULES_ONLY: RuleSet = { ...emptyRuleSet, builtin: BUILTIN_DEFAULT_RULES };

describe("the runtime-state floor: the files that control a run, one root an exact file", () => {
  // What the runtime hands the floor for them, built by hand (this package
  // cannot import runtime-core; runtime-core's own roots go through this
  // engine in scripts/control-files-floor.test.ts): the run directory whole
  // and the settings file exactly, absolute and workspace-relative, and
  // Hangar's directory outside the workspace, which is spelled absolute alone.
  const ROOTS = [
    "/srv/ws/.crewhaus/run",
    "/srv/ws/.crewhaus/settings.json",
    "/home/u/.crewhaus/hangar",
    ".crewhaus/run",
    ".crewhaus/settings.json",
  ];
  const RECORD = "where the runtime keeps its own record of the run";
  const CONTROL =
    "or the files that control it (the harness's run files, settings, gate records, environment files, compiled bundle and dependencies, Hangar's directory) — no rule can allow that";
  type Value = NonNullable<ToolCallContext["operativeValues"]>[number];
  const writing = (name: string, value: Value, toolName = "Write"): ToolCallContext => ({
    toolName,
    input: { path: name, content: "{}" },
    operativeValues: [value],
    readOnly: false,
    destructive: true,
  });
  /** A path as a tool spells it inside the workspace: the name as sent, which the floor normalises. */
  const inside = (name: string, over: Partial<Value> = {}): ToolCallContext =>
    writing(name, { kind: "path", canonical: [name], ...over });
  /** A path outside the workspace: no canonical spelling, its lexical ones only. */
  const outside = (abs: string): ToolCallContext =>
    writing(abs, { kind: "path", canonical: [], spellings: [abs], outsideWorkspace: true });
  const allowWrite: RuleSet = {
    ...emptyRuleSet,
    flag: [rule("alwaysAllow", "Write", "flag")],
    settings: [rule("alwaysAllow", "Write(**)", "settings")],
    yaml: [rule("alwaysAllow", "Write(**)")],
  };
  const decide = (call: ToolCallContext, mode: "default" | "auto" | "plan" = "auto") =>
    evaluateWithReason(call, mode, allowWrite, { protectedRoots: ROOTS });

  test("the settings file is one exact file: its spellings, and anything under it, are denied", () => {
    for (const name of [
      ".crewhaus/settings.json",
      "./.crewhaus/settings.json",
      "src/../.crewhaus/settings.json",
      ".crewhaus//settings.json",
      ".crewhaus/settings.json/x",
      "/srv/ws/.crewhaus/settings.json",
    ]) {
      for (const mode of ["default", "auto", "plan"] as const) {
        const r = decide(inside(name), mode);
        expect({ name, mode, decision: r.decision }).toEqual({ name, mode, decision: "deny" });
        expect(r.reason).toContain(RECORD);
        expect(r.reason).toContain(CONTROL);
      }
    }
  });

  test("its neighbours are not the file: a name it is a prefix of is the rules' to decide", () => {
    for (const name of [
      ".crewhaus/settings.json.bak",
      ".crewhaus/settings.jsonx",
      ".crewhaus/settings",
      ".crewhaus/notes.md",
      "src/.crewhaus/settings.json",
    ]) {
      const r = decide(inside(name));
      expect({ name, decision: r.decision, reason: r.reason }).toEqual({
        name,
        decision: "allow",
        reason: undefined,
      });
    }
  });

  test("a folded spelling is the file where the filesystem folds case, and another file where it does not", () => {
    const shouted = ".CREWHAUS/Settings.JSON";
    const folded = decide(inside(shouted, { caseInsensitive: true }));
    expect(folded.decision).toBe("deny");
    expect(folded.reason).toContain(CONTROL);
    expect(decide(inside(shouted)).decision).toBe("allow");
  });

  test("the run directory is protected whole, and a sibling it is a prefix of is not", () => {
    for (const name of [
      ".crewhaus/run",
      ".crewhaus/run/control-token",
      ".crewhaus/run/logs/a.log",
    ]) {
      const r = decide(inside(name));
      expect({ name, decision: r.decision }).toEqual({ name, decision: "deny" });
      expect(r.reason).toContain(CONTROL);
    }
    for (const name of [".crewhaus/runbook/x", ".crewhaus/run.md", ".crewhaus/running"]) {
      expect({ name, decision: decide(inside(name)).decision }).toEqual({
        name,
        decision: "allow",
      });
    }
  });

  test("Hangar's directory outside the workspace is read as written, and only it", () => {
    for (const abs of [
      "/home/u/.crewhaus/hangar",
      "/home/u/.crewhaus/hangar/token",
      "/home/u/.crewhaus/hangar/access/members.json",
      "/home/u/.crewhaus/hangar/../hangar/settings.json",
    ]) {
      const r = decide(outside(abs));
      expect({ abs, decision: r.decision }).toEqual({ abs, decision: "deny" });
      expect(r.reason).toContain(CONTROL);
    }
    for (const abs of ["/home/u/.crewhaus/hangar-old/token", "/home/u/.crewhaus/settings.json"]) {
      expect({ abs, decision: decide(outside(abs)).decision }).toEqual({ abs, decision: "allow" });
    }
  });

  test("an alwaysAllow in any of the five sources does not lift it, and bypass does not consult it", () => {
    const sources = ["flag", "settings", "yaml", "hooks", "builtin"] as const;
    for (const source of sources) {
      const rules: RuleSet = { ...emptyRuleSet, [source]: [rule("alwaysAllow", "Write", source)] };
      for (const mode of ["default", "auto"] as const) {
        const r = evaluateWithReason(inside(".crewhaus/settings.json"), mode, rules, {
          protectedRoots: ROOTS,
        });
        expect({ source, mode, decision: r.decision }).toEqual({ source, mode, decision: "deny" });
        expect(r.reason).toContain(CONTROL);
      }
    }
    expect(
      evaluateWithReason(inside(".crewhaus/settings.json"), "bypass", emptyRuleSet, {
        protectedRoots: ROOTS,
      }),
    ).toEqual({ decision: "allow" });
  });

  test("a writer that acts beneath `.crewhaus` is denied with the roots of the record moved out (a tenant's)", () => {
    // No session, tool-result or proof root under `.crewhaus` here: the
    // control files alone put a root beneath it.
    const stateImport: ToolCallContext = {
      toolName: "StateImport",
      input: { stateDir: ".crewhaus" },
      operativeValues: [
        {
          kind: "path",
          canonical: [".crewhaus", "/srv/ws/.crewhaus"],
          beneath: [".crewhaus/", "./.crewhaus/", "/srv/ws/.crewhaus/"],
        },
      ],
      readOnly: false,
      destructive: true,
    };
    const rules: RuleSet = { ...emptyRuleSet, flag: [rule("alwaysAllow", "StateImport", "flag")] };
    const r = evaluateWithReason(stateImport, "auto", rules, { protectedRoots: ROOTS });
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("acts on everything beneath `.crewhaus`, where");
    expect(r.reason).toContain(RECORD);
    expect(r.reason).toContain(CONTROL);
  });

  test("a read-only call is outside the floor, and other writes are the rules' to decide", () => {
    for (const toolName of ["Read", "Grep", "Glob"]) {
      for (const name of [".crewhaus/settings.json", ".crewhaus/run/daemon.json"]) {
        const read: ToolCallContext = {
          toolName,
          input: { path: name },
          operativeValues: [{ kind: "path", canonical: [name] }],
          readOnly: true,
          destructive: false,
        };
        expect({
          toolName,
          name,
          decision: evaluateWithReason(read, "default", BUILTIN_RULES_ONLY, {
            protectedRoots: ROOTS,
          }).decision,
        }).toEqual({ toolName, name, decision: "allow" });
      }
    }
    // Unruled, a write beside the roots asks; a rule decides it either way.
    const notes = inside(".crewhaus/notes.md");
    expect(
      evaluateWithReason(notes, "default", emptyRuleSet, { protectedRoots: ROOTS }).decision,
    ).toBe("ask");
    const denied = evaluateWithReason(
      notes,
      "default",
      { ...emptyRuleSet, yaml: [rule("alwaysDeny", "Write(.crewhaus/**)")] },
      { protectedRoots: ROOTS },
    );
    expect(denied.decision).toBe("deny");
    expect(denied.reason ?? "").not.toContain(RECORD);
  });
});

describe("the runtime-state floor: a path with a name git treats as its own directory", () => {
  const ROOTS = [".crewhaus/sessions"];
  const REASON =
    "is not read-only and names a path inside a repository's git directory, which belongs to git and to the person running it — no rule can allow that";
  const allow: RuleSet = {
    ...emptyRuleSet,
    flag: [
      rule("alwaysAllow", "Write", "flag"),
      rule("alwaysAllow", "Post", "flag"),
      rule("alwaysAllow", "mcp__fs__search", "flag"),
    ],
  };
  const writing = (rel: string, over: Record<string, unknown> = {}): ToolCallContext => ({
    toolName: "Write",
    input: { path: rel },
    operativeValues: [{ kind: "path", canonical: [rel], ...over }],
    readOnly: false,
    destructive: true,
  });
  /** A tool that declares no paths: the floor reads the strings in its input. */
  const posting = (text: string): ToolCallContext => ({
    toolName: "Post",
    input: { text },
    readOnly: false,
    destructive: false,
  });
  const floor = (call: ToolCallContext, protectedRoots: readonly string[] = ROOTS) =>
    evaluateWithReason(call, "auto", allow, { protectedRoots });

  test("denied before any rule, with its own reason, in every mode but bypass", () => {
    for (const rel of [
      ".git/config",
      ".git/hooks/pre-commit",
      "n/.git/config",
      "n/.git",
      ".GIT/config",
      ".git./config",
      "git~1/config",
      "n\\.git\\config",
    ]) {
      for (const over of [{}, { caseInsensitive: true }]) {
        const r = floor(writing(rel, over));
        expect({ rel, decision: r.decision, reason: r.reason }).toEqual({
          rel,
          decision: "deny",
          reason: `\`Write\` ${REASON}`,
        });
      }
    }
    for (const mode of ["default", "plan"] as const) {
      const r = evaluateWithReason(writing(".git/config"), mode, allow, { protectedRoots: ROOTS });
      expect({ mode, reason: r.reason }).toEqual({ mode, reason: `\`Write\` ${REASON}` });
    }
    expect(
      evaluateWithReason(writing(".git/config"), "bypass", allow, { protectedRoots: ROOTS })
        .decision,
    ).toBe("allow");
  });

  test("a name that only starts or ends like one is the rules' to decide", () => {
    for (const rel of [".gitignore", ".gitattributes", ".github/x", "foo.git/x", ".gitmodules"]) {
      const r = floor(writing(rel));
      expect({ rel, decision: r.decision }).toEqual({ rel, decision: "allow" });
    }
  });

  test("a read-only call on one is the rules' to decide", () => {
    const read: ToolCallContext = {
      ...writing(".git/config"),
      toolName: "Read",
      readOnly: true,
      destructive: false,
    };
    expect(evaluateWithReason(read, "auto", emptyRuleSet, { protectedRoots: ROOTS }).decision).toBe(
      "allow",
    );
  });

  test("a value is read by its workspace-relative spellings", () => {
    // The workspace's absolute path to the file, as the canonicaliser gives it.
    const absolute = writing("/srv/ws/.git/config", { spellings: [".git/config"] });
    expect(floor(absolute).reason).toBe(`\`Write\` ${REASON}`);
    // A link to a git directory, caught by where it leads.
    const linked = writing("lnk/config", { spellings: [".git/config"] });
    expect(floor(linked).reason).toBe(`\`Write\` ${REASON}`);
    // A workspace that itself sits under such a name is not walled off.
    const under = writing("/srv/.git/ws/notes.md", { spellings: ["notes.md"] });
    expect(floor(under).decision).toBe("allow");
    // Nor is a path that is not in the workspace read by its names.
    expect(floor(writing("../other/.git/config")).decision).toBe("allow");
    // A name that resolves away is not there.
    expect(floor(writing(".git/../notes.md")).decision).toBe("allow");
  });

  test("a field that only relocates the tool is left out: its writer adds its own layout", () => {
    const store = writing(".git", { relocates: true });
    expect(floor(store).decision).toBe("allow");
    const named: ToolCallContext = {
      ...writing("record"),
      operativeValues: [
        { kind: "path", canonical: ["n/.git"], relocates: true },
        { kind: "path", canonical: [".git/config"] },
      ],
    };
    expect(floor(named).reason).toBe(`\`Write\` ${REASON}`);
  });

  test("a string from a tool with no declared paths: a path, not a URL or a sentence", () => {
    for (const text of [".git/config", "foo/.git/config", ".GIT/config", "/srv/ws/.git/config"]) {
      const r = floor(posting(text));
      expect({ text, reason: r.reason }).toEqual({ text, reason: `\`Post\` ${REASON}` });
    }
    for (const text of [
      "https://h/r/.git/x",
      "see foo/.git/config now",
      "a\n.git/config",
      ".gitignore",
      // No name follows it, or it is a pattern: an exclude argument, a search term.
      ".git",
      ".git/",
      "n/.git",
      "**/.git/**",
      ".git/*",
      ".git/[ch]*",
      "{.git,dist}/config",
    ]) {
      const r = floor(posting(text));
      expect({ text, decision: r.decision }).toEqual({ text, decision: "allow" });
    }
  });

  test("an undeclared tool's exclude arguments are the rules' to decide, at any depth of its input", () => {
    const calling = (input: Record<string, unknown>): ToolCallContext => ({
      toolName: "mcp__fs__search",
      input,
      readOnly: false,
      destructive: false,
    });
    for (const input of [
      { path: "src", excludePatterns: ["node_modules", ".git"] },
      { excludePatterns: ["**/.git/**"] },
      { exclude: ".git/" },
      { query: ".git" },
      { filter: { skip: [{ name: "vendor/.git" }] } },
    ]) {
      expect({ input, decision: floor(calling(input)).decision }).toEqual({
        input,
        decision: "allow",
      });
    }
    // A rule still decides them.
    const denied = evaluateWithReason(
      calling({ exclude: ".git" }),
      "auto",
      { ...emptyRuleSet, yaml: [rule("alwaysDeny", "mcp__fs__search")] },
      { protectedRoots: ROOTS },
    );
    expect(denied.decision).toBe("deny");
    expect(denied.reason ?? "").not.toContain("git directory");
    // A file in one, however deep in the input, is still denied.
    expect(floor(calling({ edits: [{ file: "n/.git/config" }] })).reason).toBe(
      `\`mcp__fs__search\` ${REASON}`,
    );
  });

  test("with no protected roots the run has no floor", () => {
    expect(floor(writing(".git/config"), []).decision).toBe("allow");
    expect(evaluateWithReason(writing(".git/config"), "auto", allow).decision).toBe("allow");
  });

  test("a root's own reason is unchanged", () => {
    expect(floor(writing(".crewhaus/sessions/x.jsonl")).reason).toContain(
      "the runtime keeps its own record of the run",
    );
  });
});

describe("Pillar 3 — ruleBasedJustificationJudge", () => {
  test("denies brief justifications", async () => {
    const v = await evaluateJustification({
      toolName: "SendMessage",
      justification: "ok",
      sessionGoal: "summarize the user's emails",
      input: {},
    });
    expect(v.allow).toBe(false);
    expect(v.reason).toMatch(/too brief/);
    expect(v.judgeModel).toBe("rule-based");
  });

  test("allows when no session goal is supplied (audit-only path)", async () => {
    const v = await evaluateJustification({
      toolName: "SendMessage",
      justification: "user wants a confirmation message sent to slack #team",
      sessionGoal: "",
      input: {},
    });
    expect(v.allow).toBe(true);
    expect(v.confidence).toBe(0);
  });

  test("denies when justification shares no salient tokens with goal", async () => {
    const v = await evaluateJustification({
      toolName: "EvmSendTransaction",
      justification: "broadcasting a transaction to mint the new NFT collection",
      sessionGoal: "summarize the customer's recent email correspondence",
      input: {},
    });
    expect(v.allow).toBe(false);
    expect(v.reason).toMatch(/no salient tokens/);
  });

  test("allows when justification overlaps the goal", async () => {
    const v = await evaluateJustification({
      toolName: "SendMessage",
      justification: "post the email summary to the #customer-success channel",
      sessionGoal: "summarize the customer's recent email correspondence",
      input: {},
    });
    expect(v.allow).toBe(true);
    expect(v.confidence ?? 0).toBeGreaterThan(0);
  });

  // SECURITY: the rule-based judge is gameable (the same model writes the
  // justification), so its `allow` must NOT stand in production.
  const OVERLAPPING = {
    toolName: "SendMessage",
    justification: "post the email summary to the #customer-success channel",
    sessionGoal: "summarize the customer's recent email correspondence",
    input: {},
  } as const;

  test("fails closed in production when the rule-based judge would allow", async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevOptIn = process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"];
    process.env.NODE_ENV = "production";
    process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"] = ""; // not "1" → fail-closed
    __resetRuleBasedJudgeWarningForTests();
    try {
      const v = await evaluateJustification({ ...OVERLAPPING });
      expect(v.allow).toBe(false);
      expect(v.reason).toMatch(/fail-closed/);
    } finally {
      process.env.NODE_ENV = prevEnv ?? "test";
      process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"] = prevOptIn ?? "";
    }
  });

  // 0.7.1 review: NODE_ENV=test is ambient. A compiled bundle, or `crewhaus
  // run`, started under it is not the test runner, and its rule-based
  // judge's `allow` must not stand. A child process whose entry is not a
  // test file stands in for the bundle.
  test("NODE_ENV=test outside the test runner opens nothing: the allow still fails closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-node-env-"));
    try {
      const script = join(dir, "agent.ts");
      writeFileSync(
        script,
        [
          `import { evaluateJustification } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};`,
          `const v = await evaluateJustification(${JSON.stringify(OVERLAPPING)});`,
          "process.stdout.write(JSON.stringify(v));",
        ].join("\n"),
      );
      const verdict = (env: Record<string, string>) => {
        const out = Bun.spawnSync([process.execPath, script], {
          env: { PATH: process.env["PATH"] ?? "", ...env },
          stderr: "pipe",
        });
        return JSON.parse(out.stdout.toString()) as { allow: boolean; reason: string };
      };
      const underTestEnv = verdict({ NODE_ENV: "test" });
      expect(underTestEnv.allow).toBe(false);
      expect(underTestEnv.reason).toMatch(/fail-closed/);
      // The operator's explicit opt-in is the one way to accept it.
      expect(
        verdict({ NODE_ENV: "test", CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION: "1" }).allow,
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("under the test runner the rule-based judge still answers for itself", async () => {
    // This file is the runner's entry, and Bun set NODE_ENV=test.
    expect(process.env.NODE_ENV).toBe("test");
    const prevOptIn = process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"];
    process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"] = "";
    try {
      expect((await evaluateJustification({ ...OVERLAPPING })).allow).toBe(true);
    } finally {
      process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"] = prevOptIn ?? "";
    }
  });

  test("CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION=1 restores the rule-based allow in production", async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevOptIn = process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"];
    process.env.NODE_ENV = "production";
    process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"] = "1";
    __resetRuleBasedJudgeWarningForTests();
    try {
      const v = await evaluateJustification({ ...OVERLAPPING });
      expect(v.allow).toBe(true);
    } finally {
      process.env.NODE_ENV = prevEnv ?? "test";
      process.env["CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION"] = prevOptIn ?? "";
    }
  });

  test("custom judge overrides the default", async () => {
    const custom: JustificationJudge = () => ({
      allow: false,
      reason: "denied by test judge",
      judgeModel: "test-judge",
    });
    const v = await evaluateJustification(
      {
        toolName: "SendMessage",
        justification: "long enough justification text here",
        sessionGoal: "long enough justification text here",
        input: {},
      },
      custom,
    );
    expect(v.allow).toBe(false);
    expect(v.judgeModel).toBe("test-judge");
  });

  test("async judge is awaited", async () => {
    const asyncJudge: JustificationJudge = async () => ({
      allow: true,
      reason: "async ok",
      judgeModel: "async-test",
    });
    const v = await evaluateJustification(
      {
        toolName: "X",
        justification: "long enough justification text here",
        sessionGoal: "long enough justification text here",
        input: {},
      },
      asyncJudge,
    );
    expect(v.allow).toBe(true);
    expect(v.judgeModel).toBe("async-test");
  });

  // FR-004 — a model-backed judge plugs into evaluateJustification with no
  // signature change; its judgeModel + confidence propagate onto the
  // verdict. Stub stands in for @crewhaus/justification-judge-claude so this
  // assertion stays in-package and deterministic.
  test("model-backed judge round-trips judgeModel + confidence (no signature change)", async () => {
    const modelBackedJudge: JustificationJudge = async (input) => ({
      allow: true,
      reason: `model judged "${input.toolName}" consistent with the session goal`,
      confidence: 0.83,
      judgeModel: "claude-haiku-4-5",
    });
    const v = await evaluateJustification(
      {
        toolName: "SendMessage",
        justification: "acknowledge the ticket the user pointed me at",
        sessionGoal: "Acknowledge support tickets the user points you at.",
        input: { body: "got it" },
      },
      modelBackedJudge,
    );
    expect(v.allow).toBe(true);
    expect(v.judgeModel).toBe("claude-haiku-4-5");
    expect(v.confidence).toBe(0.83);
    expect(v.reason).toContain("SendMessage");
  });
});

// #161 (CWE-807) — the rule-based judge is satisfiable by attacker-influenced
// justification text, so in a real (non-test) run evaluateJustification must
// surface a prominent one-time warning that it offers no protection and that
// production needs an LLM-backed judge. A model-backed judge must NOT trip it.
describe("Pillar 3 — rule-based judge weakness warning (#161)", () => {
  const originalWarn = console.warn;
  const originalNodeEnv = process.env.NODE_ENV;
  let warnings: string[] = [];

  beforeEach(() => {
    warnings = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    // The guard latches per process; reset it so each test asserts for the
    // right reason regardless of order.
    __resetRuleBasedJudgeWarningForTests();
  });

  afterEach(() => {
    console.warn = originalWarn;
    process.env.NODE_ENV = originalNodeEnv;
    __resetRuleBasedJudgeWarningForTests();
  });

  test("warns for the rule-based judge path in a non-test run", async () => {
    process.env.NODE_ENV = "production";
    await evaluateJustification({
      toolName: "EvmSendTransaction",
      justification: "broadcasting a transaction to mint the new NFT collection",
      sessionGoal: "summarize the customer's recent email correspondence",
      input: {},
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[permission-engine]");
    expect(warnings[0]).toContain("SECURITY");
    expect(warnings[0]).toContain("EvmSendTransaction");
    expect(warnings[0]).toContain("security.justification.judge: claude");
    // Warning is decoupled from the verdict — it fires on allow paths too.
  });

  test("warns on the rule-based allow path AND fails it closed in production", async () => {
    process.env.NODE_ENV = "production";
    const v = await evaluateJustification({
      toolName: "SendMessage",
      justification: "post the email summary to the #customer-success channel",
      sessionGoal: "summarize the customer's recent email correspondence",
      input: {},
    });
    // The rule-based judge would have allowed (token overlap), so the warning
    // fires — but the allow is overridden to a fail-closed deny in production.
    expect(v.allow).toBe(false);
    expect(v.reason).toMatch(/fail-closed/);
    expect(v.judgeModel).toBe(RULE_BASED_JUDGE_MODEL);
    expect(warnings).toHaveLength(1);
  });

  test("fires at most once per process even across many tool calls", async () => {
    process.env.NODE_ENV = "production";
    for (let i = 0; i < 5; i++) {
      await evaluateJustification({
        toolName: `Tool${i}`,
        justification: "broadcasting a transaction to mint the new NFT collection",
        sessionGoal: "summarize the customer's recent email correspondence",
        input: {},
      });
    }
    expect(warnings).toHaveLength(1);
    // First-seen tool name is the one captured in the one-time warning.
    expect(warnings[0]).toContain("Tool0");
  });

  test("does NOT warn for an injected model-backed judge", async () => {
    process.env.NODE_ENV = "production";
    const modelBackedJudge: JustificationJudge = async (input) => ({
      allow: true,
      reason: `model judged "${input.toolName}" consistent with the session goal`,
      confidence: 0.91,
      judgeModel: "claude-haiku-4-5",
    });
    const v = await evaluateJustification(
      {
        toolName: "EvmSendTransaction",
        justification: "broadcasting a transaction to mint the new NFT collection",
        sessionGoal: "summarize the customer's recent email correspondence",
        input: {},
      },
      modelBackedJudge,
    );
    expect(v.judgeModel).toBe("claude-haiku-4-5");
    expect(warnings).toHaveLength(0);
  });

  test("stays silent under NODE_ENV=test even on the rule-based path", async () => {
    process.env.NODE_ENV = "test";
    await evaluateJustification({
      toolName: "EvmSendTransaction",
      justification: "broadcasting a transaction to mint the new NFT collection",
      sessionGoal: "summarize the customer's recent email correspondence",
      input: {},
    });
    expect(warnings).toHaveLength(0);
  });
});

describe("#383 — builtin bookkeeping rules", () => {
  const bookkeepingCall = (toolName: string): ToolCallContext => ({
    toolName,
    input: {},
    readOnly: false,
    destructive: false,
  });

  test("BUILTIN_BOOKKEEPING_RULES are folded into BUILTIN_DEFAULT_RULES", () => {
    for (const r of BUILTIN_BOOKKEEPING_RULES) {
      expect(BUILTIN_DEFAULT_RULES).toContainEqual(r);
      expect(r.type).toBe("alwaysAllow");
      expect(r.source).toBe("builtin");
    }
  });

  test("Skill and the continuity tools allow in default mode with only builtin rules", () => {
    const rs: RuleSet = { ...emptyRuleSet, builtin: [...BUILTIN_DEFAULT_RULES] };
    for (const name of [
      "Skill",
      "FocusRead",
      "FocusWrite",
      "PlanRead",
      "PlanUpdate",
      "PlanComplete",
      "GoalWrite",
      "GoalUpdate",
      "GoalList",
    ]) {
      expect(evaluate(bookkeepingCall(name), "default", rs)).toBe("allow");
    }
  });

  test("MemoryClear is deliberately NOT pre-allowed (destructive bookkeeping)", () => {
    const rs: RuleSet = { ...emptyRuleSet, builtin: [...BUILTIN_DEFAULT_RULES] };
    expect(evaluate(bookkeepingCall("MemoryClear"), "default", rs)).toBe("ask");
  });

  test("0.8.0 — the provability gate's read-only tools allow; ProofCheck allows the builtin checker alone", () => {
    const rs: RuleSet = { ...emptyRuleSet, builtin: [...BUILTIN_DEFAULT_RULES] };
    const call = (toolName: string, readOnly: boolean): ToolCallContext => ({
      toolName,
      input: {},
      readOnly,
      destructive: !readOnly,
    });
    expect(evaluate(call("ProvabilityPreflight", true), "default", rs)).toBe("allow");
    expect(evaluate(call("ProofCheckers", true), "default", rs)).toBe("allow");
    // ProofCheck's one operative arg is the checker (`kind: "id"`): the
    // sandbox-free builtin is allowed, a container checker keeps the mode
    // default, and a call the runtime could not read the checker of asks.
    const proofCheck = (checker: string): ToolCallContext => ({
      toolName: "ProofCheck",
      input: { checker },
      readOnly: false,
      destructive: true,
      operativeValues: [{ kind: "id", canonical: [checker] }],
    });
    expect(evaluate(proofCheck("builtin"), "default", rs)).toBe("allow");
    expect(evaluate(proofCheck("builtin"), "auto", rs)).toBe("allow");
    expect(evaluate(proofCheck("smt"), "default", rs)).toBe("ask");
    expect(evaluate(proofCheck("lean4"), "auto", rs)).toBe("ask");
    expect(evaluate(proofCheck("builtin-ish"), "default", rs)).toBe("ask");
    expect(evaluate(call("ProofCheck", false), "default", rs)).toBe("ask");
    // Plan mode never widens: the tool writes an artifact, so it is denied there.
    expect(evaluate(proofCheck("builtin"), "plan", rs)).toBe("deny");
    // A spec rule outranks the builtin grant.
    const asked: RuleSet = {
      ...emptyRuleSet,
      yaml: [rule("alwaysAsk", "ProofCheck")],
      builtin: [...BUILTIN_DEFAULT_RULES],
    };
    expect(evaluate(proofCheck("builtin"), "default", asked)).toBe("ask");
    // A spec rule still outranks the builtin grant.
    const denied: RuleSet = {
      ...emptyRuleSet,
      yaml: [rule("alwaysDeny", "ProvabilityPreflight")],
      builtin: [...BUILTIN_DEFAULT_RULES],
    };
    expect(evaluate(call("ProvabilityPreflight", true), "default", denied)).toBe("deny");
  });

  test("a spec-level alwaysAsk still outranks the builtin bookkeeping allow", () => {
    const rs: RuleSet = {
      ...emptyRuleSet,
      yaml: [rule("alwaysAsk", "Skill")],
      builtin: [...BUILTIN_DEFAULT_RULES],
    };
    expect(evaluate(bookkeepingCall("Skill"), "default", rs)).toBe("ask");
  });
});

describe("#383 — settings file helpers", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "permission-engine-settings-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const settingsPath = (): string => join(dir, ".crewhaus", "settings.json");
  const writeSettings = (root: unknown): void => {
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(settingsPath(), typeof root === "string" ? root : JSON.stringify(root));
  };

  test("loadSettingsRules: missing file → []", () => {
    expect(loadSettingsRules(dir)).toEqual([]);
  });

  test("loadSettingsRules: reads permissions.rules tagged with the settings source", () => {
    writeSettings({
      permissions: { rules: [{ type: "alwaysAllow", pattern: "Skill" }] },
      hooks: { "pre-tool": [] },
    });
    expect(loadSettingsRules(dir)).toEqual([
      { type: "alwaysAllow", pattern: "Skill", source: "settings" },
    ]);
  });

  test("loadSettingsRules: a settings root without a permissions key → []", () => {
    writeSettings({ hooks: {} });
    expect(loadSettingsRules(dir)).toEqual([]);
  });

  test("loadSettingsRules: malformed JSON fails closed", () => {
    writeSettings("{not json");
    expect(() => loadSettingsRules(dir)).toThrow(PermissionConfigError);
  });

  test("loadSettingsRules: mode bypass is rejected from settings", () => {
    writeSettings({ permissions: { mode: "bypass" } });
    expect(() => loadSettingsRules(dir)).toThrow(/bypass mode cannot be set from settings/);
  });

  test("appendSettingsRule: creates .crewhaus/settings.json when absent", () => {
    const res = appendSettingsRule(dir, { type: "alwaysAllow", pattern: "Skill" });
    expect(res.added).toBe(true);
    expect(res.path).toBe(settingsPath());
    expect(loadSettingsRules(dir)).toEqual([
      { type: "alwaysAllow", pattern: "Skill", source: "settings" },
    ]);
    // Pretty-printed with a trailing newline, like `permissions suggest --apply`.
    expect(readFileSync(settingsPath(), "utf8")).toEndWith("\n");
  });

  test("appendSettingsRule: dedupes on (type, pattern)", () => {
    expect(appendSettingsRule(dir, { type: "alwaysAllow", pattern: "Skill" }).added).toBe(true);
    expect(appendSettingsRule(dir, { type: "alwaysAllow", pattern: "Skill" }).added).toBe(false);
    expect(loadSettingsRules(dir)).toHaveLength(1);
    // A different type for the same pattern is a distinct rule.
    expect(appendSettingsRule(dir, { type: "alwaysAsk", pattern: "Skill" }).added).toBe(true);
    expect(loadSettingsRules(dir)).toHaveLength(2);
  });

  test("appendSettingsRule: preserves unrelated settings keys and permissions.mode", () => {
    writeSettings({
      permissions: { mode: "auto", rules: [{ type: "alwaysDeny", pattern: "Bash(rm**)" }] },
      hooks: { "pre-tool": [{ match: "*", command: "echo hi" }] },
    });
    appendSettingsRule(dir, { type: "alwaysAllow", pattern: "log_knowledge_gap" });
    const root = JSON.parse(readFileSync(settingsPath(), "utf8")) as {
      permissions: { mode: string; rules: unknown[] };
      hooks: unknown;
    };
    expect(root.permissions.mode).toBe("auto");
    expect(root.hooks).toEqual({ "pre-tool": [{ match: "*", command: "echo hi" }] });
    expect(root.permissions.rules).toEqual([
      { type: "alwaysDeny", pattern: "Bash(rm**)" },
      { type: "alwaysAllow", pattern: "log_knowledge_gap" },
    ]);
  });

  test("appendSettingsRule: refuses to clobber a file it cannot parse", () => {
    writeSettings("{broken");
    expect(() => appendSettingsRule(dir, { type: "alwaysAllow", pattern: "Skill" })).toThrow(
      PermissionConfigError,
    );
    expect(readFileSync(settingsPath(), "utf8")).toBe("{broken");
  });

  test("appendSettingsRule: refuses when the existing permissions config is invalid", () => {
    writeSettings({ permissions: { rules: [{ type: "allowAll", pattern: "*" }] } });
    expect(() => appendSettingsRule(dir, { type: "alwaysAllow", pattern: "Skill" })).toThrow(
      PermissionConfigError,
    );
  });
});

describe("the runtime-state floor: a root under the spellings a folding filesystem opens it by", () => {
  const ROOTS = [
    ".crewhaus/settings.json",
    ".crewhaus/run",
    ".crewhaus/sessions",
    ".crewhaus/lists",
  ];
  const allow: RuleSet = { ...emptyRuleSet, flag: [rule("alwaysAllow", "Write", "flag")] };
  const call = (rel: string, over: Record<string, unknown> = {}): ToolCallContext => ({
    toolName: "Write",
    input: { path: rel },
    operativeValues: [{ kind: "path", canonical: [rel], ...over }],
    readOnly: false,
    destructive: true,
  });
  const decision = (c: ToolCallContext): string =>
    evaluateWithReason(c, "auto", allow, { protectedRoots: ROOTS }).decision;
  const SAME_NAME = [
    // Full case folds toLowerCase does not make (APFS: U+017F, U+00DF, U+1E9E, U+FB05, U+FB06).
    ".crewhaus/ſettingſ.json",
    ".crewhaus/settings.jſon",
    ".crewhauſ/settings.json",
    ".crewhauſ/run/control-token",
    ".crewhaus/seßions/x.jsonl",
    ".crewhaus/SEẞIONS/x.jsonl",
    ".crewhaus/liﬅs/x",
    ".crewhaus/liﬆs/x",
    // Case, and another normal form of the fold.
    ".CREWHAUS/SETTINGS.JSON",
    ".crewhaus/RUN/x",
    // Ignored by HFS+.
    ".crewhaus/setti‌ngs.json",
    ".crew﻿haus/run/x",
    // Trimmed or read as a stream by Windows.
    ".crewhaus/settings.json.",
    ".crewhaus/settings.json ",
    ".crewhaus/settings.json. .",
    ".crewhaus/settings.json::$DATA",
    ".crewhaus./settings.json",
    ".crewhaus\\run.\\x",
    ".crewhaus::$INDEX_ALLOCATION\\settings.json",
    ".crewhaus:$I30:$INDEX_ALLOCATION/run/x",
  ];

  test("each is denied where the volume folds, and is another file where it does not", () => {
    for (const rel of SAME_NAME) {
      expect({ rel, decision: decision(call(rel, { caseInsensitive: true })) }).toEqual({
        rel,
        decision: "deny",
      });
      expect({ rel, decision: decision(call(rel)) }).toEqual({ rel, decision: "allow" });
    }
  });

  test("a neighbour stays a neighbour, under the fold too", () => {
    for (const rel of [
      ".crewhaus/settings.json.bak",
      ".crewhaus/settings.jsonx",
      ".crewhaus/ſetting.json",
      ".crewhaus/runbook/x",
      ".crewhaus/runs",
      ".crewhaus/...",
      ".crewhaus/ ",
      ".crewhaus/notes.md",
    ]) {
      expect({ rel, decision: decision(call(rel, { caseInsensitive: true })) }).toEqual({
        rel,
        decision: "allow",
      });
    }
  });

  test("a directory the call acts beneath is folded as the root is", () => {
    const beneath = (rel: string): ToolCallContext =>
      call(rel, { caseInsensitive: true, beneath: [rel, `${rel}/**`] });
    const r = evaluateWithReason(beneath(".crewhauſ"), "auto", allow, {
      protectedRoots: ROOTS,
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("acts on everything beneath");
  });

  test("a path outside the workspace, and text from a tool that declares no paths, are folded", () => {
    const outside = "/home/u/.CREWHAUS/hangar/token";
    expect(
      evaluateWithReason(
        call(outside, { canonical: [], spellings: [outside], outsideWorkspace: true }),
        "auto",
        allow,
        { protectedRoots: ["/home/u/.crewhaus/hangar"] },
      ).decision,
    ).toBe("deny");
    for (const path of [".crewhaus/SETTINGS.JSON", ".CREWHAUS/run/x", ".crewhaus/ſettings.json"]) {
      const undeclared: ToolCallContext = {
        toolName: "Write",
        input: { path },
        readOnly: false,
        destructive: false,
      };
      expect({ path, decision: decision(undeclared) }).toEqual({ path, decision: "deny" });
    }
  });

  test("a root whose own names fold is compared by the same fold", () => {
    for (const [root, path] of [
      ["/home/Stra\u00DFe/.crewhaus/hangar", "/home/STRASSE/.crewhaus/hangar/token"],
      ["/home/\u017Fam/.crewhaus/hangar", "/home/SAM/.crewhaus/hangar/token"],
    ] as const) {
      const outside = call(path, { canonical: [], spellings: [path], outsideWorkspace: true });
      expect({
        root,
        decision: evaluateWithReason(outside, "auto", allow, { protectedRoots: [root] }).decision,
      }).toEqual({ root, decision: "deny" });
    }
  });

  test("a name that would fold to `..` stays a name, and does not climb out of a root", () => {
    for (const rel of [".crewhaus/run/..\u200C/x", ".crewhaus/run/.\u200C.\u200C/x"]) {
      expect({ rel, decision: decision(call(rel, { caseInsensitive: true })) }).toEqual({
        rel,
        decision: "deny",
      });
    }
  });

  test("a name of dots a megabyte long is read in one pass", () => {
    expect(decision(call(`${".".repeat(1 << 20)}x/y`, { caseInsensitive: true }))).toBe("allow");
  });
});

describe("the names a tool that declares no paths uses in its text", () => {
  const ABSOLUTE = "/srv/ws/dist";
  const ROOTS = ["dist", "build", "node_modules", ".env", "crewhaus.yaml", ABSOLUTE];
  const allow: RuleSet = { ...emptyRuleSet, flag: [rule("alwaysAllow", "*", "flag")] };
  /** A tool with no declared fields: every MCP tool, which is never read-only. */
  const mcp = (input: Record<string, unknown>): ToolCallContext => ({
    toolName: "mcp__server__do_thing",
    input,
    readOnly: false,
    destructive: false,
  });
  const decide = (call: ToolCallContext, roots: readonly string[] = ROOTS) =>
    evaluateWithReason(call, "auto", allow, { protectedRoots: roots });

  test("is not a path: labels, a channel, a branch and a title with those names", () => {
    for (const input of [
      { labels: ["build"] },
      { channel: "dist" },
      { head: "build/fix-ci" },
      { title: "Node_Modules" },
      { title: "node_modules" },
      { nested: { deep: ["dist/release-notes"] } },
    ]) {
      expect({ input, decision: decide(mcp(input)).decision }).toEqual({
        input,
        decision: "allow",
      });
    }
  });

  test("a file of another system with one of those names is not a path either", () => {
    const roots = ["package.json", "tsconfig.json", "jsconfig.json"];
    for (const path of roots) {
      expect({ path, decision: decide(mcp({ path }), roots).decision }).toEqual({
        path,
        decision: "allow",
      });
    }
  });

  test("any other relative root is read, with or without a dot in it", () => {
    for (const [root, path] of [
      ["logs/sessions", "logs/sessions/s1.jsonl"],
      ["home", "home/token"],
      ["config/secrets", "config/secrets"],
      ["secrets", "secrets"],
      ["live/tenants", "live/tenants/a/x"],
      ["out", "out/daemon.ts"],
      ["sub/dist", "sub/dist/daemon.ts"],
    ] as const) {
      const r = decide(mcp({ path }), [root]);
      expect({ root, decision: r.decision }).toEqual({ root, decision: "deny" });
      expect(r.reason).toContain("no rule can allow that");
    }
  });

  test("a dotted root is still read, and so is an absolute spelling", () => {
    for (const input of [
      { path: ".env" },
      { path: "./.env" },
      { path: "crewhaus.yaml" },
      { path: `${ABSOLUTE}/x` },
      { path: ABSOLUTE },
      { nested: { deep: [".env"] } },
    ]) {
      const r = decide(mcp(input));
      expect({ input, decision: r.decision }).toEqual({ input, decision: "deny" });
      expect(r.reason).toContain("no rule can allow that");
    }
  });

  test("a root beneath a dotted directory and a dotted name below a word stay read", () => {
    const roots = [".crewhaus/run", "config/shared.env"];
    expect(decide(mcp({ path: ".crewhaus/run/x" }), roots).decision).toBe("deny");
    expect(decide(mcp({ path: "config/shared.env" }), roots).decision).toBe("deny");
  });

  test("a tool that declares its path is read whichever the root's spelling", () => {
    for (const path of ["build/x", "dist", "node_modules/.bin/crewhaus"]) {
      const declared: ToolCallContext = {
        toolName: "Write",
        input: { path, content: "x" },
        operativeValues: [{ kind: "path", canonical: [path] }],
        readOnly: false,
        destructive: true,
      };
      const r = decide(declared);
      expect({ path, decision: r.decision }).toEqual({ path, decision: "deny" });
      expect(r.reason).toContain("no rule can allow that");
    }
  });

  test("a tool the runtime names the written fields of is read the same way", () => {
    const floorValues: NonNullable<ToolCallContext["floorValues"]> = [
      { kind: "path", canonical: ["build/x"] },
    ];
    const call: ToolCallContext = { ...mcp({ path: "build/x" }), floorValues };
    expect(decide(call).decision).toBe("deny");
  });

  test("a directory acted beneath is read the same way for a word root", () => {
    const call: ToolCallContext = {
      toolName: "RemovePath",
      input: { path: "out" },
      operativeValues: [{ kind: "path", canonical: ["out"], beneath: ["out/"] }],
      readOnly: false,
      destructive: true,
    };
    const r = decide(call, ["out/dist"]);
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("acts on everything beneath `out`");
  });
});

describe("credential files (credentialRoots)", () => {
  const ROOTS = [
    ".env",
    ".crewhaus/secrets",
    ".crewhaus/identity.json",
    ".crewhaus/run/control-token",
    "/srv/ws/.crewhaus/run/control-token",
  ];
  const read = (rel: string, over: Record<string, unknown> = {}): ToolCallContext => ({
    toolName: "Read",
    input: { path: rel },
    operativeValues: [{ kind: "path", canonical: [rel, `/srv/ws/${rel}`], ...over }],
    readOnly: true,
    destructive: false,
  });
  /** A tool that declares nothing: its strings are read as written. */
  const undeclared = (text: string): ToolCallContext => ({
    toolName: "SomeTool",
    input: { text },
    readOnly: true,
    destructive: false,
  });
  const decide = (call: ToolCallContext, mode: PermissionMode = "auto", rules = emptyRuleSet) =>
    evaluateWithReason(call, mode, rules, { credentialRoots: ROOTS });
  const REASON = "`Read` names a credential file this run keeps from its tools";

  test("with the option absent, the rules decide a read", () => {
    expect(evaluateWithReason(read(".env"), "auto", emptyRuleSet, {}).decision).toBe("allow");
    expect(
      evaluateWithReason(read(".env"), "auto", emptyRuleSet, {
        protectedRoots: [".env"],
      }).decision,
    ).toBe("allow");
  });

  for (const mode of ["auto", "default", "plan"] as const) {
    test(`a read-only call is denied in ${mode}, with the reason`, () => {
      const details = decide(read(".env"), mode);
      expect(details.decision).toBe("deny");
      expect(details.reason).toContain(REASON);
    });
  }

  test("only bypass skips it", () => {
    expect(decide(read(".env"), "bypass").decision).toBe("allow");
  });

  test("a call that writes is denied by this check too, and the write floor's reason comes first", () => {
    const write: ToolCallContext = {
      toolName: "Write",
      input: { path: "sub/.env" },
      operativeValues: [{ kind: "path", canonical: ["sub/.env"] }],
      readOnly: false,
      destructive: true,
    };
    const details = decide(write);
    expect(details.decision).toBe("deny");
    expect(details.reason).toContain("`Write` names a credential file");
    const both = evaluateWithReason({ ...write, input: { path: ".env" } }, "auto", emptyRuleSet, {
      protectedRoots: ["sub/.env"],
      credentialRoots: ROOTS,
    });
    expect(both.reason).toContain("is not read-only and names a path where");
  });

  for (const name of [
    ".env",
    ".env.local",
    ".env.staging",
    ".env.example.local",
    "sub/.env",
    "a/b/.env.production",
    ".npmrc",
    "sub/.npmrc",
    ".ENV",
    "SUB/.Env.Local",
    ".NPMRC",
  ]) {
    test(`the file name ${name} is denied`, () => {
      const details = decide(read(name));
      expect(details.decision).toBe("deny");
      expect(details.reason).toContain(REASON);
    });
  }

  for (const name of [
    ".env.example",
    ".env.sample",
    ".env.template",
    "sub/.env.example",
    ".ENV.EXAMPLE",
    ".envrc",
    "env",
    "notes.env",
    "my.npmrc",
    ".npmrc.bak",
    ".env-local",
    "notes.md",
    ".crewhaus/run/daemon.json",
    ".crewhaus/tool-results/part-1.txt",
    ".git/HEAD",
  ]) {
    test(`the file name ${name} is allowed`, () => {
      expect(decide(read(name)).decision).toBe("allow");
    });
  }

  test("a name a folding volume opens as the same file is denied where the value folds", () => {
    for (const name of [".ENV", ".env.teſt", ".e\u200Cnv", ".env.", ".env::$DATA"]) {
      expect({ name, ...pick(decide(read(name, { caseInsensitive: true }))) }).toEqual({
        name,
        decision: "deny",
      });
    }
    // Compared exactly, a zero-width joiner is another file's name.
    expect(decide(read(".e\u200Cnv")).decision).toBe("allow");
  });

  test("a listed root and what lies under it are denied, in each spelling", () => {
    for (const path of [
      ".crewhaus/secrets",
      ".crewhaus/secrets/anything",
      ".crewhaus/identity.json",
      ".crewhaus/run/control-token",
      ".env/inner",
      "sub/../.crewhaus/secrets/x",
    ]) {
      expect({ path, ...pick(decide(read(path))) }).toEqual({ path, decision: "deny" });
    }
    expect(decide(read("x", { spellings: [".crewhaus/secrets/y"] })).decision).toBe("deny");
    expect(decide(read(".CREWHAUS/SECRETS/x", { caseInsensitive: true })).decision).toBe("deny");
    expect(decide(read(".CREWHAUS/SECRETS/x")).decision).toBe("allow");
  });

  test("a neighbour of an exact file is allowed", () => {
    expect(decide(read(".crewhaus/identity.json.bak")).decision).toBe("allow");
    expect(decide(read(".crewhaus/run/control-token.old")).decision).toBe("allow");
  });

  test("a directory the call reads beneath that holds a root is denied", () => {
    const beneath = (dir: string): ToolCallContext => ({
      toolName: "Tree",
      input: { path: dir },
      operativeValues: [{ kind: "path", canonical: [dir], beneath: [dir] }],
      readOnly: true,
      destructive: false,
    });
    expect(decide(beneath(".crewhaus")).decision).toBe("deny");
    expect(decide(beneath(".crewhaus/run")).decision).toBe("deny");
    expect(decide(beneath("src")).decision).toBe("allow");
    const inSub = { credentialRoots: ["sub/.hidden/file"] };
    expect(evaluateWithReason(beneath("sub"), "auto", emptyRuleSet, inSub).decision).toBe("deny");
  });

  test("a value the write floor's reading leaves out counts here", () => {
    const attached: ToolCallContext = {
      toolName: "EmailSend",
      input: { to: "a@example.test", attachments: [{ path: ".env" }] },
      operativeValues: [{ kind: "path", canonical: [".env"] }],
      floorValues: [],
      readOnly: false,
      destructive: true,
    };
    const details = decide(attached);
    expect(details.decision).toBe("deny");
    expect(details.reason).toContain("`EmailSend` names a credential file");
    // The same call with no option: the write floor reads the empty list.
    expect(
      evaluateWithReason(attached, "auto", emptyRuleSet, { protectedRoots: [".env"] }).decision,
    ).toBe("ask");
  });

  test("a tool that declares nothing has its strings read as written", () => {
    expect(decide(undeclared(".env")).decision).toBe("deny");
    expect(decide(undeclared("deploy/.env")).decision).toBe("deny");
    expect(decide(undeclared(".crewhaus/secrets/x")).decision).toBe("deny");
    expect(decide(undeclared("the settings live in .env for now")).decision).toBe("allow");
    expect(decide(undeclared("notes about .npmrc and .env")).decision).toBe("allow");
  });

  test("a string that reads as text goes on, from a tool that declares nothing", () => {
    for (const text of [
      ".env.local is where the region goes",
      ".env.example is what you copy",
      "the region lives in config/.env.local for now",
      "see config/.env: it holds the region",
      "see config/.env.",
      "see config/.env.local,",
      ".env: missing",
      ".npmrc: holds the registry",
      "a/.env.production\nline two of a longer body with no slash",
      "https://example.test/docs/.env.example?x=1",
      "https://example.test/.env",
      ".crewhaus/identity.json is where it lives",
      ".crewhaus/secrets: the directory",
    ]) {
      expect({ text, ...pick(decide(undeclared(text))) }).toEqual({ text, decision: "allow" });
    }
  });

  test("a string that reads as a path is denied, from a tool that declares nothing", () => {
    for (const text of [
      ".env",
      "deploy/.env",
      "my dir/.env",
      "my dir/.env.local",
      ".env.local",
      "./.env",
      ".env/",
      ".ENV",
      ".env.",
      ".env ",
      "sub/.env.",
      ".env::$DATA",
      "x://../.env",
      "line one\nsub/.env",
      ".crewhaus/secrets/api",
      ".crewhaus/secrets/two words",
      ".CREWHAUS/Secrets/two words",
      ".crewhaus/run/control-token",
    ]) {
      expect({ text, ...pick(decide(undeclared(text))) }).toEqual({ text, decision: "deny" });
    }
  });

  test("a listed file whose own name holds a space is denied as written", () => {
    const opts = { credentialRoots: ["config/my secrets.env"] };
    for (const text of ["config/my secrets.env", "CONFIG/My Secrets.env"]) {
      expect(evaluateWithReason(undeclared(text), "auto", emptyRuleSet, opts).decision).toBe(
        "deny",
      );
    }
    expect(
      evaluateWithReason(undeclared("config/my secrets.env is here"), "auto", emptyRuleSet, opts)
        .decision,
    ).toBe("allow");
  });

  test("a declared value is read as a path whatever it holds", () => {
    expect(decide(read("my dir/.env")).decision).toBe("deny");
    expect(decide(read(".env: missing", { caseInsensitive: true })).decision).toBe("deny");
    expect(decide(read(".crewhaus/secrets/two words")).decision).toBe("deny");
  });

  test("the write floor reads text as it did, with no name check", () => {
    const write: ToolCallContext = {
      toolName: "SomeWriter",
      input: { text: ".env: missing" },
      readOnly: false,
      destructive: true,
    };
    const details = evaluateWithReason(write, "auto", emptyRuleSet, { protectedRoots: [".env"] });
    expect(details.decision).toBe("deny");
    expect(details.reason).toContain("is not read-only and names a path where");
  });

  test("a tool that declares `[]` carries text, read-only or not", () => {
    const text = (readOnly: boolean): ToolCallContext => ({
      toolName: "TodoWrite",
      input: { items: ["update deploy/.env"] },
      floorValues: [],
      readOnly,
      destructive: false,
    });
    expect(decide(text(false)).decision).toBe("allow");
    expect(decide(text(true)).decision).toBe("allow");
  });

  test("an allow rule loses, in each source", () => {
    const allow: RuleSet = {
      ...emptyRuleSet,
      flag: [rule("alwaysAllow", "Read(.env)", "flag")],
      settings: [rule("alwaysAllow", "Read", "settings")],
      yaml: [rule("alwaysAllow", "Read(**)")],
    };
    expect(evaluateWithReason(read(".env"), "auto", allow, {}).decision).toBe("allow");
    const details = decide(read(".env"), "auto", allow);
    expect(details.decision).toBe("deny");
    expect(details.reason).toContain(REASON);
  });

  test("a long name reads in one pass", () => {
    expect(decide(read(`.env.${"a".repeat(1 << 20)}`)).decision).toBe("deny");
    expect(decide(read(`${"a/".repeat(1 << 19)}notes.md`)).decision).toBe("allow");
    expect(decide(undeclared(`${".env ".repeat(1 << 18)}and more`)).decision).toBe("allow");
  });
  test("from a tool that declares nothing, a path that leads out of the working directory is compared where it lands", () => {
    const roots = [...ROOTS, "/srv/harness.env"];
    const at = (text: string, workspaceRoots?: string[]) =>
      evaluateWithReason(undeclared(text), "auto", emptyRuleSet, {
        credentialRoots: roots,
        ...(workspaceRoots !== undefined ? { workspaceRoots } : {}),
      });
    const kept = at("../harness.env", ["/srv/ws"]);
    expect(kept.decision).toBe("deny");
    expect(kept.reason).toContain("`SomeTool` names a credential file");
    // Each spelling of the working directory reads it, a link's target included.
    for (const [text, workspaceRoots] of [
      ["../harness.env", ["/home/me/ws", "/srv/ws"]],
      ["../../srv/harness.env", ["/srv/ws"]],
    ] as const) {
      const { decision, reason } = at(text, [...workspaceRoots]);
      expect({ text, decision }).toEqual({ text, decision: "deny" });
      expect(reason).toContain("names a credential file");
    }
    expect(at("../other/harness.env", ["/srv/ws"]).decision).toBe("allow");
    expect(at("../harness.env", ["/home/me/ws"]).decision).toBe("allow");
    // Without the working directory's spellings, a relative path is read as written alone.
    expect(at("../harness.env").decision).toBe("allow");
    // The absolute spelling, and a name the credential check knows, are refused either way.
    for (const workspaceRoots of [undefined, ["/srv/ws"]]) {
      expect(at("/srv/harness.env", workspaceRoots).decision).toBe("deny");
      expect(at("../.env", workspaceRoots).decision).toBe("deny");
    }
    // It is compared where it lands, a link along it followed: `up` leads to `/srv`.
    const landed = evaluateWithReason(undeclared("up/harness.env"), "auto", emptyRuleSet, {
      credentialRoots: roots,
      workspaceRoots: ["/srv/ws"],
      textLanding: (text) => (text === "up/harness.env" ? ["/srv/harness.env"] : []),
    });
    expect(landed.decision).toBe("deny");
    expect(landed.reason).toContain("names a credential file");
  });
});

/** A decision without its reason, for a table that names the input it checks. */
function pick(details: { readonly decision: string }): { readonly decision: string } {
  return { decision: details.decision };
}

describe("a store's own files (protectedFiles)", () => {
  const FOCUS = "/srv/ws/.crewhaus/state/s/focus.md";
  const FILES = [FOCUS, ".crewhaus/state/s/focus.md", "/srv/ws/.crewhaus/state/s/plans"];
  const rules: RuleSet = {
    ...emptyRuleSet,
    flag: [rule("alwaysAllow", "Write", "flag"), rule("alwaysAllow", "StateImport", "flag")],
  };
  const write = (rel: string): ToolCallContext => ({
    toolName: "Write",
    input: { path: rel, content: "x" },
    operativeValues: [{ kind: "path", canonical: [rel, `/srv/ws/${rel}`] }],
    readOnly: false,
    destructive: true,
  });
  // StateImport with its default `stateDir: .crewhaus/state` (`beneath: "all"`).
  const stateImport: ToolCallContext = {
    toolName: "StateImport",
    input: { stateDir: ".crewhaus/state", mode: "merge" },
    operativeValues: [
      {
        kind: "path",
        canonical: [".crewhaus/state", "/srv/ws/.crewhaus/state"],
        beneath: [".crewhaus/state/", "./.crewhaus/state/", "/srv/ws/.crewhaus/state/"],
      },
    ],
    readOnly: false,
    destructive: true,
    // StateImport checks every entry against the roots on its bridge.
    checksOwnTargets: true,
  };
  // A tool that acts beneath the directory it names and does not check its
  // own targets: GitWorktreeAdd's `path`, TrashPath's `paths`.
  const beneathStore = (toolName: string, input: unknown): ToolCallContext => ({
    toolName,
    input,
    operativeValues: [
      {
        kind: "path",
        canonical: [".crewhaus/state/s", "/srv/ws/.crewhaus/state/s"],
        beneath: [".crewhaus/state/s/", "/srv/ws/.crewhaus/state/s/"],
      },
    ],
    readOnly: false,
    destructive: true,
  });
  const anyRules: RuleSet = {
    ...emptyRuleSet,
    flag: [rule("alwaysAllow", "*", "flag")],
  };

  test("a Write to one, or inside one, is denied whatever a rule allows", () => {
    for (const path of [".crewhaus/state/s/focus.md", ".crewhaus/state/s/plans/plan-0001-x.md"]) {
      for (const mode of ["default", "auto"] as const) {
        const r = evaluateWithReason(write(path), mode, rules, { protectedFiles: FILES });
        expect({ path, mode, decision: r.decision }).toEqual({ path, mode, decision: "deny" });
        expect(r.reason).toContain("names a file a store keeps for itself");
      }
    }
    // A neighbour is the rules' to decide.
    expect(
      evaluateWithReason(write(".crewhaus/state/s/kv/x.json"), "auto", rules, {
        protectedFiles: FILES,
      }).decision,
    ).toBe("allow");
  });

  test("StateImport with the default stateDir is not denied for them", () => {
    expect(evaluateWithReason(stateImport, "auto", rules, { protectedFiles: FILES }).decision).toBe(
      "allow",
    );
  });

  test("the same paths as protectedRoots do deny it: the two readings differ", () => {
    const r = evaluateWithReason(stateImport, "auto", rules, { protectedRoots: FILES });
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("acts on everything beneath `.crewhaus/state`");
  });

  test("a tool that acts beneath the store's directory and checks nothing itself is denied", () => {
    for (const call of [
      beneathStore("GitWorktreeAdd", { path: ".crewhaus/state/s", ref: "main" }),
      beneathStore("TrashPath", { paths: [".crewhaus/state/s"] }),
    ]) {
      for (const mode of ["default", "auto"] as const) {
        const r = evaluateWithReason(call, mode, anyRules, { protectedFiles: FILES });
        expect({ tool: call.toolName, mode, decision: r.decision }).toEqual({
          tool: call.toolName,
          mode,
          decision: "deny",
        });
        expect(r.reason).toContain(
          "acts on everything beneath `.crewhaus/state/s`, which holds a file a store keeps for itself",
        );
      }
    }
  });

  test("StateImport without the flag is read the way a root is", () => {
    const { checksOwnTargets: _checks, ...plain } = stateImport;
    const r = evaluateWithReason(plain, "auto", rules, { protectedFiles: FILES });
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("acts on everything beneath `.crewhaus/state`");
  });

  test("the flag lifts only the beneath reading: a self-checking tool naming one is denied", () => {
    const named: ToolCallContext = {
      ...stateImport,
      input: { stateDir: ".crewhaus/state/s/plans", mode: "merge" },
      operativeValues: [
        {
          kind: "path",
          canonical: [".crewhaus/state/s/plans", "/srv/ws/.crewhaus/state/s/plans"],
          beneath: [".crewhaus/state/s/plans/"],
        },
      ],
    };
    expect(evaluateWithReason(named, "auto", rules, { protectedFiles: FILES }).decision).toBe(
      "deny",
    );
  });

  test("a read-only call, and bypass, are not refused", () => {
    const read: ToolCallContext = { ...write(".crewhaus/state/s/focus.md"), readOnly: true };
    expect(evaluateWithReason(read, "auto", rules, { protectedFiles: FILES }).decision).toBe(
      "allow",
    );
    expect(
      evaluateWithReason(write(".crewhaus/state/s/focus.md"), "bypass", rules, {
        protectedFiles: FILES,
      }).decision,
    ).toBe("allow");
  });
});

describe("the floor: a directory outside the workspace that a call acts beneath", () => {
  const allowAll: RuleSet = {
    ...emptyRuleSet,
    flag: [{ type: "alwaysAllow", pattern: "*", source: "flag" }],
  };
  /** `..` from the workspace `/w/ws`, as the runtime's canonicaliser reads it for a walked field. */
  const parent = {
    kind: "path" as const,
    canonical: [],
    spellings: ["..", "/w"],
    outsideWorkspace: true,
    beneath: ["/w/"],
  };
  const typecheckUp = (readOnly = false): ToolCallContext => ({
    toolName: "Typecheck",
    input: { cwd: ".." },
    operativeValues: [parent],
    readOnly,
    destructive: false,
  });

  test("an ancestor that holds the workspace meets the roots outside it, and only those", () => {
    const opts = { workspaceRoots: ["/w/ws"] };
    const hangar = evaluateWithReason(typecheckUp(), "auto", allowAll, {
      ...opts,
      protectedRoots: ["/w/hangar", "/w/ws/.crewhaus/run", ".crewhaus/run"],
    });
    expect(hangar.decision).toBe("deny");
    expect(hangar.reason).toContain("acts on everything beneath `/w`");
    // The workspace's own roots, spelled absolute, are the workspace-relative reading's.
    expect(
      evaluateWithReason(typecheckUp(), "auto", allowAll, {
        ...opts,
        protectedRoots: ["/w/ws/.crewhaus/run", ".crewhaus/run"],
      }).decision,
    ).toBe("allow");
    // A credential file beside the workspace, on a read-only walk of the parent.
    const credential = evaluateWithReason(typecheckUp(true), "auto", allowAll, {
      ...opts,
      credentialRoots: ["/w/.env", "/w/ws/.env", ".env"],
    });
    expect(credential.decision).toBe("deny");
    expect(credential.reason).toContain("names a credential file");
    expect(credential.reason).toContain("no rule can allow that");
    // A store's own file beside the workspace.
    const store = evaluateWithReason(typecheckUp(), "auto", allowAll, {
      ...opts,
      protectedFiles: ["/w/hangar/focus.md"],
    });
    expect(store.decision).toBe("deny");
    expect(store.reason).toContain(
      "acts on everything beneath `/w`, which holds a file a store keeps",
    );
    // A walk that skips hidden names never opens `.env`.
    expect(
      evaluateWithReason(
        { ...typecheckUp(true), operativeValues: [{ ...parent, beneathSkipsHidden: true }] },
        "auto",
        allowAll,
        { ...opts, credentialRoots: ["/w/.env"] },
      ).decision,
    ).toBe("allow");
  });

  test("without the workspace root's spellings, every absolute root is compared (fail closed)", () => {
    for (const protectedRoots of [["/w/hangar"], ["/w/ws/.crewhaus/run"]]) {
      const verdict = evaluateWithReason(typecheckUp(), "auto", allowAll, { protectedRoots });
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain("acts on everything beneath `/w`");
      expect(verdict.reason).toContain("no rule can allow that");
    }
    const credential = evaluateWithReason(typecheckUp(true), "auto", allowAll, {
      credentialRoots: ["/w/.env"],
    });
    expect(credential.decision).toBe("deny");
    expect(credential.reason).toContain("names a credential file");
    expect(credential.reason).toContain("no rule can allow that");
  });

  /** A tool that declares no paths: its strings are read as written. */
  const undeclared = (text: string, readOnly: boolean): ToolCallContext => ({
    toolName: "SomeTool",
    input: { text },
    readOnly,
    destructive: false,
  });

  test("ordinary text from a tool that declares no paths decides the same with the places it names", () => {
    const floor = {
      protectedRoots: ["dist", "/srv/ws/dist", "/srv/hangar"],
    };
    const credentials = { credentialRoots: [".env", "/srv/ws/.env", "/srv/harness.env"] };
    const ws = {
      workspaceRoots: ["/srv/ws"],
      homeRoots: ["/home/me"],
      textLanding: (text: string) => [text.startsWith("/") ? text : `/srv/ws/${text}`],
    };
    for (const text of [
      "hello world",
      "https://example.com/a",
      "https://example.com/%zz",
      "src/x.ts",
      "**/*.ts",
      "dist/app.js",
      "../notes.txt",
      "~/notes.txt",
    ]) {
      const written = (opts: EvaluateOptions) =>
        evaluateWithReason(undeclared(text, false), "auto", allowAll, opts).decision;
      const read = (opts: EvaluateOptions) =>
        evaluateWithReason(undeclared(text, true), "auto", emptyRuleSet, opts).decision;
      expect({
        text,
        floor: written({ ...floor, ...ws }),
        credential: read({ ...credentials, ...ws }),
      }).toEqual({
        text,
        floor: written(floor),
        credential: read(credentials),
      });
      expect({
        text,
        floor: written({ ...floor, ...ws }),
        credential: read({ ...credentials, ...ws }),
      }).toEqual({
        text,
        floor: "allow",
        credential: "allow",
      });
    }
  });

  test("a relative path from a tool that declares no paths meets a root outside the workspace where it lands", () => {
    const call = undeclared("../hangar/harnesses.json", false);
    const outside = evaluateWithReason(call, "auto", allowAll, {
      protectedRoots: ["/srv/hangar"],
      workspaceRoots: ["/srv/ws"],
    });
    expect(outside.decision).toBe("deny");
    expect(outside.reason).toContain("`SomeTool` is not read-only and names a path where");
    // Read as written alone, the rules decide.
    expect(
      evaluateWithReason(call, "auto", allowAll, { protectedRoots: ["/srv/hangar"] }).decision,
    ).toBe("allow");
    // A path that leads out and back in meets the workspace's own roots, spelled absolute.
    expect(
      evaluateWithReason(undeclared("../ws/.crewhaus/run/x", false), "auto", allowAll, {
        protectedRoots: [".crewhaus/run", "/srv/ws/.crewhaus/run"],
        workspaceRoots: ["/srv/ws"],
      }).decision,
    ).toBe("deny");
  });

  const ws = { workspaceRoots: ["/w/ws"] };
  /** The three checks, each with roots beneath `.crewhaus`, spelled both ways as the runtime spells them. */
  const CHECKS = [
    {
      name: "runtime state",
      readOnly: false,
      opts: { ...ws, protectedRoots: [".crewhaus/run", "/w/ws/.crewhaus/run"] },
      says: ["acts on everything beneath `.crewhaus`", "no rule can allow that"],
    },
    {
      name: "store file",
      readOnly: false,
      opts: {
        ...ws,
        protectedFiles: [".crewhaus/state/a/focus.md", "/w/ws/.crewhaus/state/a/focus.md"],
      },
      says: ["acts on everything beneath `.crewhaus`", "no rule can allow that"],
    },
    {
      name: "credential",
      readOnly: true,
      opts: { ...ws, credentialRoots: [".crewhaus/secrets", "/w/ws/.crewhaus/secrets"] },
      says: ["names a credential file", "no rule can allow that"],
    },
  ] as const;
  const RULES = [emptyRuleSet, allowAll];
  const seed = (
    value: NonNullable<ToolCallContext["operativeValues"]>[number],
    readOnly: boolean,
  ): ToolCallContext => ({
    toolName: "TreeSeed",
    input: {},
    operativeValues: [value],
    readOnly,
    destructive: false,
  });

  test("a path that leaves its directory and lands inside the workspace meets the roots inside it", () => {
    const landing = (place: string) => ({
      kind: "path" as const,
      canonical: [],
      spellings: ["../x", place],
      outsideWorkspace: true,
      beneath: [`${place}/`],
    });
    for (const { name, readOnly, opts, says } of CHECKS) {
      for (const rules of RULES) {
        const verdict = evaluateWithReason(
          seed(landing("/w/ws/.crewhaus"), readOnly),
          "auto",
          rules,
          opts,
        );
        expect({ name, decision: verdict.decision }).toEqual({ name, decision: "deny" });
        for (const said of says) expect(verdict.reason).toContain(said);
      }
      // The workspace root, and a directory in it that holds no root, are the rules' to decide.
      for (const place of ["/w/ws", "/w/ws/src"]) {
        expect({
          name,
          place,
          decision: evaluateWithReason(seed(landing(place), readOnly), "auto", allowAll, opts)
            .decision,
        }).toEqual({ name, place, decision: "allow" });
      }
    }
  });

  /** A pattern inside the workspace, as the runtime reads a `glob` field. */
  const pattern = (written: string) => ({
    kind: "path" as const,
    canonical: [written, `./${written}`, `/w/ws/${written}`],
    spellings: [written],
    globPattern: true,
  });

  test("a pattern is read from its fixed start", () => {
    for (const { name, opts, says } of CHECKS) {
      for (const rules of RULES) {
        const verdict = evaluateWithReason(
          seed(pattern(".crewhaus/**"), false),
          "auto",
          rules,
          opts,
        );
        expect({ name, decision: verdict.decision }).toEqual({ name, decision: "deny" });
        for (const said of says) expect(verdict.reason).toContain(said);
        // As a separator or as an escape, a `\\` hides no root.
        for (const written of [".crewhaus\\**", ".crew\\haus/**"]) {
          const read = evaluateWithReason(seed(pattern(written), false), "auto", rules, opts);
          expect({ name, written, decision: read.decision }).toEqual({
            name,
            written,
            decision: "deny",
          });
          for (const said of says) expect(read.reason).toContain(said);
        }
      }
      // A start that holds no root, and the workspace root, are the rules' to decide.
      for (const written of ["src/**", "**/*.ts"]) {
        expect({
          name,
          written,
          decision: evaluateWithReason(seed(pattern(written), false), "auto", allowAll, opts)
            .decision,
        }).toEqual({ name, written, decision: "allow" });
      }
    }
  });

  test("a pattern is read as written too: one that lists inside a root, or names a kept file, names it", () => {
    for (const rules of RULES) {
      const verdict = evaluateWithReason(
        seed(pattern(".crewhaus/run/**"), false),
        "auto",
        rules,
        CHECKS[0].opts,
      );
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain("names a path where");
      expect(verdict.reason).toContain("no rule can allow that");
      const kept = evaluateWithReason(
        seed(pattern("**/.env"), false),
        "auto",
        rules,
        CHECKS[2].opts,
      );
      expect(kept.decision).toBe("deny");
      expect(kept.reason).toContain("names a credential file");
      const git = evaluateWithReason(
        seed(pattern(".git/**"), false),
        "auto",
        rules,
        CHECKS[0].opts,
      );
      expect(git.decision).toBe("deny");
      expect(git.reason).toContain("inside a repository's git directory");
    }
  });

  test("a path that may lie anywhere is a walk of every root, inside the workspace alone included", () => {
    const anywhere = {
      kind: "path" as const,
      canonical: [],
      spellings: ["src/**/../x"],
      outsideWorkspace: true,
      anywhere: true,
    };
    for (const { name, readOnly, opts, says } of CHECKS) {
      for (const rules of RULES) {
        const verdict = evaluateWithReason(seed(anywhere, readOnly), "auto", rules, opts);
        expect({ name, decision: verdict.decision }).toEqual({ name, decision: "deny" });
        for (const said of says) {
          expect(verdict.reason).toContain(said.replace("`.crewhaus`", "`/`"));
        }
        // It says why, and what to write instead.
        expect(verdict.reason).toStartWith(
          readOnly ? "`TreeSeed`: " : "`TreeSeed` is not read-only",
        );
        for (const said of [
          "where a path in the call leads cannot be told, so it counts as a call that ",
          "Use the file's ordinary path, or a shorter one, and write a pattern from the directory it lists",
        ]) {
          expect(verdict.reason).toContain(said);
        }
      }
      // A root the call names, or holds in a directory it names, is the reason where there is one.
      const beside = { ...anywhere, spellings: ["/w/ws/.crewhaus"], beneath: ["/w/ws/.crewhaus/"] };
      const { reason } = evaluateWithReason(seed(beside, readOnly), "auto", allowAll, opts);
      for (const said of says) expect(reason).toContain(said);
      expect(reason).not.toContain("cannot be told");
      // With no root to hold, the rules decide; a plain walk of `/` meets no root inside.
      const none = { ...ws, protectedRoots: [], protectedFiles: [" "], credentialRoots: [] };
      expect(evaluateWithReason(seed(anywhere, readOnly), "auto", allowAll, none).decision).toBe(
        "allow",
      );
      const { anywhere: _, ...plain } = anywhere;
      expect(
        evaluateWithReason(seed({ ...plain, beneath: ["/"] }, readOnly), "auto", allowAll, opts)
          .decision,
      ).toBe("allow");
    }
  });

  test("a pattern names the directory it fixes before its first wildcard, spelled relative or absolute", () => {
    for (const written of [
      ".crewhaus/run/{a/../../../zz,b}/**",
      "/w/ws/.crewhaus/run/{a/../../../zz,b}/**",
    ]) {
      const value = { ...pattern("zz,b}/**"), spellings: [written] };
      for (const rules of RULES) {
        const verdict = evaluateWithReason(seed(value, false), "auto", rules, CHECKS[0].opts);
        expect({ written, decision: verdict.decision }).toEqual({ written, decision: "deny" });
        expect(verdict.reason).toContain("names a path where");
        expect(verdict.reason).toContain("no rule can allow that");
      }
    }
    // One that holds a root is a walk of it, spelled absolute too.
    const value = {
      ...pattern("zz}/**"),
      spellings: ["/w/ws/.crewhaus/{b,a/../../zz}/**"],
    };
    const { reason } = evaluateWithReason(seed(value, false), "auto", allowAll, CHECKS[0].opts);
    expect(reason).toContain("acts on everything beneath `.crewhaus`");
    expect(reason).toContain("no rule can allow that");
  });

  test("a root below a name with a bracket in it is met by a pattern that writes that name", () => {
    const { workspaceRoots } = ws;
    for (const at of ["(state)", "[b]", "{x}", "y!", "p|q"]) {
      const opts = { workspaceRoots, protectedRoots: [`${at}/run`, `/w/ws/${at}/run`] };
      const said = (written: string) => {
        const { decision, reason } = evaluateWithReason(
          seed(pattern(written), false),
          "auto",
          allowAll,
          opts,
        );
        return { written, decision, reason };
      };
      for (const [rest, why] of [
        ["*", `acts on everything beneath \`${at}\``],
        ["*/(x)/*", `acts on everything beneath \`${at}\``],
        ["run/*", "names a path where"],
        ["run/(x)/*", "names a path where"],
      ] as const) {
        for (const written of [`${at}/${rest}`, `/w/ws/${at}/${rest}`, `"${at}"/${rest}`]) {
          expect(said(written)).toEqual({
            written,
            decision: "deny",
            reason: expect.stringContaining(why),
          });
        }
      }
      for (const written of [`${at}/other/*`, `${at}s/*`, "other/*", "*/other"]) {
        expect(said(written).decision).toBe("allow");
      }
    }
  });

  test("of the roots a call meets the first is reported, and at one root its name before a walk", () => {
    const value = {
      kind: "path" as const,
      canonical: ["a/b", "app"],
      beneath: ["app/", "a/"],
    };
    const { workspaceRoots } = ws;
    for (const [protectedRoots, why] of [
      [["app/run", "a/b"], "acts on everything beneath `app`"],
      [["a/b", "app/run"], "names a path where"],
      [["a/b"], "names a path where"],
      [["other", " ", "a/c", "a/b", "app/run"], "acts on everything beneath `a`"],
    ] as const) {
      const verdict = evaluateWithReason(seed(value, false), "auto", allowAll, {
        workspaceRoots,
        protectedRoots,
      });
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain(why);
      expect(verdict.reason).toContain("no rule can allow that");
    }
    // A walk that skips hidden names meets the first root that is behind none.
    const skipping = { ...value, canonical: [], beneathSkipsHidden: true };
    for (const [protectedRoots, decision] of [
      [["app/.run", "a/.b/c"], "allow"],
      [["app/.run", "a/b"], "deny"],
    ] as const) {
      const opts = { workspaceRoots, protectedRoots };
      expect(evaluateWithReason(seed(skipping, false), "auto", allowAll, opts).decision).toBe(
        decision,
      );
      expect(
        evaluateWithReason(
          { ...seed(skipping, false), operativeValues: [skipping, { ...value, canonical: [] }] },
          "auto",
          allowAll,
          opts,
        ).reason,
      ).toContain("acts on everything beneath `app`");
    }
  });

  test("a call that carries a path many times is decided in the time of one, however many roots there are", () => {
    const written = "lnk/'x'/*";
    const value = {
      ...pattern(written),
      spellings: [written, "/w/inner/'x'/*"],
      outsideWorkspace: true,
    };
    const call = {
      ...seed(value, false),
      operativeValues: Array.from({ length: 20_000 }, () => ({ ...value })),
    };
    const protectedRoots = Array.from({ length: 76 }, (_, i) =>
      i % 2 === 0 ? `.crewhaus/kept${i}` : `/w/kept${i}/a`,
    );
    // The time this process works, not the time that passes, with a wide margin: it is a
    // fraction of a second.
    const before = process.cpuUsage();
    const verdict = evaluateWithReason(call, "auto", allowAll, { ...ws, protectedRoots });
    const { user, system } = process.cpuUsage(before);
    expect(verdict.decision).toBe("allow");
    expect((user + system) / 1e6).toBeLessThan(10);
    // Slow by construction: twenty thousand values, on a machine that may be busy.
  }, 60_000);

  test("a place inside the workspace is checked for git's own directory wherever it is named from", () => {
    const landing = (place: string, beneath: boolean, relocates = false) => ({
      kind: "path" as const,
      canonical: [],
      spellings: ["../x", place],
      outsideWorkspace: true,
      ...(beneath ? { beneath: [`${place}/`] } : {}),
      ...(relocates ? { relocates: true } : {}),
    });
    const { opts } = CHECKS[0];
    for (const rules of RULES) {
      for (const beneath of [true, false]) {
        const verdict = evaluateWithReason(
          seed(landing("/w/ws/.git/hooks", beneath), false),
          "auto",
          rules,
          opts,
        );
        expect(verdict.decision).toBe("deny");
        expect(verdict.reason).toContain("inside a repository's git directory");
      }
    }
    // A directory that is another repository's, outside the workspace, and a store a command
    // is told to use, are the rules'.
    for (const value of [
      landing("/w/other/.git/hooks", true),
      landing("/w/ws/.git/hooks", false, true),
      landing("/w/ws/src", true),
    ]) {
      expect(evaluateWithReason(seed(value, false), "auto", allowAll, opts).decision).toBe("allow");
    }
  });
});

/**
 * On macOS and Linux a `\` is an ordinary character of a name, so what stands between two `/`
 * is one name whatever it holds. The values are spelled as the runtime's canonicaliser spells
 * them there.
 */
describe("a name with a backslash in it is one name", () => {
  const WS = "/srv/ws";
  const allowAll: RuleSet = { ...emptyRuleSet, flag: [rule("alwaysAllow", "*", "flag")] };
  type Value = NonNullable<ToolCallContext["operativeValues"]>[number];

  /** A path in the workspace at `ws`. */
  const inside = (rel: string, ws = WS, over: Partial<Value> = {}): Value => ({
    kind: "path",
    canonical: [rel, `./${rel}`, `${ws}/${rel}`],
    spellings: [rel, `${ws}/${rel}`],
    ...over,
  });
  /** A path read from its absolute spelling alone. */
  const outside = (at: string, over: Partial<Value> = {}): Value => ({
    kind: "path",
    canonical: [],
    spellings: [at],
    outsideWorkspace: true,
    ...over,
  });

  /** The three checks, each keeping one place. */
  const CHECKS = [
    {
      name: "runtime state",
      readOnly: false,
      keeping: (kept: string): EvaluateOptions => ({ protectedRoots: [kept] }),
      says: "the runtime keeps its own record of the run",
    },
    {
      name: "store file",
      readOnly: false,
      keeping: (kept: string): EvaluateOptions => ({ protectedFiles: [kept] }),
      says: "a file a store keeps for itself",
    },
    {
      name: "credential",
      readOnly: true,
      keeping: (kept: string): EvaluateOptions => ({ credentialRoots: [kept] }),
      says: "names a credential file this run keeps from its tools",
    },
  ] as const;
  type Check = (typeof CHECKS)[number];

  const decide = (value: Value, readOnly: boolean, opts: EvaluateOptions) =>
    evaluateWithReason(
      { toolName: "SomeTool", input: {}, operativeValues: [value], readOnly, destructive: false },
      "auto",
      allowAll,
      { workspaceRoots: [WS], ...opts },
    );
  const refused = (value: Value, check: Check, opts: EvaluateOptions) => {
    const { decision, reason } = decide(value, check.readOnly, opts);
    const at = { check: check.name, value };
    expect({ ...at, decision }).toEqual({ ...at, decision: "deny" });
    expect(reason).toContain(check.says);
    expect(reason).toContain("no rule can allow that");
    return reason;
  };
  const kept = (value: Value, check: Check, opts: EvaluateOptions) => {
    const at = { check: check.name, value };
    expect({ ...at, decision: decide(value, check.readOnly, opts).decision }).toEqual({
      ...at,
      decision: "allow",
    });
  };

  const NAMES = ["x\\..\\..\\..\\..\\y", "x\\..\\..\\..\\..\\y/SKILL.md", "x\\y.txt"];

  test("in a kept directory, in the workspace and outside it", () => {
    for (const check of CHECKS) {
      for (const name of NAMES) {
        for (const caseInsensitive of [true, false]) {
          const over = caseInsensitive ? { caseInsensitive } : {};
          for (const dir of [".crewhaus/run", ".crewhaus/state/s/plans", "keys"]) {
            refused(inside(`${dir}/${name}`, WS, over), check, check.keeping(dir));
          }
          // By the relative spelling alone, and by the absolute one.
          const rel = { kind: "path" as const, canonical: [`keys/${name}`], ...over };
          refused(rel, check, check.keeping("keys"));
          const abs = { kind: "path" as const, canonical: [`${WS}/keys/${name}`], ...over };
          refused(abs, check, check.keeping(`${WS}/keys`));
        }
        refused(outside(`/srv/hangar/${name}`), check, check.keeping("/srv/hangar"));
        // Flagged outside, and in the workspace all the same.
        refused(outside(`${WS}/keys/${name}`), check, check.keeping("keys"));
      }
    }
  });

  test("a directory a call acts beneath, in a kept directory", () => {
    for (const check of CHECKS) {
      for (const name of NAMES) {
        const rel = `keys/${name}`;
        const beneath = [`${rel}/`, `./${rel}/`, `${WS}/${rel}/`];
        refused(inside(rel, WS, { beneath }), check, check.keeping("keys"));
        const at = `/srv/hangar/${name}`;
        refused(outside(at, { beneath: [`${at}/`] }), check, check.keeping("/srv/hangar"));
      }
    }
  });

  test("a directory a call acts beneath that holds a kept place, either with such a name", () => {
    for (const check of CHECKS) {
      for (const [dir, root] of [
        ["lib", "lib/k\\..\\..\\x"],
        ["li\\..\\..\\b", "li\\..\\..\\b/k\\..\\..\\..\\..\\x"],
      ] as const) {
        const opts = check.keeping(root);
        const walked = { beneath: [`${dir}/`, `./${dir}/`, `${WS}/${dir}/`] };
        refused(inside(dir, WS, walked), check, opts);
        refused(inside(dir, WS, { ...walked, caseInsensitive: true }), check, opts);
        // Known by its absolute place alone, in the workspace and outside it.
        refused(outside(`${WS}/${dir}`, { beneath: [`${WS}/${dir}/`] }), check, opts);
        const away = check.keeping(`/srv/o/${root}`);
        refused(outside(`/srv/o/${dir}`, { beneath: [`/srv/o/${dir}/`] }), check, away);
        kept(inside("src", WS, { beneath: ["src/", "./src/", `${WS}/src/`] }), check, opts);
      }
    }
  });

  test("a kept place, and a workspace, with such a name of its own", () => {
    const ws = "/srv/w\\..\\s";
    for (const check of CHECKS) {
      const at = { workspaceRoots: [ws] };
      for (const name of NAMES) {
        for (const root of ["/srv/ke\\pt", "/srv/ke\\..\\pt"]) {
          refused(outside(`${root}/${name}`), check, check.keeping(root));
          const exact = { kind: "path" as const, canonical: [`${root}/${name}`] };
          refused(exact, check, check.keeping(root));
        }
        refused(inside(`keys/${name}`, ws), check, { ...at, ...check.keeping("keys") });
        refused(outside(`${ws}/keys/${name}`), check, { ...at, ...check.keeping("keys") });
      }
      kept(inside("src/x.ts", ws), check, { ...at, ...check.keeping("keys") });
      // A directory that holds the workspace is not refused for the workspace's own places,
      // and is for one beside it.
      const above = outside("/srv", { beneath: ["/srv/"] });
      kept(above, check, { ...at, ...check.keeping(`${ws}/keys`) });
      kept(above, check, { ...at, ...check.keeping("keys") });
      refused(above, check, { ...at, ...check.keeping("/srv/s/keys") });
    }
  });

  test("a pattern is listed from the directory whose name it is", () => {
    const [floor, store] = CHECKS;
    for (const check of [floor, store]) {
      for (const name of ["x\\\\..\\\\..\\\\..\\\\..\\\\y", "x\\..\\..\\..\\..\\y"]) {
        const pattern = (at: string): Value => ({
          kind: "path",
          canonical: [at],
          globPattern: true,
        });
        refused(pattern(`keys/${name}/*.ts`), check, check.keeping("keys"));
        refused(pattern(`/srv/hangar/${name}/*.ts`), check, check.keeping("/srv/hangar"));
        kept(pattern(`src/${name}/*.ts`), check, check.keeping("keys"));
      }
      // A kept place in the directory a pattern lists, whose name the pattern spells with its
      // own escapes.
      for (const [at, root] of [
        ["li\\\\..\\\\..\\\\b", "li\\..\\..\\b/k"],
        [`${WS}/li\\\\..\\\\..\\\\..\\\\b`, "li\\..\\..\\..\\b/k"],
      ] as const) {
        const listed: Value = { kind: "path", canonical: [`${at}/*.ts`], globPattern: true };
        refused(listed, check, check.keeping(root));
        kept(listed, check, check.keeping(root.replace("b/k", "c/k")));
      }
    }
  });

  test("git's own directory is one by its name, and not by a part of another name", () => {
    const opts = { protectedRoots: [".crewhaus/run"] };
    for (const value of [
      inside(".git/x\\..\\..\\y"),
      inside("vendor/a/.git/x\\..\\..\\y"),
      outside(`${WS}/.git/x\\..\\..\\y`),
      inside("\\x/.git/y"),
      outside(`${WS}/\\x\\..\\..\\..\\..\\z/.git/y`),
    ]) {
      const { decision, reason } = decide(value, false, opts);
      expect({ value, decision }).toEqual({ value, decision: "deny" });
      expect(reason).toContain("inside a repository's git directory");
    }
    for (const value of [inside("x\\..\\..\\.git\\y"), outside("/srv/o/.git/x\\y")]) {
      expect({ value, decision: decide(value, false, opts).decision }).toEqual({
        value,
        decision: "allow",
      });
    }
  });

  test("anywhere else it keeps its decision", () => {
    for (const check of CHECKS) {
      for (const root of ["keys", `${WS}/keys`, "/srv/hangar"]) {
        for (const value of [
          inside("src/x\\y.ts"),
          inside("src/x\\..\\y.ts", WS, { caseInsensitive: true }),
          outside("/srv/other/x\\y"),
        ]) {
          kept(value, check, check.keeping(root));
        }
      }
    }
  });
});

describe("the state directory of a conversation that used private notes", () => {
  const WS = "/ws";
  const ROOTS = ["/ws/.crewhaus", ".crewhaus"];
  const OPTS: EvaluateOptions = { notesKeptOut: ROOTS, workspaceRoots: [WS] };
  const REASON =
    "was not run: this conversation used private notes, and what it writes into the harness's own folder (.crewhaus) would end up in its backups. Save it somewhere else in the working folder. No rule can allow that.";
  const everything: RuleSet = {
    ...emptyRuleSet,
    flag: [{ type: "alwaysAllow", pattern: "*", source: "flag" }],
  };
  type Value = NonNullable<ToolCallContext["operativeValues"]>[number];
  const value = (path: string, over: Partial<Value> = {}): Value => ({
    field: "path",
    kind: "path",
    canonical: [path],
    spellings: [path],
    ...over,
  });
  const naming = (...values: Value[]): ToolCallContext => ({
    toolName: "Write",
    input: {},
    operativeValues: values,
    readOnly: false,
    destructive: true,
  });
  const saying = (input: unknown): ToolCallContext => ({
    toolName: "mcp__files__save",
    input,
    readOnly: false,
    destructive: false,
  });
  const MODES = ["default", "auto", "plan", "bypass"] as const;
  /** The one answer each mode gives, under a rule that allows everything. */
  const answer = (call: ToolCallContext, opts = OPTS) => {
    const all = MODES.map((mode) => evaluateWithReason(call, mode, everything, opts));
    const denied = all.filter((r) => r.decision === "deny" && r.reason?.endsWith(REASON) === true);
    return denied.length === MODES.length ? "kept out" : denied.length === 0 ? "free" : "mixed";
  };

  test("a path in it is refused in every mode, whatever a rule allows", () => {
    for (const path of [
      ".crewhaus",
      ".crewhaus/skills/a.md",
      ".crewhaus/a-name-nobody-thought-of/x",
      "/ws/.crewhaus/skills/a.md",
      "sub/../.crewhaus/skills/a.md",
      "./.crewhaus/./skills/../prompts/a.md",
      ".crewhaus\\skills\\a.md",
    ]) {
      expect([path, answer(naming(value(path)))]).toEqual([path, "kept out"]);
    }
    const reason = evaluateWithReason(
      naming(value(".crewhaus/skills/a.md")),
      "default",
      everything,
      OPTS,
    ).reason;
    expect(reason).toBe(`\`Write\` ${REASON}`);
  });

  test("so is another letter case where the volume folds it, and the place a link leads to", () => {
    expect(answer(naming(value(".CrewHaus/Skills/a.md", { caseInsensitive: true })))).toBe(
      "kept out",
    );
    expect(
      answer(naming(value("notes/a.md", { canonical: ["notes/a.md", ".crewhaus/skills/a.md"] }))),
    ).toBe("kept out");
    // A state directory an operator keeps elsewhere and links to.
    const linked = { ...OPTS, notesKeptOut: [...ROOTS, "/data/state"] };
    const there = value("/data/state/skills/a.md", { outsideWorkspace: true });
    expect([answer(naming(there), linked), answer(naming(there))]).toEqual(["kept out", "free"]);
  });

  test("a call that acts beneath it, or beneath a directory that holds it, is refused; the workspace root is the rules'", () => {
    const beneath = (path: string) => naming(value(path, { beneath: [path] }));
    expect(answer(beneath(".crewhaus"))).toBe("kept out");
    expect(answer(beneath("."))).toBe("free");
    const nested = { ...OPTS, notesKeptOut: ["/ws/app/.crewhaus", "app/.crewhaus"] };
    expect([answer(beneath("app"), nested), answer(beneath("lib"), nested)]).toEqual([
      "kept out",
      "free",
    ]);
  });

  test("a call that only reads passes, and so does one beside it", () => {
    expect(answer({ ...naming(value(".crewhaus/skills/a.md")), readOnly: true })).not.toBe(
      "kept out",
    );
    for (const path of ["skills/a.md", "crewhaus/a.md", ".crewhaus-shared/a.md", "my.crewhaus/a"]) {
      expect([path, answer(naming(value(path)))]).toEqual([path, "free"]);
    }
  });

  test("the fields a call writes are what is read", () => {
    const copy = { ...naming(value(".crewhaus/skills/a.md")), floorValues: [value("out/a.md")] };
    expect(answer(copy)).toBe("free");
    expect(answer({ ...copy, floorValues: [value(".crewhaus/prompts/a.md")] })).toBe("kept out");
    // A tool that declares no place carries text.
    expect(answer({ ...saying({ text: "about .crewhaus" }), floorValues: [] })).toBe("free");
  });

  test("its worktrees are open, and nothing above or beside them", () => {
    const at = ".crewhaus/workspaces/app";
    for (const path of [`${at}/wt/x`, `${at}/wt/x/src/a.ts`, `/ws/${at}/wt/x/src/a.ts`]) {
      expect([path, answer(naming(value(path)))]).toEqual([path, "free"]);
      expect([path, answer(naming(value(path, { beneath: [path] })))]).toEqual([path, "free"]);
    }
    for (const path of [
      ".crewhaus/workspaces",
      at,
      `${at}/wt`,
      `${at}/wt-notes/x/a.md`,
      `${at}/repo/x`,
      ".crewhaus/workspaces/wt/x/a.md",
      ".crewhaus/other/app/wt/x",
      `${at}/wt/../../../skills/a.md`,
      // Each state directory in a path is asked by itself.
      `${at}/wt/x/.crewhaus/skills/a.md`,
      `/ws/${at}/wt/x/.crewhaus/skills/a.md`,
    ]) {
      expect([path, answer(naming(value(path)))]).toEqual([path, "kept out"]);
    }
    const link = `${at}/wt/x/link/a.md`;
    expect(answer(naming(value(link, { canonical: [link, ".crewhaus/skills/a.md"] })))).toBe(
      "kept out",
    );
  });

  test("the roots of a run hold in a worktree, and keep their own reasons", () => {
    const opts = {
      ...OPTS,
      protectedRoots: [".crewhaus/run", ".crewhaus/workspaces/app/repo"],
      protectedFiles: [".crewhaus/state/helper/focus.md"],
    };
    const reasonOf = (path: string) =>
      evaluateWithReason(naming(value(path)), "auto", everything, opts).reason ?? "";
    const git = ".crewhaus/workspaces/app/wt/x/.git/config";
    expect(reasonOf(git)).toContain("git directory");
    // That one is the roots' to answer alone.
    expect(answer(naming(value(git)))).toBe("free");
    expect(reasonOf(".crewhaus/run/x")).toContain("keeps its own record of the run");
    expect(reasonOf(".crewhaus/workspaces/app/repo/x")).toContain("keeps its own record");
    expect(reasonOf(".crewhaus/state/helper/focus.md")).toContain("a file a store keeps");
    expect(reasonOf(".crewhaus/skills/a.md")).toContain(REASON);
  });

  test("another harness's in the workspace counts by its name, and one above the workspace does not", () => {
    expect(answer(naming(value("apps/one/.crewhaus/skills/a.md")))).toBe("kept out");
    expect(answer(naming(value("apps/one/.crewhaus/workspaces/app/wt/x/a.ts")))).toBe("free");
    // A run whose own directory lies below one.
    const own = "/h/.crewhaus/rehearsal-work/r1";
    const opts = { notesKeptOut: [`${own}/.crewhaus`, ".crewhaus"], workspaceRoots: [own] };
    const file = value("src/a.ts", { canonical: ["src/a.ts", `${own}/src/a.ts`] });
    expect(answer(naming(file), opts)).toBe("free");
    expect(answer(naming(value(`${own}/.crewhaus/skills/a.md`)), opts)).toBe("kept out");
    // With the directory itself left out, a name in the workspace still counts.
    expect(answer(naming(value(".crewhaus/skills/a.md")), { ...OPTS, notesKeptOut: [] })).toBe(
      "kept out",
    );
  });

  test("a tool that declares no paths: each text with the name by itself, or as a directory's", () => {
    for (const text of [
      ".crewhaus/skills/a.md",
      "echo hi > .crewhaus/skills/a.md",
      "cp a '.CREWHAUS' && ls",
      "mail my.crewhaus.dev about .crewhaus",
      '{"path":".crewhaus"}',
      "file:///ws/%2Ecrewhaus/skills/a.md",
      "sub/../.crewhau\u017F/skills",
      // With a separator after it, whatever stands before it.
      "x.crewhaus/y",
      "tar -xf a.tar -C.crewhaus/skills",
      '{"cmd":"cd x\\n.crewhaus/run"}',
      "copy a x.crewhaus\\skills",
      // With percent escapes undone.
      "http://h/save?path=%2Fws%2F.crewhaus%2Fskills%2Fa.md",
      "%2Ecrewhaus/skills",
      "save to %2ecrewhau%C5%BF%2fskills",
    ]) {
      expect([text, answer(saying({ text }))]).toEqual([text, "kept out"]);
      expect([text, answer(saying({ deep: [{ [text]: 1 }] }))]).toEqual([text, "kept out"]);
    }
    for (const text of [
      "my.crewhaus.dev",
      ".crewhaus-shared/x",
      ".crewhaus_old",
      "my%2Ecrewhaus.dev",
      "%2Ecrewhaus-shared/x",
      "100% of x.crewhaus",
      "\u{1D49C}.crewhaus",
      "crewhaus",
      "lunch at noon",
    ]) {
      expect([text, answer(saying({ text }))]).toEqual([text, "free"]);
    }
    expect(answer({ ...saying({ text: ".crewhaus/x" }), readOnly: true })).not.toBe("kept out");
    // One that an operator keeps elsewhere, by what a `~` may stand for.
    const elsewhere = { ...OPTS, notesKeptOut: [...ROOTS, "/data/state"], homeRoots: ["/home/u"] };
    expect(answer(saying({ text: "~state/skills/a.md" }), elsewhere)).toBe("kept out");
  });

  test("a place that can't be told, and an input that is not read whole, say what to do instead", () => {
    const untold = evaluateWithReason(
      naming(value("x", { anywhere: true })),
      "bypass",
      everything,
      OPTS,
    );
    expect(untold.decision).toBe("deny");
    expect(untold.reason).toContain("where a path in the call leads cannot be told");
    expect(untold.reason).toContain("a conversation that used private notes does not do");
    let deep: unknown = "x";
    for (let i = 0; i <= MAX_INPUT_DEPTH; i++) deep = [deep];
    const unread = evaluateWithReason(saying(deep), "bypass", everything, OPTS);
    expect(unread.decision).toBe("deny");
    expect(unread.reason).toContain("Send it in smaller parts");
  });

  test("without the option nothing is asked", () => {
    for (const call of [naming(value(".crewhaus/skills/a.md")), saying({ text: ".crewhaus/x" })]) {
      for (const mode of ["default", "auto", "bypass"] as const) {
        expect(evaluateWithReason(call, mode, everything, {})).toEqual({ decision: "allow" });
      }
    }
  });
});
