/**
 * The per-rule checks of `permissionRuleProblems` do a bounded amount of
 * work: every match of a tool glob against a tool, every near-miss
 * comparison, every read of the tools or the declared servers and every
 * character of a rule's text read or compiled is charged; a literal tool
 * glob is looked up rather than matched against each tool, a wildcard one is
 * matched once per distinct glob and only against the tools that can match
 * it; and where the bound is reached one `rule-not-checked` note says so.
 */
import { describe, expect, test } from "bun:test";
import {
  type PermissionRuleProblem,
  type PermissionRuleProblemsInput,
  RULE_PROBLEM_LIMITS,
  type RuleToolDescriptor,
  compilePattern,
  matchesToolName,
  permissionRuleProblems,
} from "./index";

type Rule = { readonly type: string; readonly pattern: string };
const deny = (pattern: string): Rule => ({ type: "alwaysDeny", pattern });
const allow = (pattern: string): Rule => ({ type: "alwaysAllow", pattern });

/** `i` written in the letters a to y (never z). */
const letters = (i: number): string => {
  let out = "";
  let n = i;
  do {
    out = String.fromCharCode(0x61 + (n % 25)) + out;
    n = Math.floor(n / 25);
  } while (n > 0);
  return out;
};

/** 640 distinct tool names of 20 to 40 characters, none holding a z or a Z. */
const KNOWN: ReadonlyArray<RuleToolDescriptor> = Array.from({ length: 640 }, (_, i) => ({
  name: `Tool${letters(i)}X`.padEnd(20 + (i % 21), "y"),
}));
const LONGEST_KNOWN = Math.max(...KNOWN.map((t) => t.name.length));

/** The total length of the tools' names and keys, plus one a tool: what a read of their strings is charged. */
const charsOf = (tools: ReadonlyArray<RuleToolDescriptor>): number =>
  tools.reduce((n, t) => n + 1 + t.name.length + (t.key?.length ?? 0), 1);

/** The characters the findings say: each message, and each fix. */
const findingText = (found: ReadonlyArray<PermissionRuleProblem>): number =>
  found.reduce((n, p) => n + p.message.length + (p.suggestion?.length ?? 0), 0);

/** The findings and the steps charged, with the budget `steps`. */
function checked(
  rules: ReadonlyArray<Rule>,
  steps: number,
  input: Partial<PermissionRuleProblemsInput> = {},
): { readonly found: PermissionRuleProblem[]; readonly charged: number } {
  const budget = { steps };
  const found = permissionRuleProblems({
    rules,
    granted: [],
    known: KNOWN,
    mcpServers: [],
    ...input,
    budget,
  });
  return { found, charged: steps - budget.steps };
}

describe("the per-rule checks do a bounded amount of work", () => {
  test("each state a tool glob's match visits is charged", () => {
    // It reaches no tool and no declared server, and every known name holds
    // its letters, so it is matched against every one: about 2,000 live
    // states at each character read.
    const glob = `${"**".repeat(1000)}oolX`;
    const { found, charged } = checked([deny(glob)], 1e12);
    expect(found).toEqual([]);
    // Each name is read at least once against about 1,000 live states. The
    // array each match fills (at most 2,003 states, two matches a name)
    // stays far below this.
    expect(charged).toBeGreaterThanOrEqual(KNOWN.length * 20 * 1000);
  }, 20_000); // about 1,300 matches of a 2,000-state glob: slow on CI runners

  test("a rule past the bound gets one note, and nothing else", () => {
    const glob = `${"**".repeat(4000)}oolX`;
    const { found, charged } = checked([deny(glob)], RULE_PROBLEM_LIMITS.steps);
    expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`])).toEqual([
      ["rule-not-checked", `alwaysDeny ${glob}`],
    ]);
    expect(found[0]?.message).toBe(
      `rule "alwaysDeny ${glob}": the permission rule checks do a bounded amount of work and stopped here, so this rule, the rules after it and any later list were not checked for a tool name or argument that can never match.`,
    );
    // The check stops at the first charge past the bound: at most one
    // match of the longest name (with its array) more.
    const oneMatch = LONGEST_KNOWN * (2 * glob.length + 1) + 2 * glob.length + 1;
    expect(charged).toBeGreaterThanOrEqual(RULE_PROBLEM_LIMITS.steps);
    expect(charged).toBeLessThanOrEqual(RULE_PROBLEM_LIMITS.steps + oneMatch);
  }, 20_000); // the whole bound's matching: slow on CI runners

  test("a match that would pass the bound stops inside itself", () => {
    // One rule, and one tool whose name it reads to the end and does not
    // match: the whole match is over 100 times the budget.
    const glob = `${"*a".repeat(1000)}*b`;
    const name = `${"a".repeat(2000)}bc`;
    const whole = { steps: 0 };
    expect(matchesToolName(compilePattern(glob), name, whole)).toBe(false);
    const steps = 25_000;
    expect(whole.steps).toBeGreaterThan(100 * steps);
    const { found, charged } = checked([deny(glob)], steps, { known: [{ name }] });
    expect(found.map((p) => [p.code, p.pattern])).toEqual([["rule-not-checked", glob]]);
    // Past the budget by at most the states one character is read against
    // and the one array the match fills, each at most 2 states a character
    // of the glob and one.
    expect(charged).toBeGreaterThanOrEqual(steps);
    expect(charged).toBeLessThanOrEqual(steps + 2 * (2 * glob.length + 1));
  });

  test("a match given a limit it does not reach answers and counts as one with none", () => {
    const names = ["Read", "mcp__gh__read_file", "mcp__gh", "gh__read_file", "a".repeat(50), ""];
    const globs = ["Read", "gh__*", "mcp__gh__*", "*a*a*a", "**", "gh__read_file", "R?ad"];
    let matched = 0;
    for (const glob of globs) {
      const compiled = compilePattern(glob);
      for (const name of names) {
        for (const match of [
          (work: { steps: number }) => compiled._toolRe.test(name, work),
          (work: { steps: number }) => matchesToolName(compiled, name, work),
        ]) {
          const free = { steps: 7 };
          const answer = match(free);
          const limited = { steps: 7, limit: free.steps + 1 };
          expect({ glob, name, answer: match(limited), steps: limited.steps }).toEqual({
            glob,
            name,
            answer,
            steps: free.steps,
          });
          if (answer) matched++;
          // At the limit it answers `false`, which its count says proves
          // nothing. (An empty name visits no state, so it has no limit.)
          if (free.steps === 7) continue;
          const stopped = { steps: 7, limit: free.steps };
          expect({ glob, name, answer: match(stopped) }).toEqual({ glob, name, answer: false });
          expect(stopped.steps).toBeGreaterThanOrEqual(stopped.limit);
        }
      }
    }
    expect(matched).toBeGreaterThanOrEqual(15);
  });

  test("reading an MCP tool's older spelling is charged its name's length", () => {
    // The glob settles at the first character, so the name's length is the
    // rest of what the match costs.
    const name = `mcp__${"a".repeat(1000)}`;
    const work = { steps: 0 };
    expect(matchesToolName(compilePattern("z*"), name, work)).toBe(false);
    expect(work.steps).toBeGreaterThanOrEqual(name.length);
    // No other name has one.
    const other = { steps: 0 };
    expect(matchesToolName(compilePattern("z*"), "a".repeat(1000), other)).toBe(false);
    expect(other.steps).toBeLessThan(10);
  });

  test("each match's working array is paid for by the steps it is charged", () => {
    // Each glob fails at the second character of each name, so its matches
    // visit few states, while each fills an array as long as the glob's
    // automaton. An MCP tool's name is matched in both its spellings, each
    // filling one; `*/` takes nearly as many states as the bound charged.
    const mcp = Array.from({ length: 200 }, (_, i) => ({ name: `mcp__a${letters(i)}__bX` }));
    const Real = globalThis.Int32Array;
    let allocated = 0;
    class Counted extends Real {
      constructor(...args: ConstructorParameters<typeof Real>) {
        super(...args);
        allocated += this.length;
      }
    }
    for (const [glob, known, calls] of [
      [`?X${"**".repeat(4000)}`, KNOWN, 2 * KNOWN.length],
      [`?X${"*/".repeat(4000)}`, mcp, 3 * mcp.length],
    ] as const) {
      allocated = 0;
      globalThis.Int32Array = Counted as typeof Real;
      let result: ReturnType<typeof checked>;
      try {
        result = checked([deny(glob)], 1e12, { known });
      } finally {
        globalThis.Int32Array = Real;
      }
      expect(result.found).toEqual([]);
      // The matches ran: every name was matched, and its fold.
      expect(allocated).toBeGreaterThanOrEqual(calls * 8000);
      expect(allocated).toBeLessThanOrEqual(result.charged);
    }
  }, 20_000); // about 1,900 arrays of 8,000 to 12,000 elements: slow on CI runners

  /** 5,800 distinct names no known tool has, each `length(i)` long. */
  const unknownNames = (length: (i: number) => number): Rule[] =>
    Array.from({ length: 5800 }, (_, i) => deny(`Nn${letters(i)}W`.padEnd(length(i), "v")));

  test("a near-miss search compares only the known names within reach, and each cell is charged", () => {
    // Lengths among the known names' (20 to 40), and lengths at least 3
    // past the longest, so no known name is within reach of any of them.
    const near = unknownNames((i) => 20 + (i % 21));
    const far = unknownNames((i) => LONGEST_KNOWN + 3 + (i % 5));
    let within = 0;
    for (const rule of near) {
      for (const tool of KNOWN) {
        if (Math.abs(tool.name.length - rule.pattern.length) <= 2) within++;
      }
    }
    const nearChecked = checked(near, 1e12);
    const farChecked = checked(far, 1e12);
    expect(nearChecked.found.length).toBe(5800);
    expect(farChecked.found.length).toBe(5800);
    expect(new Set(nearChecked.found.map((p) => p.code))).toEqual(new Set(["tool-not-known"]));
    // Each comparison works out at least 10 cells of its table.
    expect(nearChecked.charged - farChecked.charged).toBeGreaterThanOrEqual(10 * within);
    // A rule out of reach of every known name costs its text and a few
    // lookups, never a step per known name: against 640 known names it
    // costs what it costs against one, but for the indexes, built once.
    const againstOne = checked(far, 1e12, { known: KNOWN.slice(0, 1) });
    expect(againstOne.found.length).toBe(5800);
    expect(farChecked.charged - againstOne.charged).toBeLessThanOrEqual(
      5800 * 20 + 10 * charsOf(KNOWN),
    );

    // With the default bound, the same findings up to the rule where it
    // stopped, then one note there.
    const bounded = permissionRuleProblems({
      rules: near,
      granted: [],
      known: KNOWN,
      mcpServers: [],
    });
    const note = bounded.at(-1);
    expect(note?.code).toBe("rule-not-checked");
    const stoppedAt = near.findIndex((r) => r.pattern === note?.pattern);
    expect(stoppedAt).toBeGreaterThan(0);
    expect(bounded.slice(0, -1)).toEqual(nearChecked.found.slice(0, stoppedAt));
  }, 20_000); // 5,800 rules against 640 names: slow on CI runners

  test("calls that share a budget share the bound, and a spent one checks nothing", () => {
    const budget = { steps: RULE_PROBLEM_LIMITS.steps };
    const input = { granted: [], known: KNOWN, mcpServers: [], budget };
    const first = permissionRuleProblems({ ...input, rules: [deny(`${"**".repeat(4000)}oolX`)] });
    expect(first.map((p) => p.code)).toEqual(["rule-not-checked"]);
    expect(budget.steps).toBeLessThanOrEqual(0);
    // A later list with a finding of its own is not checked, and gets no
    // second note.
    expect(permissionRuleProblems({ ...input, rules: [deny("Nnope")] })).toEqual([]);
    // Without a budget of its own, a call gets the default.
    expect(
      permissionRuleProblems({
        granted: [],
        known: KNOWN,
        mcpServers: [],
        rules: [deny("Nnope")],
      }).map((p) => p.code),
    ).toEqual(["tool-not-known"]);
  }, 20_000); // the whole bound's matching: slow on CI runners

  test("a literal tool name is looked up, and gets the findings a match against each tool gives", () => {
    const known: RuleToolDescriptor[] = [
      { name: "WebFetch", key: "webFetch", destructive: false, requiresSandbox: false },
      { name: "RemovePath", key: "removePath" },
      { name: "Read", key: "read", destructive: false, requiresSandbox: false },
      { name: "CodeGraphSearch", key: "codegraphSearch" },
      { name: "mcp__fs__read_file" },
      ...KNOWN,
    ];
    const granted = [known[0] as RuleToolDescriptor, known[2] as RuleToolDescriptor];
    // Literal names in each branch, escaped forms among them, with the
    // findings (code and fix) an allow and a deny of each get.
    const table: ReadonlyArray<
      readonly [
        string,
        ReadonlyArray<readonly [string, string | null]>,
        ReadonlyArray<readonly [string, string | null]>,
      ]
    > = [
      ["WebFetch", [], []],
      ["Web\\Fetch", [], []],
      ["webFetch", [["tool-key-not-name", "WebFetch"]], [["tool-key-not-name", "WebFetch"]]],
      ["removePath", [["tool-key-not-name", "RemovePath"]], [["tool-key-not-name", "RemovePath"]]],
      ["REMOVEPATH", [["unknown-tool", null]], [["unknown-tool", "RemovePath"]]],
      ["remove_path", [["unknown-tool", null]], [["unknown-tool", "RemovePath"]]],
      ["Remov\\ePath", [], []],
      ["RemovPath", [["unknown-tool", null]], [["unknown-tool", "RemovePath"]]],
      ["Reed", [["unknown-tool", "Read"]], [["unknown-tool", "Read"]]],
      ["mcp__fs__x", [], []],
      ["mcp__nope__x", [["unknown-mcp-server", null]], [["unknown-mcp-server", null]]],
      ["fs__read_file", [], []],
      ["Codegraph", [["tool-not-known", null]], [["tool-not-known", null]]],
      ["Nothing", [["tool-not-known", null]], [["tool-not-known", null]]],
      ["mcp__fs__read_file", [], []],
      [
        "toolaxyyyyyyyyyyyyyy",
        [["unknown-tool", null]],
        [["unknown-tool", "ToolaXyyyyyyyyyyyyyy"]],
      ],
    ];
    let hits = 0;
    for (const [name, onAllow, onDeny] of table) {
      for (const [rule, want] of [
        [allow(name), onAllow],
        [deny(name), onDeny],
      ] as const) {
        const found = permissionRuleProblems({
          rules: [rule],
          granted,
          known,
          mcpServers: ["fs"],
        }).map((p) => [p.code, p.suggestion ?? null]);
        expect({ rule, found }).toEqual({ rule, found: want as Array<[string, string | null]> });
        hits += found.length;
      }
    }
    expect(hits).toBe(20);
    // Each literal costs a few lookups, not a read of every tool: the
    // tools' strings and their indexes are read once, and the rest is under
    // 100 steps a rule.
    const { charged } = checked(
      table.map(([name]) => deny(name)),
      1e12,
      { granted, known, mcpServers: ["fs"] },
    );
    expect(charged).toBeLessThan(5 * charsOf(known) + table.length * 100);
    // The tools' strings are read for the names, the keys and both folded,
    // each charged by its length.
    expect(charged).toBeGreaterThan(2 * charsOf(known));
  });

  test("a wildcard tool glob with a fixed start is matched only against the tools that start with it", () => {
    // 100 rules for servers the spec does not declare: each reads no known
    // tool, so each costs a few binary searches, not a match per tool.
    const rules = Array.from({ length: 100 }, (_, i) => allow(`mcp__server${i}__*`));
    const { found, charged } = checked(rules, 1e12);
    expect(found.map((p) => p.code)).toEqual(Array(100).fill("unknown-mcp-server"));
    // Past the strings read once, each more rule costs its text (compiled
    // twice, as written and capitalised), what its finding says, and under
    // 100 steps more.
    const one = checked(rules.slice(0, 1), 1e12);
    const text = rules
      .slice(1)
      .reduce((n, r) => n + 16 * r.pattern.length, findingText(found.slice(1)));
    expect(charged - one.charged).toBeLessThan(text + 99 * 100);
    // A tool's old MCP spelling starts where the glob does too: `fs__read*`
    // reaches mcp__fs__read_file, whose argument it then checks.
    const granted: RuleToolDescriptor[] = [{ name: "mcp__fs__read_file", operativeArgs: [] }];
    expect(
      permissionRuleProblems({
        rules: [deny("fs__read*(secrets/**)")],
        granted,
        known: KNOWN,
        mcpServers: [],
      }).map((p) => [p.code, p.suggestion]),
    ).toEqual([["argument-not-scoped", "fs__read*"]]);
  });

  test("an ordinary rule list gets the findings of an unbounded check", () => {
    const rules = [
      allow("Toolb"),
      deny("Tool*X*"),
      allow("Toolax*"),
      deny("toolayyyyyyyyyyyyyyy"),
      deny("ToolaXyyyyyyyyyyyyyy"),
      deny("ToolaXyyyyyyyyyyyyy"),
      deny("mcp__gh__x"),
      deny("mcp__nope__x"),
    ];
    const found = permissionRuleProblems({ rules, granted: [], known: KNOWN, mcpServers: ["gh"] });
    expect(found.some((p) => p.code === "rule-not-checked")).toBe(false);
    expect(found.length).toBeGreaterThanOrEqual(3);
    expect(found).toEqual(
      permissionRuleProblems({
        rules,
        granted: [],
        known: KNOWN,
        mcpServers: ["gh"],
        budget: { steps: Number.POSITIVE_INFINITY },
      }),
    );
  });

  test("a glob ending in /** reaches the tool its text before the / names", () => {
    // `X/**` matches `X` itself, so each of these reaches the tool it names
    // and gets that tool's findings.
    const known: RuleToolDescriptor[] = [
      { name: "WebFetch", key: "webFetch", operativeArgs: [{ kind: "url", field: "url" }] },
      { name: "Bash", key: "bash", operativeArgs: [] },
      { name: "RemovePath", key: "removePath" },
      { name: "Read", key: "read", destructive: false, requiresSandbox: false },
      { name: "mcp__fs__read_file" },
      ...KNOWN,
    ];
    const table: ReadonlyArray<
      readonly [Rule, ReadonlyArray<RuleToolDescriptor>, ReadonlyArray<string>]
    > = [
      [deny("webFetch/**"), [], ["tool-key-not-name"]],
      [deny("bash/**"), [], ["tool-key-not-name"]],
      [deny("removePath/**"), [], ["tool-key-not-name"]],
      [deny("BASH/**"), [], ["unknown-tool"]],
      [deny("READ/**"), [], ["unknown-tool"]],
      [deny("read/_**"), [], ["unknown-tool"]],
      [deny("read/**_"), [], ["unknown-tool"]],
      [deny("Read\\/**"), [], []],
      [deny("Bash/**(x)"), [known[1] as RuleToolDescriptor], ["argument-not-scoped"]],
      [
        deny("WebFetch/**(GET https://x)"),
        [known[0] as RuleToolDescriptor],
        ["argument-cannot-match"],
      ],
      [allow("mcp__fs__read_file/**"), [known[4] as RuleToolDescriptor], []],
    ];
    let hits = 0;
    for (const [rule, granted, want] of table) {
      const found = permissionRuleProblems({ rules: [rule], granted, known, mcpServers: [] }).map(
        (p) => p.code,
      );
      expect({ rule, found }).toEqual({ rule, found: [...want] });
      hits += found.length;
    }
    expect(hits).toBe(9);
  });

  test("a wildcard glob repeated across rules and lists is matched once", () => {
    // Every known name holds its letters and none matches it, so a read of
    // the tools matches each of them.
    const glob = "*oolX*yX";
    const once = checked([deny(glob)], 1e12);
    expect(once.found).toEqual([]);
    const budget = { steps: 1e12 };
    const input = { granted: [], known: KNOWN, mcpServers: [], budget };
    expect(permissionRuleProblems({ ...input, rules: [deny(glob)] })).toEqual([]);
    expect(
      permissionRuleProblems({ ...input, rules: Array.from({ length: 99 }, () => deny(glob)) }),
    ).toEqual([]);
    // The 99 repeats cost their text and a few lookups each: far less than
    // one more read of the tools.
    const repeats = 1e12 - budget.steps - once.charged;
    expect(repeats).toBeLessThan(99 * (30 * glob.length + 50));
    expect(once.charged).toBeGreaterThan(2 * KNOWN.length * 20);
  });

  test("a wildcard glob is matched only against the tools that hold its letters and are long enough for it", () => {
    // `z` is in no known name, and no known name is 41 characters long:
    // each tool read is charged a step and skipped, never matched.
    for (const family of [
      (i: number) => `*oolX*y${"z".repeat(i + 1)}`,
      (i: number) => `${"?".repeat(41 + i)}*`,
    ]) {
      const one = checked([deny(family(0))], 1e12);
      const many = checked(
        Array.from({ length: 11 }, (_, i) => deny(family(i))),
        1e12,
      );
      expect(many.found).toEqual([]);
      const extra = many.charged - one.charged;
      const text = Array.from({ length: 10 }, (_, i) => 30 * family(i + 1).length).reduce(
        (a, b) => a + b,
      );
      // Each distinct glob reads at least the known names and the folded
      // ones, a step each, and matches none of them.
      expect(extra).toBeGreaterThanOrEqual(10 * 2 * KNOWN.length);
      expect(extra).toBeLessThan(10 * 4 * KNOWN.length * 3 + text);
    }
  });

  test("a wildcard glob with a fixed start reads each tool that starts with it, a step for each", () => {
    // Every known name starts with `Tool` and none holds a `z`: each
    // distinct glob finds them all by their start (and `tool` for the folded
    // names), and is charged twice for each one, once found and once read.
    const one = checked([deny("Tool*yz")], 1e12);
    const many = checked(
      Array.from({ length: 11 }, (_, i) => deny(`Tool*y${"z".repeat(i + 1)}`)),
      1e12,
    );
    expect(many.found).toEqual([]);
    const extra = many.charged - one.charged;
    expect(extra).toBeGreaterThanOrEqual(10 * 2 * 2 * KNOWN.length);
    expect(extra).toBeLessThan(10 * 2 * 2 * KNOWN.length * 2);
  });

  test("each read of the declared servers is charged by their names", () => {
    const servers = Array.from({ length: 500 }, (_, i) => `server${letters(i)}`);
    const cost = servers.reduce((n, s) => n + 1 + s.length, 0);
    const rules = Array.from({ length: 100 }, (_, i) => deny(`Nnope${letters(i)}`));
    const without = checked(rules, 1e12);
    const withServers = checked(rules, 1e12, { mcpServers: servers });
    expect(withServers.found).toEqual(without.found);
    // Every rule reads them all, and they are read into a set once.
    expect(withServers.charged - without.charged).toBeGreaterThanOrEqual(100 * cost + cost);
    const oneRule = checked(rules.slice(0, 1), 1e12, { mcpServers: servers });
    const oneWithout = checked(rules.slice(0, 1), 1e12);
    expect(oneRule.charged - oneWithout.charged).toBeGreaterThanOrEqual(2 * cost);
    // A bound the rules without the servers stay well under stops the list
    // once the servers' reads spend it: one note, last.
    const bounded = checked(rules, without.charged + 20 * cost, { mcpServers: servers });
    expect(bounded.found.filter((p) => p.code === "rule-not-checked").length).toBe(1);
    expect(bounded.found.at(-1)?.code).toBe("rule-not-checked");
    expect(bounded.found.length).toBeLessThan(rules.length);
  });

  test("each tool a literal name is found on is charged", () => {
    // 500 known tools share one name: each lookup of it charges them all.
    const known = Array.from({ length: 500 }, () => ({ name: "Dup" }));
    const one = checked([deny("Dup")], 1e12, { known });
    const many = checked(
      Array.from({ length: 100 }, () => deny("Dup")),
      1e12,
      { known },
    );
    expect(many.found).toEqual([]);
    expect(many.charged - one.charged).toBeGreaterThanOrEqual(99 * 500);
  });

  test("each character of a rule's text is charged, so long rules reach the bound", () => {
    // 200 rules of one 100,000-character name, then of the same with a `*`:
    // each is looked up, or skipped by every tool, in a few steps, while
    // its text is read and compiled.
    for (const pattern of [`Nn${"a".repeat(100_000)}`, `Nn${"a".repeat(100_000)}*`]) {
      // One rule's text is read a few times, compiled, folded, and its fold
      // compiled, each charged by its length.
      expect(checked([deny(pattern)], 1e12).charged).toBeGreaterThanOrEqual(15 * pattern.length);
      const rules = Array.from({ length: 200 }, () => deny(pattern));
      const found = permissionRuleProblems({ rules, granted: [], known: KNOWN, mcpServers: [] });
      expect(found.filter((p) => p.code === "rule-not-checked").length).toBe(1);
      expect(found.at(-1)?.code).toBe("rule-not-checked");
      expect(found.length).toBeLessThan(rules.length);
    }
    // 250,000 characters of ordinary rules stay far under it.
    const granted: RuleToolDescriptor[] = [
      { name: "Bash", key: "bash", operativeArgs: [{ kind: "command", field: "command" }] },
      { name: "Read", key: "read", operativeArgs: [{ kind: "path", field: "file_path" }] },
    ];
    const ordinary: Rule[] = [];
    for (let i = 0, chars = 0; chars < 250_000; i++) {
      const rule =
        i % 2 === 0
          ? deny(`Bash(git push origin feature-${i}*)`)
          : allow(`Read(src/module-${i}/**)`);
      ordinary.push(rule);
      chars += rule.pattern.length;
    }
    const { found, charged } = checked(ordinary, 1e12, { granted, known: [...granted, ...KNOWN] });
    expect(found).toEqual([]);
    expect(charged).toBeLessThan(RULE_PROBLEM_LIMITS.steps / 4);
  }, 20_000); // about 1.6 MB of rule text read and compiled: slow on CI runners

  test("an argument is read once for a rule, however many tools the rule reaches", () => {
    // 25 tools whose only argument is a URL, and an argument no URL can
    // match: every tool is read, and the argument once.
    const urlTools = Array.from({ length: 25 }, (_, i) => ({
      name: `Url${letters(i)}`,
      operativeArgs: [{ kind: "url", field: "url" }],
    }));
    const arg = ` ${"a".repeat(100_000)}`;
    const rule = deny(`Url*(${arg})`);
    const all = checked([rule], 1e12, { granted: urlTools, known: urlTools });
    const oneTool = checked([rule], 1e12, { granted: urlTools.slice(0, 1), known: urlTools });
    expect(all.found.map((p) => p.code)).toEqual(["argument-cannot-match"]);
    expect(oneTool.found.map((p) => p.code)).toEqual(["argument-cannot-match"]);
    // Its text is charged once, and each more tool a few steps.
    expect(all.charged).toBeGreaterThanOrEqual(8 * arg.length);
    expect(all.charged - oneTool.charged).toBeLessThan(24 * 100);
    // The same rule many times reaches the bound, with one note.
    const repeated = permissionRuleProblems({
      rules: Array.from({ length: 200 }, () => rule),
      granted: urlTools,
      known: urlTools,
      mcpServers: [],
    });
    expect(repeated.filter((p) => p.code === "rule-not-checked").length).toBe(1);
    expect(repeated.at(-1)?.code).toBe("rule-not-checked");
  }, 20_000); // 200 rules of 100,000 characters: slow on CI runners
});

/**
 * Each charge of the per-rule checks, restated from rule-problems.ts so a
 * test can count a call's work term by term. A test built on these fails
 * when the one charge it isolates is no longer made.
 */
const charge = {
  /** A rule's text, read a few times. */
  text: (pattern: string): number => 4 * pattern.length + 1,
  /** A pattern compiled. */
  compile: (pattern: string): number => 4 * pattern.length + 1,
  /** A tool glob folded. */
  fold: (glob: string): number => 2 * glob.length + 1,
  /** What every string a tool glob matches has, read from its text. */
  facts: (glob: string): number => glob.length + 1,
  /** A literal looked up, or a wildcard's earlier reach reused: one step, and one per tool it holds. */
  lookup: (hits: number): number => 1 + hits,
  /** A binary search of `n` sorted strings. */
  search: (n: number): number => 1 + Math.ceil(Math.log2(n + 1)),
  /** Every read of the declared servers. */
  serversRead: (servers: ReadonlyArray<string>): number =>
    servers.reduce((n, s) => n + 1 + s.length, 0) + 1,
  /** One known name looked up. */
  isKnownName: 1,
  /** The lengths a near-miss search reads, within `cap` of the name's. */
  lengthWindow: (cap: number): number => 2 * cap + 1,
  /** One server looked up. */
  isServer: 1,
  /** One tool's declared arguments read by the argument check. */
  argumentsOf: (declared: number): number => 1 + declared,
  /** The names of the tools a finding lists, joined. */
  joinedNames: (names: ReadonlyArray<string>): number =>
    names.reduce((n, name) => n + name.length + 2, 1),
  // The builds, each made once for every call that shares a budget and the
  // same tool and server lists.
  /** One tool list's strings for one field. */
  table: (tools: ReadonlyArray<RuleToolDescriptor>): number => charsOf(tools),
  /** A table's index by string. */
  index: (values: number): number => values + 1,
  /** A table's strings sorted. */
  sort: (strings: number): number => (strings + 1) * Math.ceil(Math.log2(strings + 2)),
  /** The granted tools, then the known ones. */
  pool: (granted: number, known: number): number => granted + known,
  /** The known names, as a set. */
  knownNames: (known: number): number => known + 1,
  /** The known names, by length. */
  knownByLength: (known: number): number => known + 1,
  /** The declared servers, as a set. */
  serverSet: (servers: ReadonlyArray<string>): number =>
    servers.reduce((n, s) => n + 1 + s.length, 0) + 1,
} as const;

describe("every charge of the per-rule checks is counted", () => {
  test("a wildcard glob repeated in later rules pays a step for each tool it reached, each time", () => {
    // `*` reaches all 50 granted tools. A repeat of it reads its text,
    // compiles it, reads its facts and reuses what it reached.
    const granted = Array.from({ length: 50 }, (_, i) => ({ name: `Tool${letters(i)}` }));
    const one = checked([deny("*")], 1e12, { granted });
    const many = checked(
      Array.from({ length: 99 }, () => deny("*")),
      1e12,
      { granted },
    );
    expect(many.found).toEqual([]);
    const repeat =
      charge.text("*") + charge.compile("*") + charge.facts("*") + charge.lookup(granted.length);
    expect(many.charged - one.charged).toBe(98 * repeat);
  });

  test("each server a rule names is looked up and charged", () => {
    const n = 40;
    const declared = Array.from({ length: n }, (_, i) => `s${letters(i)}`);
    // Same lengths, same lookups: the declared servers' rules end at the
    // declared server; the others look their server up and are reported.
    const onDeclared = checked(
      declared.map((s) => deny(`mcp__${s}__x`)),
      1e12,
      { mcpServers: declared },
    );
    const onUndeclared = checked(
      Array.from({ length: n }, (_, i) => deny(`mcp__t${letters(i)}__x`)),
      1e12,
      { mcpServers: declared },
    );
    expect(onDeclared.found).toEqual([]);
    expect(onUndeclared.found.map((p) => p.code)).toEqual(Array(n).fill("unknown-mcp-server"));
    expect(onUndeclared.charged - onDeclared.charged).toBe(
      n * charge.isServer + findingText(onUndeclared.found),
    );
  });

  test("a literal name no tool has is looked up among the known names, and the lengths within reach are read", () => {
    // Names out of reach of every known one (none within 2 of their
    // length), starting with a capital and holding no `_`, `-` or space.
    const rules = Array.from({ length: 300 }, (_, i) =>
      deny(`Nn${letters(i)}W`.padEnd(LONGEST_KNOWN + 3 + (i % 5), "v")),
    );
    const all = checked(rules, 1e12);
    const first = checked(rules.slice(0, 1), 1e12);
    expect(all.found.map((p) => p.code)).toEqual(Array(rules.length).fill("tool-not-known"));
    // Past the builds the first rule pays, each rule reads its text, is
    // compiled with its fold, is looked up in six tables, reads the declared
    // servers, then the known names and the lengths within reach. Its
    // finding's text is charged too.
    const each = (pattern: string): number =>
      charge.text(pattern) +
      2 * charge.compile(pattern) +
      2 * charge.facts(pattern) +
      charge.fold(pattern) +
      6 * charge.lookup(0) +
      charge.serversRead([]) +
      charge.isKnownName +
      charge.lengthWindow(2);
    const later = rules
      .slice(1)
      .reduce((n, r) => n + each(r.pattern), findingText(all.found.slice(1)));
    expect(all.charged - first.charged).toBe(later);
  });

  test("each wildcard glob with a fixed start pays a binary search of each table it reads", () => {
    const granted = Array.from({ length: 30 }, (_, i) => ({ name: `Url${letters(i)}` }));
    // No tool, and no folded name, starts with `Zq`.
    const rules = Array.from({ length: 200 }, (_, i) => deny(`Zq${letters(i)}*`));
    const all = checked(rules, 1e12, { granted });
    const first = checked(rules.slice(0, 1), 1e12, { granted });
    expect(all.found).toEqual([]);
    // The granted names; the pool's keys, names, folded names and folded
    // keys (no tool here has a key).
    const pool = granted.length + KNOWN.length;
    const searches = charge.search(granted.length) + 2 * charge.search(pool) + 2 * charge.search(0);
    const each = (pattern: string): number =>
      charge.text(pattern) +
      2 * charge.compile(pattern) +
      2 * charge.facts(pattern) +
      charge.fold(pattern) +
      charge.serversRead([]) +
      charge.lookup(0) +
      searches;
    const later = rules.slice(1).reduce((n, r) => n + each(r.pattern), 0);
    expect(all.charged - first.charged).toBe(later);
  });

  test("the argument check pays a step for each tool it reads and each argument it declares", () => {
    const urlTools = (declared: number) =>
      Array.from({ length: 25 }, (_, i) => ({
        name: `Url${letters(i)}`,
        operativeArgs: Array.from({ length: declared }, (_, k) => ({
          kind: "url",
          field: `url${k}`,
        })),
      }));
    // No URL starts `GET `, and no argument is its own service: every tool
    // is read, and the rule can never match.
    const rule = deny("Url*(GET https://x)");
    const oneArg = urlTools(1);
    const threeArgs = urlTools(3);
    const a = checked([rule], 1e12, { granted: oneArg, known: oneArg });
    const b = checked([rule], 1e12, { granted: threeArgs, known: threeArgs });
    expect(a.found.map((p) => p.code)).toEqual(["argument-cannot-match"]);
    expect(b.found.map((p) => p.code)).toEqual(["argument-cannot-match"]);
    expect(b.charged - a.charged).toBe(25 * (charge.argumentsOf(3) - charge.argumentsOf(1)));
  });

  test("a finding that names the tools a rule reaches pays for their names", () => {
    const names = Array.from({ length: 40 }, (_, i) => `Url${letters(i)}`.padEnd(60, "q"));
    const unscoped = names.map((name) => ({ name, operativeArgs: [] }));
    const undeclared = names.map((name) => ({ name }));
    const rule = deny("Url*(x)");
    const withNames = checked([rule], 1e12, { granted: unscoped, known: unscoped });
    const without = checked([rule], 1e12, { granted: undeclared, known: undeclared });
    expect(withNames.found.map((p) => p.code)).toEqual(["argument-not-scoped"]);
    // A tool that declares nothing ends the argument check at once.
    expect(without.found).toEqual([]);
    expect(withNames.charged - without.charged).toBe(
      names.length * charge.argumentsOf(0) +
        charge.joinedNames(names) +
        findingText(withNames.found),
    );
  });

  test("what the findings say is charged before they are kept, so their text is bounded", () => {
    // A long tool name each finding quotes, though the rules share one tool
    // glob, which is matched once; then a long path the caller names beside
    // each finding.
    const long = "a".repeat(20_000);
    const steps = 300_000;
    const rules = (tool: string) => Array.from({ length: 1000 }, (_, i) => deny(`${tool}(${i})`));
    const path = `models.${long}.permissions.deny`;
    const table: ReadonlyArray<
      readonly [PermissionRuleProblem["code"], Rule[], Partial<PermissionRuleProblemsInput>]
    > = [
      ["tool-key-not-name", rules("aa*"), { granted: [{ name: `A${long}`, key: long }] }],
      ["unknown-tool", rules("ab*"), { granted: [{ name: `a_b${long}` }] }],
      ["argument-not-scoped", rules("a*"), { granted: [{ name: long, operativeArgs: [] }] }],
      [
        "builtin-not-reached",
        rules("webf*"),
        { granted: [{ name: `WebF${long}` }], mcpServers: ["webfs"] },
      ],
      ["unknown-mcp-server", rules("mcp__nope__x"), { path }],
    ];
    for (const [code, list, input] of table) {
      const { found } = checked(list, steps, { known: [], ...input });
      const shown = found.slice(0, -1);
      expect({ code, shown: new Set(shown.map((p) => p.code)) }).toEqual({
        code,
        shown: new Set([code]),
      });
      expect({ code, last: found.at(-1)?.code }).toEqual({ code, last: "rule-not-checked" });
      expect(found.at(-1)?.pattern).toBe(list[shown.length]?.pattern as string);
      // Several are shown, each with the long text beside it, and together
      // they hold no more of it than the steps.
      const said = findingText(shown) + shown.length * (input.path?.length ?? 0);
      expect(shown.length).toBeGreaterThan(1);
      expect(said).toBeGreaterThan(long.length * shown.length);
      expect(said).toBeLessThan(steps);
    }
  });

  test("each table and index is built once for the calls that share a budget, and again for a new budget", () => {
    const granted: RuleToolDescriptor[] = [
      { name: "Alpha", key: "alpha" },
      { name: "Beta", key: "beta" },
      { name: "Gamma" },
    ];
    const known: RuleToolDescriptor[] = [
      ...granted,
      { name: "Delta", key: "delta" },
      { name: "Epsilon" },
      { name: "Zeta", key: "zeta" },
    ];
    const mcpServers = ["alpha", "beta"];
    // A literal name no tool has, out of reach of every known name, and a
    // wildcard with a fixed start no tool has.
    const rules = [deny("Nnnnnnnnnn"), deny("Zq*")];
    const input = { rules, granted, known, mcpServers };
    const budget = { steps: 1e12 };
    expect(permissionRuleProblems({ ...input, budget }).map((p) => p.code)).toEqual([
      "tool-not-known",
    ]);
    const first = 1e12 - budget.steps;
    expect(permissionRuleProblems({ ...input, budget }).map((p) => p.code)).toEqual([
      "tool-not-known",
    ]);
    const second = 1e12 - budget.steps - first;
    // The tables read: the granted names, and the pool's keys, names,
    // folded names and folded keys. Each is indexed and sorted.
    const pool = [...granted, ...known];
    const keyed = pool.filter((t) => t.key !== undefined).length;
    const builds =
      charge.table(granted) +
      4 * charge.table(pool) +
      charge.index(granted.length) +
      4 * charge.index(pool.length) +
      charge.sort(granted.length) +
      charge.sort(keyed) +
      charge.sort(pool.length) +
      charge.sort(pool.length) +
      charge.sort(keyed) +
      charge.pool(granted.length, known.length) +
      charge.knownNames(known.length) +
      charge.knownByLength(known.length) +
      charge.serverSet(mcpServers);
    // The second call also reuses what the wildcard reached in each table,
    // a step each, where the first searched it.
    const reused =
      charge.search(granted.length) -
      charge.lookup(0) +
      2 * (charge.search(keyed) - charge.lookup(0)) +
      2 * (charge.search(pool.length) - charge.lookup(0));
    expect(first - second).toBe(builds + reused);
    // A new budget builds them all again.
    expect(checked(rules, 1e12, { granted, known, mcpServers }).charged).toBe(first);
  });
});

describe("a literal tool name is looked up", () => {
  test("a literal name reaches an MCP tool by its old spelling", () => {
    const granted: RuleToolDescriptor[] = [{ name: "mcp__fs__read_file", operativeArgs: [] }];
    expect(
      permissionRuleProblems({
        rules: [deny("fs__read_file(x)")],
        granted,
        known: KNOWN,
        mcpServers: [],
      }).map((p) => [p.code, p.pattern]),
    ).toEqual([["argument-not-scoped", "fs__read_file(x)"]]);
  });
});
