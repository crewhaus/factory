/**
 * 0.7.1 — a deny or ask written below an allow that matches every call it
 * would can never fire: the first matching rule decides. See
 * `shadowedPermissionRules` in rule-problems.ts.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as matcher from "./index";
import {
  type InclusionBudget,
  type OperativeValue,
  type PermissionRuleList,
  RULE_ORDER_LIMITS,
  compilePattern,
  globIncludedIn,
  legacyMcpToolName,
  matchesPattern,
  matchesToolName,
  shadowedPermissionRules,
  specPermissionRuleLists,
} from "./index";
import { ORDER_COMPARE_STEPS, type StartNode, orderIndex } from "./rule-problems";

type Rule = { readonly type: string; readonly pattern: string };
const allow = (pattern: string): Rule => ({ type: "alwaysAllow", pattern });
const deny = (pattern: string): Rule => ({ type: "alwaysDeny", pattern });
const ask = (pattern: string): Rule => ({ type: "alwaysAsk", pattern });

const MCP_SERVERS = [
  "github",
  "gitlab",
  "slack",
  "linear",
  "notion",
  "jira",
  "asana",
  "figma",
  "stripe",
  "sentry",
  "hubspot",
  "zendesk",
  "intercom",
  "airtable",
  "dropbox",
  "box",
  "gdrive",
  "okta",
  "datadog",
  "pagerduty",
];
/** 61 rules, about 4 KB: the last deny is beaten by the first allow. */
const MCP_LIST: Rule[] = [
  ...MCP_SERVERS.map((s) => allow(`mcp__${s}__*`)),
  ...MCP_SERVERS.map((s) => ask(`mcp__${s}_admin__write_settings`)),
  ...MCP_SERVERS.map((s) => deny(`mcp__${s}_admin__delete_everything`)),
  deny("mcp__github__delete_repo"),
];
/** The MCP servers other than `linear`. */
const OTHER_SERVERS = MCP_SERVERS.filter((s) => s !== "linear");
/**
 * 92 rules in the common allow-first layout: one server's wildcard allow,
 * 45 read tools of other servers allowed by name, 45 write tools of other
 * servers asked for by name, then a deny the first allow beats.
 */
const MCP_NAMED_LIST: Rule[] = [
  allow("mcp__linear__*"),
  ...Array.from({ length: 45 }, (_, i) =>
    allow(`mcp__${OTHER_SERVERS[i % OTHER_SERVERS.length]}__read_${i}`),
  ),
  ...Array.from({ length: 45 }, (_, i) =>
    ask(`mcp__${OTHER_SERVERS[i % OTHER_SERVERS.length]}__write_${i}`),
  ),
  deny("mcp__linear__delete_project"),
];
/**
 * 421 rules: MCP_LIST's 20 wildcard server allows, 200 admin read tools
 * allowed by name, 200 admin write tools asked for by name, then a deny the
 * first allow beats.
 */
const MCP_LONG_LIST: Rule[] = [
  ...MCP_SERVERS.map((s) => allow(`mcp__${s}__*`)),
  ...Array.from({ length: 200 }, (_, i) =>
    allow(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}_admin__read_${i}`),
  ),
  ...Array.from({ length: 200 }, (_, i) =>
    ask(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}_admin__write_${i}`),
  ),
  deny("mcp__github__delete_repo"),
];
/** Six verbs an MCP server's tools commonly start with. */
const MCP_VERBS = ["get", "list", "search", "read", "fetch", "describe"];
/**
 * 258 rules: each of the 20 servers' tools allowed by six verb wildcards,
 * 137 tools asked for by name, then a deny the first `get_*` allow beats.
 */
const MCP_VERB_LIST: Rule[] = [
  ...MCP_SERVERS.flatMap((s) => MCP_VERBS.map((v) => allow(`mcp__${s}__${v}_*`))),
  ...Array.from({ length: 137 }, (_, i) =>
    ask(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}__update_${i}`),
  ),
  deny("mcp__github__get_secret"),
];
/**
 * 841 rules: the 20 server wildcards, 820 tools asked for by name, then a
 * deny the first allow beats.
 */
const MCP_WIDE_LIST: Rule[] = [
  ...MCP_SERVERS.map((s) => allow(`mcp__${s}__*`)),
  ...Array.from({ length: 820 }, (_, i) =>
    ask(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}_admin__write_${i}`),
  ),
  deny("mcp__github__delete_repo"),
];
/** Ten verbs an MCP server's tools commonly start with. */
const MCP_TEN_VERBS = [...MCP_VERBS, "query", "find", "show", "count"];
/**
 * 861 rules: each of the 20 servers' tools allowed by ten verb wildcards
 * (200 allows), 660 tools asked for by name, then a deny the first `get_*`
 * allow beats.
 */
const MCP_TEN_VERB_LIST: Rule[] = [
  ...MCP_SERVERS.flatMap((s) => MCP_TEN_VERBS.map((v) => allow(`mcp__${s}__${v}_*`))),
  ...Array.from({ length: 660 }, (_, i) =>
    ask(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}__update_${i}`),
  ),
  deny("mcp__github__get_secret"),
];
/**
 * 801 rules: MCP_TEN_VERB_LIST's shape with 600 named asks, every server
 * named with the same long prefix (`google_workspace_github`, …).
 */
const MCP_PREFIXED_LIST: Rule[] = (() => {
  const servers = MCP_SERVERS.map((s) => `google_workspace_${s}`);
  return [
    ...servers.flatMap((s) => MCP_TEN_VERBS.map((v) => allow(`mcp__${s}__${v}_*`))),
    ...Array.from({ length: 600 }, (_, i) =>
      ask(`mcp__${servers[i % servers.length]}__update_${i}`),
    ),
    deny("mcp__google_workspace_github__get_secret"),
  ];
})();
/**
 * 1,101 rules: one server's tools allowed by 100 verb wildcards (`get0_*`
 * to `count9_*`), 1,000 tools asked for by name, then a deny the first
 * allow beats.
 */
const MCP_ONE_SERVER_LIST: Rule[] = [
  ...Array.from({ length: 100 }, (_, k) =>
    allow(`mcp__google_workspace_admin__${MCP_TEN_VERBS[k % 10]}${Math.floor(k / 10)}_*`),
  ),
  ...Array.from({ length: 1000 }, (_, i) => ask(`mcp__google_workspace_admin__update_${i}`)),
  deny("mcp__google_workspace_admin__get0_secret"),
];
/** The 120 verb wildcards of MCP_VERB_LIST: six for each of the 20 servers. */
const MCP_VERB_ALLOWS: Rule[] = MCP_SERVERS.flatMap((s) =>
  MCP_VERBS.map((v) => allow(`mcp__${s}__${v}_*`)),
);
/**
 * A spec whose lists share the bounds: `permissions.rules` with the 120 verb
 * wildcards above 550 named asks and a deny the first `get_*` allow beats,
 * and a sub-agent with the same allows and 550 named denies, the last one
 * beaten by `mcp__slack__get_*`.
 */
const MCP_SHARED_LISTS: PermissionRuleList[] = [
  {
    path: "permissions.rules",
    rules: [
      ...MCP_VERB_ALLOWS,
      ...Array.from({ length: 550 }, (_, i) =>
        ask(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}__update_${i}`),
      ),
      deny("mcp__github__get_secret"),
    ],
  },
  { path: "agent.sub_agents.a.permissions.allow", rules: MCP_VERB_ALLOWS },
  {
    path: "agent.sub_agents.a.permissions.deny",
    rules: [
      ...Array.from({ length: 549 }, (_, i) =>
        deny(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}__delete_${i}`),
      ),
      deny("mcp__slack__get_token"),
    ],
  },
];
/**
 * 1,031 rules: 30 allows that start with a wildcard (`*get*issue*`, for ten
 * verbs and three nouns) above 1,000 tools asked for by name, then a deny the
 * first allow beats. Each ask is compared with all 30.
 */
const MCP_ANYWHERE_LIST: Rule[] = [
  ...MCP_TEN_VERBS.flatMap((v) => ["issue", "repo", "page"].map((n) => allow(`*${v}*${n}*`))),
  ...Array.from({ length: 1000 }, (_, i) =>
    ask(`mcp__${MCP_SERVERS[i % MCP_SERVERS.length]}_workspace__update_record_${i}`),
  ),
  deny("mcp__github__get_issue"),
];
/** `n` distinct characters no glob reads specially (CJK ideographs). */
const distinctChars = (n: number, from = 0x4e00): string =>
  Array.from({ length: n }, (_, i) => String.fromCharCode(from + i)).join("");
const shadowed = (rules: Rule[]) =>
  shadowedPermissionRules([{ path: "permissions.rules", rules }]).map((p) => [
    `${p.type} ${p.pattern}`,
    p.shadowedBy,
  ]);

describe("shadowedPermissionRules", () => {
  test("a deny or ask under a bare allow of every tool it names is reported, naming both", () => {
    const found = shadowedPermissionRules([
      {
        path: "permissions.rules",
        rules: [allow("Bash"), deny("Bash(rm -rf **)"), ask("Bash(sudo**)"), deny("Write")],
      },
    ]);
    expect(found.map((p) => [p.code, p.list, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["shadowed-by-allow", "permissions.rules", "alwaysDeny Bash(rm -rf **)", "Bash"],
      ["shadowed-by-allow", "permissions.rules", "alwaysAsk Bash(sudo**)", "Bash"],
    ]);
    expect(found[0]?.message).toBe(
      'rule "alwaysDeny Bash(rm -rf **)" never fires outside plan mode: "alwaysAllow Bash", above it in the same list, matches every call it matches, and the first rule that matches a call decides it. Move it above "alwaysAllow Bash".',
    );
  });

  test("in a plan-mode spec the rule fires, so it is a note naming when it would not", () => {
    const rules = [allow("Read"), deny("Read(secrets/**)")];
    const lists = [{ path: "permissions.rules", rules }];
    const found = shadowedPermissionRules(lists, { mode: "plan" });
    expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["shadowed-outside-plan", "alwaysDeny Read(secrets/**)", "Read"],
    ]);
    expect(found[0]?.message).toBe(
      'rule "alwaysDeny Read(secrets/**)" fires in this spec\'s plan mode, which reads no allow, and in no other mode (`--permission-mode` sets one): "alwaysAllow Read", above it in the same list, matches every call it matches, and the first rule that matches a call decides it. Move it above "alwaysAllow Read".',
    );
    // A sub-agent runs in its parent's mode: the same note.
    const sub = shadowedPermissionRules(
      [
        { path: "agent.sub_agents.a.permissions.allow", rules: [allow("Read")] },
        { path: "agent.sub_agents.a.permissions.deny", rules: [deny("Read(secrets/**)")] },
      ],
      { mode: "plan" },
    );
    expect(sub.map((p) => p.code)).toEqual(["shadowed-outside-plan"]);
    // Any other mode: the rule is dead.
    for (const mode of [undefined, "default", "auto"]) {
      const codes = shadowedPermissionRules(lists, mode === undefined ? {} : { mode }).map(
        (p) => p.code,
      );
      expect({ mode, codes }).toEqual({ mode, codes: ["shadowed-by-allow"] });
    }
  });

  test("the tool half is compared by automaton inclusion", () => {
    expect(shadowed([allow("mcp__github__*"), deny("mcp__github__delete_repo")])).toEqual([
      ["alwaysDeny mcp__github__delete_repo", "mcp__github__*"],
    ]);
    expect(shadowed([allow("*"), deny("Bash(rm**)")])).toEqual([["alwaysDeny Bash(rm**)", "*"]]);
    expect(shadowed([allow("B*sh"), deny("Bash")])).toEqual([["alwaysDeny Bash", "B*sh"]]);
    expect(shadowed([allow("Write"), allow("Bash"), deny("Bash")])).toEqual([
      ["alwaysDeny Bash", "Bash"],
    ]);
  });

  test("near misses are not reported", () => {
    for (const rules of [
      // Written first, the deny decides.
      [deny("Bash(rm **)"), allow("Bash")],
      // Another tool.
      [allow("Read"), deny("Bash(rm**)")],
      [allow("mcp__github__*"), deny("mcp__gitlab__x")],
      // The deny reaches names the allow does not.
      [allow("Bas?"), deny("Bash*")],
      [allow("Bash"), deny("*(rm **)")],
      // Tool names hold no `/`, but inclusion is not proven, so nothing is said.
      [allow("*"), deny("**")],
      // A malformed allow grants nothing.
      [allow("Bash("), deny("Bash(rm **)")],
      // An ask is not an allow.
      [ask("Bash"), deny("Bash(rm **)")],
    ]) {
      expect({ rules, found: shadowed(rules) }).toEqual({ rules, found: [] });
    }
  });

  /** Each way an allow above a deny or ask covers it on an MCP tool, or does not. */
  const SPELLINGS: ReadonlyArray<{
    readonly rules: readonly Rule[];
    readonly by?: string;
    /** The hit is made through the rule's other MCP spelling. */
    readonly other?: true;
  }> = [
    { rules: [allow("github__*"), deny("mcp__github__delete_repo")], by: "github__*", other: true },
    {
      rules: [allow("mcp__github__*"), deny("github__delete_repo")],
      by: "mcp__github__*",
      other: true,
    },
    { rules: [allow("mcp__github__*"), deny("mcp__github__delete_repo")], by: "mcp__github__*" },
    { rules: [allow("github__*"), deny("github__delete_repo")], by: "github__*" },
    {
      rules: [allow("github__delete_repo"), deny("mcp__github__delete_repo")],
      by: "github__delete_repo",
      other: true,
    },
    {
      rules: [allow("mcp__github__delete_repo"), ask("github__delete_repo")],
      by: "mcp__github__delete_repo",
      other: true,
    },
    { rules: [allow("github__*"), deny("mcp__github__drop_*")], by: "github__*", other: true },
    { rules: [allow("mcp__github__*"), ask("github__drop_*")], by: "mcp__github__*", other: true },
    { rules: [allow("mcp*"), deny("github__x")], by: "mcp*", other: true },
    { rules: [allow("**/github__x"), deny("mcp__github__x")], by: "**/github__x", other: true },
    // Of the allows that cover the other spelling, the first in the list is named.
    {
      rules: [allow("x__a*"), allow("x__*"), allow("x__ab"), deny("mcp__x__ab")],
      by: "x__a*",
      other: true,
    },
    {
      rules: [allow("x__ab"), allow("x__*"), deny("mcp__x__ab")],
      by: "x__ab",
      other: true,
    },
    // An allow that covers the rule as written is the one named, wherever it sits.
    { rules: [allow("mcp__x__*"), allow("x__*"), deny("x__a")], by: "x__*" },
    { rules: [allow("gitlab__*"), deny("mcp__github__x")] },
    { rules: [allow("mcp__gitlab__*"), deny("github__x")] },
    { rules: [allow("github__list_*"), deny("mcp__github__*")] },
    { rules: [allow("mcp__*"), deny("Bash")] },
    { rules: [allow("mcp__*"), deny("Read*")] },
    { rules: [allow("mcp__*"), deny("github_x")] },
    { rules: [allow("git*"), deny("mcp__git*")] },
    { rules: [allow("git*"), deny("mcp__*")] },
    // No tool follows the server, so it is the name of no MCP tool.
    { rules: [allow("mcp__*"), deny("github__")] },
    // Written first, the deny decides.
    { rules: [deny("mcp__github__x"), allow("github__*")] },
  ];

  test("a deny or ask on an MCP tool is compared in both spellings", () => {
    const toHit = (rules: readonly Rule[]) => rules.find((r) => r.type !== "alwaysAllow") as Rule;
    for (const { rules, by, other } of SPELLINGS) {
      const rule = toHit(rules);
      const found = shadowedPermissionRules([{ path: "permissions.rules", rules }]);
      const on = other === true ? " on an MCP tool it names" : "";
      const matches =
        other === true
          ? "matches that tool in its other spelling"
          : "matches every call it matches";
      expect({ rules, found }).toEqual({
        rules,
        found:
          by === undefined
            ? []
            : [
                {
                  type: rule.type,
                  pattern: rule.pattern,
                  code: "shadowed-by-allow",
                  message: `rule "${rule.type} ${rule.pattern}" never fires outside plan mode${on}: "alwaysAllow ${by}", above it in the same list, ${matches}, and the first rule that matches a call decides it. Move it above "alwaysAllow ${by}".`,
                  list: "permissions.rules",
                  shadowedBy: by,
                },
              ],
      });
    }
    expect(SPELLINGS.filter((s) => s.other === true).length).toBeGreaterThanOrEqual(10);
  });

  test("both spellings are read in plan mode, in a sub-agent's lists, and whatever the deny's argument", () => {
    for (const { rules } of SPELLINGS.slice(0, 2)) {
      const [above, below] = rules as [Rule, Rule];
      const list = [{ path: "permissions.rules", rules }];
      const plan = shadowedPermissionRules(list, { mode: "plan" });
      expect(plan.map((p) => [p.code, p.pattern, p.shadowedBy, p.message])).toEqual([
        [
          "shadowed-outside-plan",
          below.pattern,
          above.pattern,
          `rule "${below.type} ${below.pattern}" fires in this spec's plan mode, which reads no allow, and in no other mode on an MCP tool it names (\`--permission-mode\` sets one): "alwaysAllow ${above.pattern}", above it in the same list, matches that tool in its other spelling, and the first rule that matches a call decides it. Move it above "alwaysAllow ${above.pattern}".`,
        ],
      ]);
      const sub = shadowedPermissionRules([
        { path: "agent.sub_agents.a.permissions.allow", rules: [above] },
        { path: "agent.sub_agents.a.permissions.deny", rules: [below] },
      ]);
      expect(sub.map((p) => [p.code, p.list, p.pattern, p.shadowedBy, p.message])).toEqual([
        [
          "shadowed-by-allow",
          "agent.sub_agents.a.permissions.deny",
          below.pattern,
          above.pattern,
          `rule "${below.type} ${below.pattern}" never fires outside plan mode on an MCP tool it names: a sub-agent's allow list is read before its deny list, and "alwaysAllow ${above.pattern}" in agent.sub_agents.a.permissions.allow matches that tool in its other spelling. Narrow that allow to what the sub-agent should run, so the deny is reached.`,
        ],
      ]);
      expect(shadowed([above, deny(`${below.pattern}(**/secret/**)`)])).toEqual([
        [`alwaysDeny ${below.pattern}(**/secret/**)`, above.pattern],
      ]);
      // An allow scoped to an argument covers no deny in either spelling.
      expect(shadowed([allow(`${above.pattern}(**)`), below])).toEqual([]);
    }
  });

  test("a rule on an MCP tool is reported exactly when the engine lets the allow above it decide that tool", () => {
    const allows = [
      "*",
      "**",
      "*__a",
      "**a",
      "*h__a",
      "?h__a",
      "??h__a",
      "**/gh__a",
      "**/mcp__gh__a",
      "***/gh__a",
      "*/gh__a",
      "g*",
      "gh__*",
      "gh__?",
      "gh__a",
      "gh*a",
      "m*",
      "mcp*",
      "mcp__*",
      "mcp__gh__*",
      "mcp__gh__a",
      "mcp__gh*",
      "mcp__g?__a",
      "*__gh__*",
      "*__*__*",
      "\\*gh__a",
      "gl__*",
      "mcp__gl__*",
      "Bash",
    ];
    let onlyOther = 0;
    // Each deny, and the MCP tool its finding is about.
    for (const [name, tool] of [
      ["mcp__gh__a", "mcp__gh__a"],
      ["gh__a", "mcp__gh__a"],
      ["mcp__gh__a__b", "mcp__gh__a__b"],
      ["gh__a__b", "mcp__gh__a__b"],
      ["mcp___x__a", "mcp___x__a"],
      ["_x__a", "mcp___x__a"],
    ] as const) {
      for (const a of allows) {
        const compiled = compilePattern(a);
        const found = shadowedPermissionRules([
          { path: "permissions.rules", rules: [allow(a), deny(name)] },
        ]);
        const asWritten = compiled._toolRe.test(name);
        expect({ a, name, found: found.length }).toEqual({
          a,
          name,
          found: matchesToolName(compiled, tool) ? 1 : 0,
        });
        // As written wins: only a hit the other spelling alone makes says so.
        expect(found.some((p) => p.message.includes("MCP tool"))).toBe(
          found.length === 1 && !asWritten,
        );
        if (found.length === 1 && !asWritten) onlyOther++;
      }
    }
    expect(onlyOther).toBeGreaterThanOrEqual(15);
    // A wildcard deny: its language in either spelling, by inclusion.
    let wildcardOther = 0;
    for (const [d, other] of [
      ["mcp__gh__*", "gh__*"],
      ["gh__*", "mcp__gh__*"],
      ["mcp__gh__a*", "gh__a*"],
      ["gh__?", "mcp__gh__?"],
      ["mcp__gh__a/**", "gh__a/**"],
    ] as const) {
      for (const a of allows) {
        const asWritten = globIncludedIn(d, a);
        const inOther = globIncludedIn(other, a);
        const found = shadowed([allow(a), deny(d)]).length;
        expect({ a, d, found }).toEqual({ a, d, found: asWritten || inOther ? 1 : 0 });
        if (inOther && !asWritten) wildcardOther++;
      }
    }
    expect(wildcardOther).toBeGreaterThanOrEqual(8);
  });

  test("an allow scoped to an argument is never reported, however wide", () => {
    // Each deny below fires on a call its allow does not grant.
    const cases: ReadonlyArray<readonly [string, string, OperativeValue]> = [
      // A second command on the line.
      [
        "Bash(git *)",
        "Bash(git push*)",
        { kind: "command", canonical: ["git push && ls"], shell: true },
      ],
      // A path outside the workspace.
      [
        "Write(**)",
        "Write(secret/**)",
        { kind: "path", canonical: [], spellings: ["../x"], outsideWorkspace: true },
      ],
      // Another letter case, where the filesystem ignores it.
      [
        "Write(src/**)",
        "Write(src/secret/**)",
        { kind: "path", canonical: ["SRC/Secret/k"], caseInsensitive: true },
      ],
      // A credential in the URL.
      [
        "WebFetch(**)",
        "WebFetch(**evil**)",
        { kind: "url", canonical: ["https://u:p@evil.example/"] },
      ],
    ];
    for (const [a, d, value] of cases) {
      expect(shadowed([allow(a), deny(d)])).toEqual([]);
      const tool = a.slice(0, a.indexOf("("));
      const opts = { operativeValues: [value] };
      expect({ a, d, allows: matchesPattern(compilePattern(a), tool, {}, opts) }).toEqual({
        a,
        d,
        allows: false,
      });
      expect({
        a,
        d,
        fires: matchesPattern(compilePattern(d), tool, {}, { ...opts, polarity: "restrict" }),
      }).toEqual({ a, d, fires: true });
    }
    expect(shadowed([allow("Bash(**)"), deny("Bash(rm **)")])).toEqual([]);
  });

  test("a sub-agent's allow list is read before its deny list", () => {
    const found = shadowedPermissionRules([
      { path: "agent.sub_agents.fixer.permissions.allow", rules: [allow("Bash")] },
      {
        path: "agent.sub_agents.fixer.permissions.deny",
        rules: [deny("Bash(rm **)"), deny("Write")],
      },
      // A model profile's deny list has no allow list to pair with.
      { path: "models.fast.permissions.deny", rules: [deny("Bash(rm **)")] },
      { path: "agent.sub_agents.other.permissions.deny", rules: [deny("Bash(rm **)")] },
    ]);
    expect(found.map((p) => [p.list, `${p.type} ${p.pattern}`])).toEqual([
      ["agent.sub_agents.fixer.permissions.deny", "alwaysDeny Bash(rm **)"],
    ]);
    expect(found[0]?.message).toContain("a sub-agent's allow list is read before its deny list");
    expect(found[0]?.message).toContain("agent.sub_agents.fixer.permissions.allow");
  });

  test("a reported deny never fires first: a randomised check against the matcher", () => {
    // Every pair reported shadowed is checked on many calls: whenever the
    // deny matches, the allow above it matches too. Pairs not reported are
    // fine either way; the count of reported pairs is the guard's hit count.
    const names = [
      "Bash",
      "Bashx",
      "Read",
      "mcp__gh__a",
      "mcp__gh__b",
      "mcp__gl__a",
      "gh__a",
      "B",
      "",
    ];
    const toolGlobs = [
      "Bash",
      "Bash*",
      "B*",
      "*",
      "mcp__gh__*",
      "mcp__*",
      "mcp__gh__a",
      "?ash",
      "**",
      "gh__*",
    ];
    const args = ["", "(rm **)", "(git *)", "(**)"];
    const values = ["rm -rf x", "git status && rm -rf x", "ls", "../x"];
    let reported = 0;
    let mcpOnlyReported = 0;
    for (const a of toolGlobs) {
      for (const d of toolGlobs) {
        for (const arg of args) {
          const rules = [allow(a), deny(`${d}${arg}`)];
          const found = shadowedPermissionRules([{ path: "permissions.rules", rules }]);
          if (found.length === 0) continue;
          reported++;
          // A finding made through the other spelling is about MCP tools.
          const mcpOnly = found[0]?.message.includes("on an MCP tool it names") === true;
          if (mcpOnly) mcpOnlyReported++;
          const pa = compilePattern(a);
          const pd = compilePattern(`${d}${arg}`);
          for (const name of names) {
            if (mcpOnly && legacyMcpToolName(name) === undefined) continue;
            for (const v of values) {
              const operativeValues = [{ kind: "command" as const, canonical: [v], shell: true }];
              const fires = matchesPattern(pd, name, {}, { polarity: "restrict", operativeValues });
              if (!fires) continue;
              expect({
                a,
                d: `${d}${arg}`,
                name,
                v,
                allowed: matchesPattern(pa, name, {}, { operativeValues }),
              }).toEqual({
                a,
                d: `${d}${arg}`,
                name,
                v,
                allowed: true,
              });
            }
          }
        }
      }
    }
    expect(reported).toBeGreaterThanOrEqual(60);
    expect(mcpOnlyReported).toBeGreaterThanOrEqual(8);
  });

  test("globIncludedIn is inclusion, and false when unproven", () => {
    expect(globIncludedIn("mcp__gh__a", "mcp__gh__*")).toBe(true);
    expect(globIncludedIn("mcp__gh__*", "mcp__*")).toBe(true);
    expect(globIncludedIn("mcp__*", "mcp__gh__*")).toBe(false);
    expect(globIncludedIn("a/**", "**")).toBe(true);
    expect(globIncludedIn("**", "*")).toBe(false);
    expect(globIncludedIn("*", "**")).toBe(true);
  });
});

describe("the rule-order check does a bounded amount of work", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });
  /** Counts every comparison of a deny's tool pattern with an allow's. */
  const countComparisons = () => {
    const spy = spyOn(matcher, "globIncludedIn");
    spies.push(spy);
    return spy;
  };
  /**
   * `n` bare wildcard allows and `n` wildcard denies, alternating, no tool
   * pattern including another. Each deny's tool pattern is `*`, which every
   * comparison settles at its first state set, and only its argument tells
   * one from another.
   */
  const alternating = (n: number): Rule[] =>
    Array.from({ length: n }, (_, i) => [allow(`A${i}x*`), deny(`*(B${i}y)`)]).flat();
  /** The budget the comparisons charged, read from the spy's first call. */
  const chargedBy = (calls: ReturnType<typeof countComparisons>, steps: number): number => {
    const budget = calls.mock.calls[0]?.[2] as InclusionBudget | undefined;
    expect(budget).toBeDefined();
    return steps - (budget?.steps ?? steps);
  };
  const notes = (found: ReturnType<typeof shadowedPermissionRules>) =>
    found.filter((p) => p.code === "order-not-checked");
  /** The characters the findings hold: each message, and the path of its list. */
  const findingText = (found: ReturnType<typeof shadowedPermissionRules>): number =>
    found.reduce((n, p) => n + p.message.length + p.list.length, 0);

  test("the rule-order check compares a bounded number of rule pairs and names the list where it stopped", () => {
    const rules = alternating(600);
    expect(rules.length).toBe(1200);
    const lists: PermissionRuleList[] = [
      { path: "permissions.rules", rules },
      // A later list is not checked, and gets no second note.
      { path: "agent.sub_agents.a.permissions.allow", rules: [allow("Bash")] },
      { path: "agent.sub_agents.a.permissions.deny", rules: [deny("Bash")] },
    ];
    const calls = countComparisons();
    const found = shadowedPermissionRules(lists);
    expect(calls).toHaveBeenCalledTimes(RULE_ORDER_LIMITS.pairs);
    expect(notes(found).length).toBe(1);
    expect(found.length).toBe(1);
    const note = found[found.length - 1];
    expect(note?.code).toBe("order-not-checked");
    expect(note?.list).toBe("permissions.rules");
    expect(note?.shadowedBy).toBeUndefined();
    // The k-th deny is compared with the k wildcard allows above it. The
    // 512th is the first whose comparisons (1 + 2 + … + 512) pass 131,072:
    // the denies before it make 130,816.
    expect(`${note?.type} ${note?.pattern}`).toBe("alwaysDeny *(B511y)");
    expect(note?.message).toBe(
      'rule "alwaysDeny *(B511y)" in permissions.rules: the rule-order check does a bounded amount of work and stopped here, so this rule, the rules after it and any later list were not checked for an allow above them that always matches first.',
    );
    // The pair bound stopped it, not the automaton work: with no step bound
    // the same list makes the same comparisons and stops at the same rule.
    calls.mockClear();
    const unstepped = shadowedPermissionRules(lists, {
      limits: { steps: Number.POSITIVE_INFINITY },
    });
    expect(calls).toHaveBeenCalledTimes(RULE_ORDER_LIMITS.pairs);
    expect(unstepped).toEqual(found);
  }, 20_000); // 1,200 rules, twice to the pair bound: slow on CI runners

  test("the findings shown before the bound are kept, and the note comes last", () => {
    const rules = [allow("Bash"), deny("Bash(rm **)"), ...alternating(20)];
    const calls = countComparisons();
    const found = shadowedPermissionRules([{ path: "permissions.rules", rules }], {
      limits: { pairs: 10 },
    });
    // `Bash` names one tool, so `Bash(rm **)` is found by that name, at no
    // pair. Each `*(B{k}y)` is compared with the k + 1 wildcard allows above
    // it: those for B0y to B3y make the 10 comparisons, and `*(B4y)` is where
    // the check stops.
    expect(calls).toHaveBeenCalledTimes(10);
    expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`])).toEqual([
      ["shadowed-by-allow", "alwaysDeny Bash(rm **)"],
      ["order-not-checked", "alwaysDeny *(B4y)"],
    ]);
    // In a plan-mode spec the note is the same note.
    const plan = shadowedPermissionRules([{ path: "permissions.rules", rules }], {
      mode: "plan",
      limits: { pairs: 10 },
    });
    expect(plan.map((p) => p.code)).toEqual(["shadowed-outside-plan", "order-not-checked"]);
  });

  test("a few long tool patterns reach the step bound before the pair bound", () => {
    const long = (c: string) => `${c.repeat(400)}*`;
    const rules = [allow(long("a")), deny(long("b")), allow(long("c")), deny(long("d"))];
    const calls = countComparisons();
    const found = shadowedPermissionRules([{ path: "permissions.rules", rules }], {
      limits: { steps: 2000 },
    });
    const made = calls.mock.calls.length;
    expect(made).toBeGreaterThan(0);
    expect(made).toBeLessThan(RULE_ORDER_LIMITS.pairs);
    expect(made).toBeLessThan(3);
    expect(notes(found).map((p) => [p.list, p.type])).toEqual([
      ["permissions.rules", "alwaysDeny"],
    ]);
    // With the default bounds the same rules are all checked, and none is shadowed.
    expect(shadowedPermissionRules([{ path: "permissions.rules", rules }])).toEqual([]);
  });

  test("a sub-agent's allow and deny at the step bound put the note on its deny list", () => {
    const long = (c: string) => `${c.repeat(400)}*`;
    const found = shadowedPermissionRules(
      [
        { path: "agent.sub_agents.fixer.permissions.allow", rules: [allow(long("a"))] },
        { path: "agent.sub_agents.fixer.permissions.deny", rules: [deny(long("b"))] },
      ],
      { limits: { steps: 4000 } },
    );
    expect(found.map((p) => [p.code, p.list, p.pattern])).toEqual([
      ["order-not-checked", "agent.sub_agents.fixer.permissions.deny", long("b")],
    ]);
  });

  test("an ordinary list's findings are the same under the default bounds as with none", () => {
    const table: PermissionRuleList[][] = [
      [
        {
          path: "permissions.rules",
          rules: [allow("Bash"), deny("Bash(rm -rf **)"), ask("Bash(sudo**)"), deny("Write")],
        },
      ],
      [{ path: "permissions.rules", rules: [allow("Read"), deny("Read(secrets/**)")] }],
      [
        { path: "agent.sub_agents.a.permissions.allow", rules: [allow("Read")] },
        { path: "agent.sub_agents.a.permissions.deny", rules: [deny("Read(secrets/**)")] },
      ],
      [
        {
          path: "permissions.rules",
          rules: [allow("mcp__github__*"), deny("mcp__github__delete_repo")],
        },
      ],
      [{ path: "permissions.rules", rules: [allow("*"), deny("Bash(rm**)")] }],
      [{ path: "permissions.rules", rules: [allow("B*sh"), deny("Bash")] }],
      [{ path: "permissions.rules", rules: [allow("Write"), allow("Bash"), deny("Bash")] }],
      [{ path: "permissions.rules", rules: [deny("Bash(rm **)"), allow("Bash")] }],
      [{ path: "permissions.rules", rules: [allow("Read"), deny("Bash(rm**)")] }],
      [{ path: "permissions.rules", rules: [allow("mcp__github__*"), deny("mcp__gitlab__x")] }],
      [{ path: "permissions.rules", rules: [allow("Bas?"), deny("Bash*")] }],
      [{ path: "permissions.rules", rules: [allow("Bash"), deny("*(rm **)")] }],
      [{ path: "permissions.rules", rules: [allow("*"), deny("**")] }],
      [{ path: "permissions.rules", rules: [allow("github__*"), deny("mcp__github__x")] }],
      [{ path: "permissions.rules", rules: [allow("Bash("), deny("Bash(rm **)")] }],
      [{ path: "permissions.rules", rules: [ask("Bash"), deny("Bash(rm **)")] }],
      [{ path: "permissions.rules", rules: [allow("Bash(git *)"), deny("Bash(git push*)")] }],
      [{ path: "permissions.rules", rules: [allow("Write(**)"), deny("Write(secret/**)")] }],
      [{ path: "permissions.rules", rules: [allow("Bash(**)"), deny("Bash(rm **)")] }],
      [
        { path: "agent.sub_agents.fixer.permissions.allow", rules: [allow("Bash")] },
        {
          path: "agent.sub_agents.fixer.permissions.deny",
          rules: [deny("Bash(rm **)"), deny("Write")],
        },
        { path: "models.fast.permissions.deny", rules: [deny("Bash(rm **)")] },
        { path: "agent.sub_agents.other.permissions.deny", rules: [deny("Bash(rm **)")] },
      ],
      // MCP-style names: a bare allow for each of 20 servers, an ask and a
      // deny on each server's admin tools, then a deny the first allow beats.
      [{ path: "permissions.rules", rules: MCP_LIST }],
      // MCP tools allowed and asked for by name, in the allow-first layout.
      [{ path: "permissions.rules", rules: MCP_NAMED_LIST }],
      [{ path: "permissions.rules", rules: MCP_LONG_LIST }],
      // Verb wildcards for each server above named asks, and server
      // wildcards above many named asks.
      [{ path: "permissions.rules", rules: MCP_VERB_LIST }],
      [{ path: "permissions.rules", rules: MCP_WIDE_LIST }],
      // A sub-agent's named MCP allows read before its denies.
      [
        {
          path: "agent.sub_agents.a.permissions.allow",
          rules: MCP_NAMED_LIST.filter((r) => r.type === "alwaysAllow"),
        },
        {
          path: "agent.sub_agents.a.permissions.deny",
          rules: MCP_NAMED_LIST.filter((r) => r.type !== "alwaysAllow").map((r) => deny(r.pattern)),
        },
      ],
      // Ten verb wildcards for each of 20 servers above hundreds of named
      // asks, and such lists in a spec's rules and a sub-agent's, sharing
      // the bounds.
      [{ path: "permissions.rules", rules: MCP_TEN_VERB_LIST }],
      MCP_SHARED_LISTS,
      // The same shape whatever the servers' names, and one server's 100
      // verb wildcards above a thousand named asks.
      [{ path: "permissions.rules", rules: MCP_PREFIXED_LIST }],
      [{ path: "permissions.rules", rules: MCP_ONE_SERVER_LIST }],
      // Allows that start with a wildcard above a thousand named asks.
      [{ path: "permissions.rules", rules: MCP_ANYWHERE_LIST }],
      // The compiler's edge-reading fixture, as a plain spec object.
      specPermissionRuleLists({
        agent: {
          sub_agents: {
            fixer: {
              permissions: {
                allow: ["WebFetch"],
                deny: ["WebFetch(https://evil.example.net/**)"],
              },
            },
          },
        },
        permissions: {
          rules: [
            { type: "alwaysAllow", pattern: "WebFetch" },
            { type: "alwaysDeny", pattern: "WebFetch(https://evil.example.net/**)" },
            { type: "alwaysAsk", pattern: "WebFetch(http://**)" },
            { type: "alwaysDeny", pattern: "webFetch" },
          ],
        },
      }),
    ];
    const unbounded = { pairs: Number.POSITIVE_INFINITY, steps: Number.POSITIVE_INFINITY };
    let hits = 0;
    for (const lists of table) {
      const bounded = shadowedPermissionRules(lists);
      expect({ lists, found: bounded }).toEqual({
        lists,
        found: shadowedPermissionRules(lists, { limits: unbounded }),
      });
      expect(notes(bounded)).toEqual([]);
      hits += bounded.length;
    }
    expect(table[table.length - 1]?.length).toBe(3);
    expect(hits).toBeGreaterThanOrEqual(15);
  }, 20_000); // lists of over a thousand rules, checked bounded and unbounded: slow on CI runners

  test("hundreds of wildcard allows above hundreds of named asks are checked in full, in one list or shared by several", () => {
    expect(MCP_TEN_VERB_LIST.length).toBe(861);
    const calls = countComparisons();
    const found = shadowedPermissionRules([
      { path: "permissions.rules", rules: MCP_TEN_VERB_LIST },
    ]);
    expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["shadowed-by-allow", "alwaysDeny mcp__github__get_secret", "mcp__github__get_*"],
    ]);
    // A named ask is compared only with the allows whose fixed start its
    // name carries: none of the verb wildcards, so only the deny is.
    expect(calls.mock.calls.length).toBe(1);
    calls.mockClear();
    const shared = shadowedPermissionRules(MCP_SHARED_LISTS);
    expect(shared.map((p) => [p.code, p.list, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      [
        "shadowed-by-allow",
        "permissions.rules",
        "alwaysDeny mcp__github__get_secret",
        "mcp__github__get_*",
      ],
      [
        "shadowed-by-allow",
        "agent.sub_agents.a.permissions.deny",
        "alwaysDeny mcp__slack__get_token",
        "mcp__slack__get_*",
      ],
    ]);
    expect(calls.mock.calls.length).toBe(2);
    // The same, whatever the servers' names, and for one server's 100 verb
    // wildcards above a thousand named asks.
    for (const [rules, size, denied, by] of [
      [
        MCP_PREFIXED_LIST,
        801,
        "mcp__google_workspace_github__get_secret",
        "mcp__google_workspace_github__get_*",
      ],
      [
        MCP_ONE_SERVER_LIST,
        1101,
        "mcp__google_workspace_admin__get0_secret",
        "mcp__google_workspace_admin__get0_*",
      ],
    ] as const) {
      expect(rules.length).toBe(size);
      calls.mockClear();
      const found = shadowedPermissionRules([{ path: "permissions.rules", rules }]);
      expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
        ["shadowed-by-allow", `alwaysDeny ${denied}`, by],
      ]);
      expect(calls.mock.calls.length).toBe(1);
    }
  });

  test("a list of MCP tools named one by one is checked in full, and a named allow costs no comparison", () => {
    expect(MCP_NAMED_LIST.length).toBe(92);
    const calls = countComparisons();
    const found = shadowedPermissionRules([{ path: "permissions.rules", rules: MCP_NAMED_LIST }]);
    expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["shadowed-by-allow", "alwaysDeny mcp__linear__delete_project", "mcp__linear__*"],
    ]);
    // Each of the 46 asks and denies is compared with the one wildcard allow.
    expect(calls.mock.calls.length).toBeLessThanOrEqual(46);
    // 421 rules: 200 asks below 20 wildcard allows, and the deny the first
    // beats, within the pair bound.
    calls.mockClear();
    const long = shadowedPermissionRules([{ path: "permissions.rules", rules: MCP_LONG_LIST }]);
    expect(long.map((p) => [p.code, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["shadowed-by-allow", "alwaysDeny mcp__github__delete_repo", "mcp__github__*"],
    ]);
    // An admin ask's name carries no server wildcard's fixed start
    // (`mcp__github_admin__…` against `mcp__github__`): only the deny is
    // compared.
    expect(calls.mock.calls.length).toBe(1);
    expect(calls.mock.calls.length).toBeLessThan(RULE_ORDER_LIMITS.pairs);
    // 258 rules of verb wildcards above named asks, and 841 of server
    // wildcards above named asks: the deny at the end is found in each.
    for (const [rules, denied, by] of [
      [MCP_VERB_LIST, "mcp__github__get_secret", "mcp__github__get_*"],
      [MCP_WIDE_LIST, "mcp__github__delete_repo", "mcp__github__*"],
    ] as const) {
      calls.mockClear();
      const found = shadowedPermissionRules([{ path: "permissions.rules", rules }]);
      expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
        ["shadowed-by-allow", `alwaysDeny ${denied}`, by],
      ]);
      expect(calls.mock.calls.length).toBeLessThan(RULE_ORDER_LIMITS.pairs);
    }
    expect(MCP_VERB_LIST.length).toBe(258);
    expect(MCP_WIDE_LIST.length).toBe(841);
  });

  test("a literal allow is compared by its name and costs no pair", () => {
    const rules = [
      ...Array.from({ length: 3000 }, (_, i) => allow(`mcp__gh__read_${i}`)),
      ...Array.from({ length: 3000 }, (_, i) => deny(`mcp__gh__write_${i}`)),
    ];
    const calls = countComparisons();
    expect(shadowedPermissionRules([{ path: "permissions.rules", rules }])).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(0);
  }, 20_000); // 6,000 rules: CI runners are slower on allocation-heavy work

  test("the first allow that covers a deny is the one named", () => {
    const calls = countComparisons();
    expect(shadowed([allow("mcp__gh__*"), allow("mcp__gh__a"), deny("mcp__gh__a")])).toEqual([
      ["alwaysDeny mcp__gh__a", "mcp__gh__*"],
    ]);
    calls.mockClear();
    expect(shadowed([allow("mcp__gh__a"), allow("mcp__gh__*"), deny("mcp__gh__a")])).toEqual([
      ["alwaysDeny mcp__gh__a", "mcp__gh__a"],
    ]);
    expect(calls).toHaveBeenCalledTimes(0);
    expect(shadowed([allow("mcp__gh__a"), deny("mcp__gh__*")])).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(0);
    // An allow written with escapes names the same tool.
    expect(shadowed([allow("R\\ead"), deny("Read(secrets/**)")])).toEqual([
      ["alwaysDeny Read(secrets/**)", "R\\ead"],
    ]);
    expect(calls).toHaveBeenCalledTimes(0);
  });

  test("the first literal allow that names a deny's tool is the one named, and no wildcard below it is compared", () => {
    const calls = countComparisons();
    expect(shadowed([allow("R\\ead"), allow("Read"), deny("Read")])).toEqual([
      ["alwaysDeny Read", "R\\ead"],
    ]);
    expect(shadowed([allow("Read"), allow("R*"), allow("Read"), deny("Read")])).toEqual([
      ["alwaysDeny Read", "Read"],
    ]);
    expect(calls).toHaveBeenCalledTimes(0);
  });

  test("a literal allow covers a deny exactly when automaton inclusion says it does, in either MCP spelling", () => {
    const globs = [
      "Read",
      "R\\ead",
      "Rea",
      "Bash",
      "Bash*",
      "R*",
      "R\\*",
      "R\\*x",
      "Re?d",
      "*ead",
      "*",
      "**",
      "mcp__gh__a",
      "mcp\\_\\_gh\\_\\_a",
      "mcp__gh__*",
      "mcp__*",
      "gh__a",
      "gh__*",
    ];
    // The globs above that name an MCP tool, each with its other spelling.
    const otherOf = new Map([
      ["mcp__gh__a", "gh__a"],
      ["gh__a", "mcp__gh__a"],
      ["mcp__gh__*", "gh__*"],
      ["gh__*", "mcp__gh__*"],
    ]);
    let literalHits = 0;
    let hits = 0;
    for (const a of globs) {
      for (const d of globs) {
        const found = shadowed([allow(a), deny(d)]).length > 0;
        const covered = globIncludedIn(d, a) || globIncludedIn(otherOf.get(d) ?? d, a);
        expect({ a, d, found }).toEqual({ a, d, found: covered });
        if (found) {
          hits++;
          if (compilePattern(a)._toolRe.isLiteral) literalHits++;
        }
      }
    }
    expect(literalHits).toBeGreaterThanOrEqual(10);
    expect(hits).toBeGreaterThan(literalHits);
  });

  test("a list of MCP-style names is checked in full under the default bounds", () => {
    expect(MCP_LIST.length).toBe(61);
    const found = shadowedPermissionRules([{ path: "permissions.rules", rules: MCP_LIST }]);
    expect(notes(found)).toEqual([]);
    expect(found.map((p) => [p.code, `${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["shadowed-by-allow", "alwaysDeny mcp__github__delete_repo", "mcp__github__*"],
    ]);
  });

  test("each pattern's automaton is built once and charged once, and the step bound stops a list of distinct long patterns", () => {
    // Ten distinct long wildcard allows above a short wildcard deny: their text is
    // charged as each is read (about 100,000 steps), and each is built, and
    // charged, for its own comparison, which spends the rest within a few
    // pairs.
    const rules = [
      ...Array.from({ length: 10 }, (_, i) =>
        allow(`z${String.fromCharCode(0x61 + i).repeat(5000)}*`),
      ),
      deny("z*"),
    ];
    const calls = countComparisons();
    const found = shadowedPermissionRules([{ path: "permissions.rules", rules }], {
      limits: { steps: 115_000 },
    });
    expect(calls.mock.calls.length).toBeGreaterThan(0);
    expect(calls.mock.calls.length).toBeLessThanOrEqual(4);
    expect(found.map((p) => p.code)).toEqual(["order-not-checked"]);
    // One comparison spends at least the states of the automaton it builds.
    const budget: InclusionBudget = { steps: 1_000_000 };
    expect(globIncludedIn("a", `a${"b".repeat(1000)}`, budget)).toBe(false);
    expect(1_000_000 - budget.steps).toBeGreaterThanOrEqual(1000);
    // A later comparison with the same budget reuses it.
    const before = budget.steps;
    expect(globIncludedIn("c", `a${"b".repeat(1000)}`, budget)).toBe(false);
    expect(before - budget.steps).toBeLessThan(100);
  });

  test("a deny with no wildcard is read through the allow's automaton, and each state it visits is charged", () => {
    // A 5,000-character name read through 100 `**` and an `x`: every
    // character re-closes the allow's 200 looping states.
    const allowGlob = `${"**".repeat(100)}x`;
    const name = "a".repeat(5000);
    const budget: InclusionBudget = { steps: 1e12 };
    expect(globIncludedIn(name, allowGlob, budget)).toBe(false);
    expect(globIncludedIn(`${name}x`, allowGlob, budget)).toBe(true);
    // Twice 5,000 characters, each closure visiting about 200 states (the
    // builds alone are about 5,200).
    expect(1e12 - budget.steps).toBeGreaterThanOrEqual(2 * 5000 * 150);
    // And it is the answer automaton inclusion gives.
    for (const [inner, outer] of [
      ["mcp__gh__a", "mcp__gh__*"],
      ["mcp__gl__a", "mcp__gh__*"],
      ["Bash", "B*sh"],
      ["a/b", "*"],
      ["a/b", "**"],
      ["Read", "R?ad"],
    ] as const) {
      expect({ inner, outer, budgeted: globIncludedIn(inner, outer, { steps: 1e12 }) }).toEqual({
        inner,
        outer,
        budgeted: globIncludedIn(inner, outer),
      });
    }
  });

  test("a long wildcard allow above many short denies is built once", () => {
    const steps = 1e12;
    const rules = [
      allow(`z${"b".repeat(5000)}*`),
      ...Array.from({ length: 50 }, (_, i) => deny(`z${i}*`)),
    ];
    const calls = countComparisons();
    expect(
      shadowedPermissionRules([{ path: "permissions.rules", rules }], { limits: { steps } }),
    ).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(50);
    // The allow builds to 5,003 states, once. Each deny builds to at most 6,
    // joins two alphabets of at most 3 letters, and settles within its first
    // few characters: well under 200 steps each. Each rule's text is charged
    // a few steps a character as it is read.
    const text = rules.reduce((n, r) => n + 3 * r.pattern.length + 1, 0);
    expect(chargedBy(calls, steps)).toBeLessThan(2 * 5000 + text + 50 * 200);
  });

  test("every per-comparison cost is paid for by the steps charged", () => {
    // A wildcard allow with a 3,000-letter alphabet above 100 denies of one
    // character and a `*`, which it does not cover: each comparison settles
    // on the deny's own character, so joining the two alphabets is most of
    // its work.
    const steps = 1e12;
    const rules = [
      allow(`*${distinctChars(3000)}`),
      ...Array.from({ length: 100 }, (_, i) => deny(`${String.fromCharCode(0x3041 + i)}*`)),
    ];
    const RealUint8 = globalThis.Uint8Array;
    let allocated = 0;
    class Counted extends RealUint8 {
      constructor(...args: ConstructorParameters<typeof RealUint8>) {
        super(...args);
        allocated += this.length;
      }
    }
    const realAdd = Set.prototype.add;
    let added = 0;
    const calls = countComparisons();
    globalThis.Uint8Array = Counted as typeof RealUint8;
    Set.prototype.add = function <T>(this: Set<T>, value: T) {
      added++;
      return realAdd.call(this, value);
    };
    let found: ReturnType<typeof shadowedPermissionRules>;
    try {
      found = shadowedPermissionRules([{ path: "permissions.rules", rules }], {
        limits: { steps },
      });
    } finally {
      Set.prototype.add = realAdd;
      globalThis.Uint8Array = RealUint8;
    }
    expect(found).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(100);
    const charged = chargedBy(calls, steps);
    // The calls ran: every comparison joined the allow's 3,000 letters.
    expect(added).toBeGreaterThan(100 * 3000);
    expect(added).toBeLessThanOrEqual(charged);
    expect(allocated).toBeGreaterThan(3000);
    expect(allocated).toBeLessThanOrEqual(charged);
  });

  /**
   * Runs the order check over one list with no real bound, counting what its
   * comparisons spent on their own (the calls' automaton work), apart from
   * what the check charged around them. `text` is the rules' text and what
   * the findings say, which every list is charged.
   */
  const orderWork = (rules: Rule[]) => {
    const steps = 1e12;
    for (const spy of spies.splice(0)) spy.mockRestore();
    const real = matcher.globIncludedIn;
    let inner = 0;
    const outers: string[] = [];
    const calls = countComparisons().mockImplementation(
      (a: string, b: string, budget?: InclusionBudget, innerFor?: object) => {
        const before = budget?.steps ?? 0;
        const covered = real(a, b, budget, innerFor);
        inner += before - (budget?.steps ?? 0);
        outers.push(b);
        return covered;
      },
    );
    const found = shadowedPermissionRules([{ path: "permissions.rules", rules }], {
      limits: { steps },
    });
    // Each rule's text: ORDER_TEXT_STEPS (2) a character, and one.
    const text = rules.reduce((n, r) => n + 2 * r.pattern.length + 1, findingText(found));
    return { found, outers, inner, text, charged: chargedBy(calls, steps) };
  };

  test("a deny that names one tool is compared only with the allows whose fixed start its name carries, in order", () => {
    const rules = [
      allow("*x"),
      allow("Wr*"),
      allow("Rex*"),
      allow("Read/**"),
      allow("Rea*"),
      deny("Read"),
    ];
    const { found, outers, inner, text, charged } = orderWork(rules);
    // `*x` (fixed start ""), then `Read/**` (fixed start `Read`), which covers
    // it; `Rea*` is written later, and `Wr*` and `Rex*` are never compared.
    expect(found.map((p) => [`${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["alwaysDeny Read", "Read/**"],
    ]);
    expect(outers).toEqual(["*x", "Read/**"]);
    // Looking `Read` up costs a step and one for each of its four characters,
    // finds three allows at three lengths and puts them back in order
    // (3 × ceil(log2 4)); each of the two comparisons pays ORDER_COMPARE_STEPS.
    expect(charged).toBe(text + 5 + 3 + 3 * 2 + 2 * ORDER_COMPARE_STEPS + inner);
    // An allow written below the first literal allow that names the tool is
    // not taken from the lookup: `Re*` is passed over, and only `*q` is
    // compared. The lookup costs a step and one for each of `R` and `e` (no
    // fixed start carries the name further) and takes one allow.
    const below = orderWork([allow("*q"), allow("Rx*"), allow("Read"), allow("Re*"), deny("Read")]);
    expect(below.found.map((p) => [`${p.type} ${p.pattern}`, p.shadowedBy])).toEqual([
      ["alwaysDeny Read", "Read"],
    ]);
    expect(below.outers).toEqual(["*q"]);
    expect(below.charged).toBe(below.text + 3 + 1 + ORDER_COMPARE_STEPS + below.inner);
  });

  test("a deny that names one tool gets the answer a comparison with every allow above it gives", () => {
    const allows = [
      "*x",
      "R*",
      "Read/**",
      "Re\\?d*",
      "?ead",
      "a\\*b*",
      "x/**/y*",
      "mcp__x__*",
      "x__*",
      "**",
    ];
    const names = ["Read", "Re\\?d", "Rexd", "a\\*bc", "x/y", "x/q/y", "mcp__x__a", "x__a", "zz"];
    let hits = 0;
    for (let first = 0; first < allows.length; first++) {
      // Every rotation of the allows, so each is tried first.
      const order = [...allows.slice(first), ...allows.slice(0, first)];
      for (const name of names) {
        const expected = order.find((a) => globIncludedIn(name, a));
        const found = shadowedPermissionRules([
          { path: "permissions.rules", rules: [...order.map(allow), deny(name)] },
        ]);
        expect({ order, name, by: found[0]?.shadowedBy }).toEqual({ order, name, by: expected });
        if (expected !== undefined) hits++;
      }
    }
    expect(hits).toBeGreaterThanOrEqual(60);
  });

  test("each comparison of a deny that names one tool is charged a fixed cost besides its read", () => {
    // 50 allows with no fixed start, none of which matches `b`: looking the
    // name up costs one step and finds the 50 allows, and each comparison
    // settles at its first character.
    const n = 50;
    const rules = [...Array.from({ length: n }, (_, i) => allow(`*x${i}`)), deny("b")];
    const { found, outers, inner, text, charged } = orderWork(rules);
    expect(found).toEqual([]);
    expect(outers.length).toBe(n);
    expect(charged).toBe(text + 1 + n + n * ORDER_COMPARE_STEPS + inner);
  });

  test("a rule that names no MCP tool is compared as written alone", () => {
    const rules = [
      allow("*x"),
      allow("R*x"),
      deny("Read*"),
      deny("mcp__*"),
      deny("mcp__git*"),
      deny("github_x"),
    ];
    const { found, outers, inner, text, charged } = orderWork(rules);
    expect(found.map((p) => [p.pattern, p.shadowedBy])).toEqual([["github_x", "*x"]]);
    // Each wildcard deny meets both allows, at a pair each. `github_x` is
    // looked up (one step, one allow found) and compared once.
    expect(outers).toEqual(["*x", "R*x", "*x", "R*x", "*x", "R*x", "*x"]);
    expect(charged).toBe(text + 1 + 1 + ORDER_COMPARE_STEPS + inner);
  });

  test("reading a rule in its other MCP spelling spends no pair, and each comparison's steps are charged", () => {
    // `mcp__github__drop` carries no allow's fixed start but the empty one of
    // `?x*`; `github__drop` carries the 8 characters of `github__`.
    const named = orderWork([allow("?x*"), allow("github__*"), deny("mcp__github__drop")]);
    expect(named.found.map((p) => [p.pattern, p.shadowedBy])).toEqual([
      ["mcp__github__drop", "github__*"],
    ]);
    expect(named.outers).toEqual(["?x*", "?x*", "github__*"]);
    const asWritten = 1 + 1 + ORDER_COMPARE_STEPS;
    // Both allows are found, at two lengths: 2 × ceil(log2 3) to order them.
    const inOther = 1 + 8 + 2 + 2 * 2 + 2 * ORDER_COMPARE_STEPS;
    expect(named.charged).toBe(named.text + asWritten + inOther + named.inner);
    // A wildcard deny spends a pair for each allow it meets as written, and
    // is then looked up by its own fixed start.
    const rules = [allow("github__*"), allow("gitlab__*"), deny("mcp__github__drop_*")];
    const wild = orderWork(rules);
    expect(wild.found.map((p) => [p.pattern, p.shadowedBy])).toEqual([
      ["mcp__github__drop_*", "github__*"],
    ]);
    expect(wild.outers).toEqual(["github__*", "gitlab__*", "github__*"]);
    expect(wild.charged).toBe(wild.text + 1 + 8 + 1 + ORDER_COMPARE_STEPS + wild.inner);
    const list = [{ path: "permissions.rules", rules }];
    expect(shadowedPermissionRules(list, { limits: { pairs: 2 } })).toEqual(wild.found);
    // So the next wildcard rule still has the pairs its own comparisons need.
    const next = [{ path: "permissions.rules", rules: [...rules, ask("zz*")] }];
    expect(shadowedPermissionRules(next, { limits: { pairs: 4 } })).toEqual(wild.found);
    expect(shadowedPermissionRules(next, { limits: { pairs: 3 } }).map((p) => p.code)).toEqual([
      "shadowed-by-allow",
      "order-not-checked",
    ]);
    // An allow that starts with a run of any characters was compared already.
    const skipped = orderWork([allow("*x"), allow("**y"), deny("mcp__github__drop")]);
    expect(skipped.found).toEqual([]);
    expect(skipped.outers).toEqual(["*x", "**y"]);
  });

  test("the step bound stops the check inside a rule's other spelling, at that rule", () => {
    const rules = [allow("github__*"), deny("mcp__github__drop")];
    const list = [{ path: "permissions.rules", rules }];
    const { charged, found: whole } = orderWork(rules);
    // Spent by the comparison itself, or by what its finding says, the rule
    // is not checked; with one step more than the whole check spends, it is.
    for (const [steps, code] of [
      [charged - findingText(whole), "order-not-checked"],
      [charged, "order-not-checked"],
      [charged + 1, "shadowed-by-allow"],
    ] as const) {
      const found = shadowedPermissionRules(list, { limits: { steps } });
      expect({ steps, found: found.map((p) => [p.code, p.pattern]) }).toEqual({
        steps,
        found: [[code, "mcp__github__drop"]],
      });
    }
  });

  test("what a rule's other spelling is read with is kept for that rule, and no longer", () => {
    // A glob of L literals and a `*` built for an object is built, and
    // charged, once for that object, and again for the next.
    const inner = `${distinctChars(200)}*`;
    const budget: InclusionBudget = { steps: 1e12 };
    const spent = (innerFor?: object): number => {
      const before = budget.steps;
      expect(globIncludedIn(inner, "?zz*", budget, innerFor)).toBe(false);
      return before - budget.steps;
    };
    const first = {};
    spent(first);
    const again = spent(first);
    const anew = spent({});
    expect(anew - again).toBeGreaterThan(200);
    expect([spent(first), spent({})]).toEqual([again, anew]);
    // The order check names one such object for each rule it reads that way,
    // and none for a rule's own text, which the budget's cache holds.
    const real = matcher.globIncludedIn;
    const readFor = new Map<string, Array<object | undefined>>();
    spies.push(
      spyOn(matcher, "globIncludedIn").mockImplementation((a, b, steps, innerFor) => {
        readFor.set(a, [...(readFor.get(a) ?? []), innerFor]);
        return real(a, b, steps, innerFor);
      }),
    );
    const rules = [allow("?zz*"), allow("?yy*"), deny("mcp__s__a"), deny("mcp__s__b*")];
    expect(shadowedPermissionRules([{ path: "permissions.rules", rules }])).toEqual([]);
    expect(readFor.get("mcp__s__a")).toEqual([undefined, undefined]);
    expect(readFor.get("mcp__s__b*")).toEqual([undefined, undefined]);
    const [a, b] = [readFor.get("s__a") ?? [], readFor.get("s__b*") ?? []];
    expect([a.length, b.length]).toEqual([2, 2]);
    expect(a[0]).toBeDefined();
    expect(a[1]).toBe(a[0]);
    expect(b[1]).toBe(b[0]);
    expect(b[0]).toBeDefined();
    expect(b[0]).not.toBe(a[0]);
  });

  /** Runs `body` with each index node made handed to `seen`. */
  const withNodes = <T>(seen: (node: StartNode) => void, body: () => T): T => {
    // Assigned, not spied on: a spy keeps every node it returned.
    const real = orderIndex.node;
    orderIndex.node = (label) => {
      const node = real(label);
      seen(node);
      return node;
    };
    try {
      return body();
    } finally {
      orderIndex.node = real;
    }
  };
  /** 100 wildcard allows whose fixed starts are 2,480 characters each, parting in the last few. */
  const LONG_STARTS: Rule[] = Array.from({ length: 100 }, (_, i) =>
    allow(`${"w".repeat(2477)}${String(i).padStart(3, "0")}*`),
  );

  test("the index of the allows' fixed starts has at most two nodes an allow, and none when nothing is looked up", () => {
    const nodesFor = (rules: Rule[]) => {
      let made = 0;
      const found = withNodes(
        () => {
          made++;
        },
        () => shadowed(rules),
      );
      return { made, found };
    };
    const { made, found } = nodesFor([...LONG_STARTS, deny("Read")]);
    expect(found).toEqual([]);
    expect(made).toBeGreaterThan(LONG_STARTS.length);
    expect(made).toBeLessThanOrEqual(2 * LONG_STARTS.length + 1);
    // Several lookups share one index.
    expect(nodesFor([...LONG_STARTS, deny("Read"), ask("Bash"), deny("mcp__x__y")]).made).toBe(
      made,
    );
    // A start that ends inside another, or parts from it there: two nodes each.
    const nested = Array.from({ length: 50 }, (_, i) => allow(`${"a".repeat(100 - i)}b*`));
    const apart = nodesFor([...nested, deny("Read")]).made;
    expect(apart).toBeGreaterThan(nested.length);
    expect(apart).toBeLessThanOrEqual(2 * nested.length + 1);
    expect(nodesFor(LONG_STARTS).made).toBe(0);
    expect(nodesFor([...LONG_STARTS, deny("w*x")]).made).toBe(0);
  });

  test("the index is let go with the check that made it", async () => {
    // As many nodes as the long starts above make, over short text.
    const starts = LONG_STARTS.map((rule) => allow(rule.pattern.slice(-10)));
    const made: WeakRef<StartNode>[] = [];
    const run = async () => {
      for (let i = 0; i < 20; i++) {
        withNodes(
          (node) => made.push(new WeakRef(node)),
          () => shadowed([...starts, deny("Read")]),
        );
      }
    };
    await run();
    await Bun.sleep(0);
    Bun.gc(true);
    expect(made.length).toBeGreaterThan(2000);
    // A stale stack slot can hold the last call's index, so two calls' worth
    // is allowed for.
    const survivors = made.filter((ref) => ref.deref() !== undefined).length;
    expect(survivors).toBeLessThanOrEqual(2 * (2 * starts.length + 1));
  });

  test("a name is looked up among the allows written above it, however their fixed starts overlap", () => {
    // Starts that part inside one another, end inside one, repeat, are empty,
    // hold an escape or end in `/`.
    const allows = [
      "abcd*q",
      "ab*z",
      "abce*",
      "abcd*",
      "*yz",
      "abc/**",
      "abcdef?",
      "a/**",
      "x\\*y*",
      "abcdxy*",
      "b*",
      "x/**",
      "abcd*",
      "**/ab",
    ];
    const names = [
      ...["a", "ab", "abc", "abcd", "abce", "abcdq", "abcdefg", "abcdxyz", "abz", "ayz"],
      ...["b", "x", "x\\*yy", "x/y", "a/b/ab", "c", "q"],
    ];
    // Deterministic shuffles: a linear congruential generator per seed.
    const shuffled = (seed: number): string[] => {
      const order = [...allows];
      let state = seed;
      for (let i = order.length - 1; i > 0; i--) {
        state = (state * 1103515245 + 12345) % 2147483648;
        const j = state % (i + 1);
        [order[i], order[j]] = [order[j] as string, order[i] as string];
      }
      return order;
    };
    let hits = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const order = shuffled(seed);
      // Every name is denied after each allow, so each lookup files one more.
      const rules: Rule[] = [];
      const expected: Array<[string, string]> = [];
      for (const [at, a] of order.entries()) {
        rules.push(allow(a));
        for (const name of names) {
          rules.push(deny(name));
          const by = order.slice(0, at + 1).find((b) => globIncludedIn(name, b));
          if (by !== undefined) expected.push([`alwaysDeny ${name}`, by]);
        }
      }
      expect({ order, found: shadowed(rules) }).toEqual({ order, found: expected });
      hits += expected.length;
    }
    expect(hits).toBeGreaterThanOrEqual(500);
  });

  test("a literal read is charged a step and each state in its set, for each character", () => {
    // `<L letters>*` builds a chain of L literal states, then the `*`. Read
    // along the chain, the set each character is read from holds the one
    // literal state that reads it (K = 1), and each closure after it visits
    // one state (the last, the `*`'s few).
    const L = 200;
    const K = 1;
    const name = distinctChars(L);
    const budget: InclusionBudget = { steps: 1e12 };
    // The first call builds both globs on the budget; the second is the read.
    expect(globIncludedIn(name, `${name}*`, budget)).toBe(true);
    const before = budget.steps;
    expect(globIncludedIn(name, `${name}*`, budget)).toBe(true);
    const read = before - budget.steps;
    // Each character read, and the closure after it.
    expect(read).toBeGreaterThanOrEqual(L * (1 + K) + L);
  });

  test("each symbol read is charged", () => {
    // 300 distinct characters and a `*` against `x`: each of its 300 state
    // sets reads every one of the 304 symbols.
    const budget: InclusionBudget = { steps: 1e12 };
    expect(globIncludedIn(`${distinctChars(300)}*`, "x", budget)).toBe(false);
    expect(1e12 - budget.steps).toBeGreaterThanOrEqual(100_000);
  });

  test("each state a closure visits is charged", () => {
    // 200 `**` after a `?`: every symbol read re-closes about 400 states.
    const budget: InclusionBudget = { steps: 1e12 };
    expect(globIncludedIn(`?${"**".repeat(200)}${distinctChars(200)}`, "x", budget)).toBe(false);
    expect(1e12 - budget.steps).toBeGreaterThanOrEqual(20_000_000);
  }, 20_000); // 24M steps of closures by construction: slow on CI runners

  test("a comparison's working arrays are all paid for by the steps it is charged", () => {
    // Counts the elements of every typed array the comparison allocates,
    // which the runtime zeroes: work that grows with a pattern's length.
    const Real = globalThis.Uint8Array;
    let allocated = 0;
    class Counted extends Real {
      constructor(...args: ConstructorParameters<typeof Real>) {
        super(...args);
        allocated += this.length;
      }
    }
    const charged = (inner: string, outer: string, steps: number) => {
      allocated = 0;
      const budget: InclusionBudget = { steps };
      globalThis.Uint8Array = Counted as typeof Real;
      try {
        globIncludedIn(inner, outer, budget);
      } finally {
        globalThis.Uint8Array = Real;
      }
      return { charged: steps - budget.steps, allocated };
    };
    const alphabet = "abcdefghijklmnop";
    for (const run of [1000, 10_000]) {
      const long = `*${alphabet}${"z".repeat(run)}`;
      for (const steps of [5_000_000, 50_000]) {
        const seen = charged(long, "*", steps);
        expect(seen.allocated).toBeGreaterThan(run);
        expect(seen.allocated).toBeLessThanOrEqual(seen.charged);
      }
    }
  });

  test("each rule's text is charged as it is read, so long rules reach the step bound", () => {
    // No allow, so no comparison: only the rules' text is read.
    const pattern = `Nn${"a".repeat(100_000)}`;
    const rules = Array.from({ length: 200 }, () => deny(pattern));
    const calls = countComparisons();
    const found = shadowedPermissionRules([{ path: "permissions.rules", rules }]);
    expect(calls).toHaveBeenCalledTimes(0);
    expect(found.map((p) => p.code)).toEqual(["order-not-checked"]);
    // A thousand ordinary rules stay under it.
    const ordinary = Array.from({ length: 1000 }, (_, i) =>
      i % 2 === 0
        ? deny(`Bash(git push origin feature-${i}-${"x".repeat(i % 20)}*)`)
        : allow(`Read(src/m${i}/**)`),
    );
    expect(
      notes(shadowedPermissionRules([{ path: "permissions.rules", rules: ordinary }])),
    ).toEqual([]);
  }, 20_000); // 200 rules of 100,000 characters compiled: slow on CI runners

  test("what the findings say is charged before they are kept, so the findings' text is bounded", () => {
    // Each list: an allow quoted in every finding below it, as written, and
    // denies that cost a few steps each. The last one's list path is long.
    const steps = 100_000;
    const denies = (tool: (i: number) => string) =>
      Array.from({ length: 500 }, (_, i) => deny(tool(i)));
    const padded = (glob: string) => `${glob}${" ".repeat(4000)}`;
    const owner = `agent.sub_agents.${"n".repeat(4000)}.permissions`;
    const top = (rules: Rule[]): PermissionRuleList[] => [{ path: "permissions.rules", rules }];
    const table: ReadonlyArray<readonly [string, PermissionRuleList[]]> = [
      ["a literal allow", top([allow(padded("Read")), ...denies((i) => `Read(x${i})`)])],
      ["a wildcard allow", top([allow(padded("*")), ...denies((i) => `Tool${i}`)])],
      ["wildcard denies", top([allow(padded("*")), ...denies((i) => `Tool${i}*`)])],
      [
        "the other MCP spelling",
        top([allow(padded("gh__*")), ...denies((i) => `mcp__gh__drop_${i}`)]),
      ],
      [
        "a sub-agent's lists",
        [
          { path: `${owner}.allow`, rules: [allow("Read")] },
          { path: `${owner}.deny`, rules: denies((i) => `Read(x${i})`) },
        ],
      ],
    ];
    for (const [name, lists] of table) {
      const found = shadowedPermissionRules(lists, { limits: { steps } });
      const shown = found.slice(0, -1);
      expect({ name, codes: new Set(shown.map((p) => p.code)) }).toEqual({
        name,
        codes: new Set(["shadowed-by-allow"]),
      });
      expect({ name, last: found.at(-1)?.code }).toEqual({ name, last: "order-not-checked" });
      // More than one is shown, each quoting 4,000 characters or more, and
      // together they hold no more text than the steps.
      expect(shown.length).toBeGreaterThan(1);
      expect(findingText(shown)).toBeGreaterThan(4000 * shown.length);
      expect(findingText(shown)).toBeLessThan(steps);
      // The note names the first rule with no finding.
      const rules = lists.at(-1)?.rules.filter((r) => r.type === "alwaysDeny") ?? [];
      expect({ name, at: found.at(-1)?.pattern }).toEqual({
        name,
        at: rules[shown.length]?.pattern,
      });
    }
  });

  test("a list's path is charged before it is read, whatever the lists hold", () => {
    // Many sub-agents under one long name, each with an allow that covers no
    // deny below it: no finding, so only the lists' paths are long.
    const listsUnder = (name: string, agents: number): PermissionRuleList[] =>
      Array.from({ length: agents }, (_, i) => {
        const owner = `roles.${name}.sub_agents.s${i}.permissions`;
        return [
          { path: `${owner}.allow`, rules: [allow("Read")] },
          { path: `${owner}.deny`, rules: [deny("Bash")] },
        ];
      }).flat();
    /** What the check finds, and the characters of the paths it read. */
    const reading = (lists: PermissionRuleList[], steps?: number) => {
      const read = new Set<string>();
      const real = String.prototype.endsWith;
      const paths = new Set(lists.map((l) => l.path));
      String.prototype.endsWith = function (this: string, ...args) {
        if (paths.has(String(this))) read.add(String(this));
        return real.apply(this, args);
      };
      try {
        const found = shadowedPermissionRules(
          lists,
          steps !== undefined ? { limits: { steps } } : {},
        );
        return { found, characters: [...read].reduce((n, path) => n + path.length, 0) };
      } finally {
        String.prototype.endsWith = real;
      }
    };
    const lists = listsUnder("r".repeat(5000), 20);
    const total = lists.reduce((n, l) => n + l.path.length, 0);
    // Checked in full, it reads every path; with no more steps than their
    // characters it stops, having read no more than that.
    expect(reading(lists)).toEqual({ found: [], characters: total });
    const short = reading(lists, total);
    expect(short.characters).toBeGreaterThan(0);
    expect(short.characters).toBeLessThan(total);
    // No deny list was compared with its allow list, so the note names the first list.
    expect(short.found.map((p) => [p.code, p.list, p.pattern])).toEqual([
      ["order-not-checked", lists[0]?.path, "Read"],
    ]);
    // The same under the default bound, once the paths pass it.
    const many = reading(listsUnder("r".repeat(100_000), 50));
    expect(many.found.map((p) => p.code)).toEqual(["order-not-checked"]);
    expect(many.characters).toBeLessThan(RULE_ORDER_LIMITS.steps);
    // The shape's own list is no sub-agent's: its path is neither read nor charged.
    expect(reading([{ path: "permissions.rules", rules: [deny("Bash")] }], 11)).toEqual({
      found: [],
      characters: 0,
    });
  });

  test("globIncludedIn with a budget: the same answer while it lasts, false once it is spent", () => {
    expect(globIncludedIn("mcp__gh__a", "mcp__gh__*")).toBe(true);
    const large: InclusionBudget = { steps: 1_000_000 };
    expect(globIncludedIn("mcp__gh__a", "mcp__gh__*", large)).toBe(true);
    expect(large.steps).toBeGreaterThan(0);
    expect(large.steps).toBeLessThan(1_000_000);
    const one: InclusionBudget = { steps: 1 };
    expect(globIncludedIn("mcp__gh__a", "mcp__gh__*", one)).toBe(false);
    expect(one.steps).toBeLessThanOrEqual(0);
    // A spent budget builds nothing more.
    const spent: InclusionBudget = { steps: 0 };
    expect(globIncludedIn("mcp__gh__a", "mcp__gh__*", spent)).toBe(false);
    expect(spent.steps).toBe(0);
  });
});
