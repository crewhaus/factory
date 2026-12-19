import { describe, expect, test } from "bun:test";
import {
  BUILTIN_DEFAULT_RULES,
  type RuleSet,
  type ToolCallContext,
  emptyRuleSet,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import {
  type AuthorityBlock,
  type CarriedTools,
  LOCAL_CHECKS_LINE,
  type Preset,
  expandAuthority,
} from "@crewhaus/permission-engine/authority";
import { parseSpec } from "@crewhaus/spec";
import { applySpecEdits } from "@crewhaus/spec-patch";
import {
  AGREEMENT_FOOTER,
  agreementRows,
  agreementToEdits,
  consequences,
  projectAgreement,
  recommendedProjectAgreement,
  safeOwnerEdits,
} from "./agreement";
import { OUTCOMES, type OutcomeId, SHAPE_TEMPLATES, specFromAnswers } from "./catalog";

type Doc = Record<string, unknown>;

const OUTCOME_ANSWERS: Record<OutcomeId, Record<string, string>> = {
  "maintain-project": {
    name: "steward",
    purpose: "Keep it tidy.",
    repo: "acme/widgets",
    checks: "bun test",
  },
  "research-topic": { name: "scout", topic: "Batteries", cadence: "weekly" },
  "help-customers": { name: "helper", purpose: "Billing.", where: "slack" },
  "recurring-work": { name: "digest", task: "Summarise.", cadence: "daily" },
  "something-else": { name: "helper", purpose: "Answer." },
};

const TEMPLATES: ReadonlyArray<readonly [string, string]> = [
  ...SHAPE_TEMPLATES.map((t) => [`shape ${t.id}`, t.seed] as const),
  ...OUTCOMES.map(
    (o) => [`outcome ${o.id}`, specFromAnswers(o.id, OUTCOME_ANSWERS[o.id]).yaml] as const,
  ),
];

const PRESETS: ReadonlyArray<Preset | undefined> = [undefined, "observe", "prepare", "operate"];

describe("the agreement view", () => {
  test("reads back the rows it writes, for each template and preset", () => {
    for (const [name, seed] of TEMPLATES) {
      for (const preset of PRESETS) {
        const rows = agreementRows(seed, preset);
        const written = applySpecEdits(seed, agreementToEdits(rows)).yaml;
        expect({ name, preset, rows: projectAgreement(written) }).toEqual({ name, preset, rows });
      }
    }
  });

  test("a budget change changes that row's consequence line", () => {
    const seed = specFromAnswers("something-else", { name: "a", budget: "20" }).yaml;
    const twenty = projectAgreement(seed).find((r) => r.id === "budget");
    const raised = projectAgreement(
      applySpecEdits(seed, [{ path: ["budget", "usd"], value: 35 }]).yaml,
    ).find((r) => r.id === "budget");
    expect(twenty?.consequence).toBe("Stops when it has spent $20.00 in model costs");
    expect(raised?.consequence).toBe("Stops when it has spent $35.00 in model costs");
  });

  test("a rule the view does not know is shown as written, and written back", () => {
    const seed = applySpecEdits(SHAPE_TEMPLATES[0]?.seed as string, [
      { path: ["permissions", "rules"], value: [{ type: "alwaysAsk", pattern: "Bash(rm *)" }] },
    ]).yaml;
    const rows = projectAgreement(seed);
    const shown = rows.find((r) => r.id === "as-written:permissions.rules");
    expect(shown?.value).toEqual([{ pattern: "Bash(rm *)", type: "alwaysAsk" }]);
    expect(shown?.consequence).toContain("Bash(rm *)");
    const written = applySpecEdits(seed, agreementToEdits(rows)).yaml;
    expect((parseSpec(written) as unknown as { permissions: Doc }).permissions["rules"]).toEqual([
      { type: "alwaysAsk", pattern: "Bash(rm *)" },
    ]);
  });

  test("says that nothing runs yet", () => {
    expect(AGREEMENT_FOOTER).toBe("Saved as a draft. Nothing runs yet.");
  });

  test("checks_on is written only when the owner confirms the local-checks line", () => {
    expect(consequences({ id: "local-checks", value: "this-computer" })).toBe(LOCAL_CHECKS_LINE);
    expect(consequences({ id: "local-checks", value: null })).toBe(
      "Runs your project's checks in a sandbox",
    );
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

const prCreate = (repo: string): ToolCallContext => ({
  toolName: "PrCreate",
  input: { repo, title: "t", head: "h", base: "main" },
  operativeValues: [{ kind: "url", canonical: [`https://api.github.com/${repo}`] }],
  readOnly: false,
  destructive: false,
});
const bash = (command: string): ToolCallContext => ({
  toolName: "Bash",
  input: { command },
  readOnly: false,
  destructive: false,
});

describe("the recommended project agreement", () => {
  const base = specFromAnswers("maintain-project", OUTCOME_ANSWERS["maintain-project"]).yaml;
  const generate = (checks: string[][], local: boolean) =>
    parseSpec(
      applySpecEdits(
        base,
        recommendedProjectAgreement({
          binding: "project",
          repo: "acme/widgets",
          checks,
          checksOnThisComputer: local,
        }),
      ).yaml,
    ) as unknown as Doc;
  const authorityOf = (spec: Doc) => (spec["permissions"] as Doc)["authority"] as AuthorityBlock;
  const bindingOf = (spec: Doc) => (spec["repositories"] as Doc)["project"] as Doc;

  test("publishes only to the bound repository, after its checks and the acceptance check", () => {
    const spec = generate([["bun", "test"]], false);
    const authority = authorityOf(spec);
    expect(authority.preset).toBe("prepare");
    expect(authority.classes?.publish?.destinations).toEqual(["github:acme/widgets"]);
    expect(authority.classes?.draft).toBeUndefined();
    expect(bindingOf(spec)["checks"]).toEqual([["bun", "test"]]);
    expect((bindingOf(spec)["pull_requests"] as Doc)["require"]).toEqual(["checks", "acceptance"]);
    expect((spec["permissions"] as Doc)["delegation"]).toBeUndefined();

    const rules = ruleSetOf(authority, {
      tools: ((spec["agent"] as Doc)["tools"] as string[]).slice(),
      githubRepositories: ["acme/widgets"],
    });
    const decide = (call: ToolCallContext) => evaluateWithReason(call, "default", rules).decision;
    expect(decide(prCreate("acme/widgets"))).toBe("allow");
    expect(decide(prCreate("acme/other"))).toBe("ask");
    expect(decide(bash("gh pr merge 1"))).toBe("ask");
    expect(decide(bash("crewhaus deploy promote a b c"))).toBe("ask");
  });

  test("with no confirmed check it requires the acceptance check only, and still parses", () => {
    const spec = generate([], false);
    expect(bindingOf(spec)["checks"]).toBeUndefined();
    expect((bindingOf(spec)["pull_requests"] as Doc)["require"]).toEqual(["acceptance"]);
    const row = projectAgreement(spec).find((r) => r.id === "checks");
    expect(row?.consequence).toContain("Checks are not required");
  });

  test("runs checks on this computer only when the owner confirms it", () => {
    expect(authorityOf(generate([["bun", "test"]], true)).classes?.draft?.checks_on).toBe(
      "this-computer",
    );
    expect(
      authorityOf(generate([["bun", "test"]], false)).classes?.draft?.checks_on,
    ).toBeUndefined();
  });

  test("an owner's rows fall to their safest value for a creator who is not an owner", () => {
    const spec = applySpecEdits(
      base,
      recommendedProjectAgreement({
        binding: "project",
        repo: "acme/widgets",
        checks: [],
        checksOnThisComputer: true,
      }),
    ).yaml;
    const seed = applySpecEdits(base, [
      {
        path: ["repositories"],
        value: (parseSpec(spec) as unknown as Doc)["repositories"],
      },
    ]).yaml;
    const { edits, pending } = safeOwnerEdits(projectAgreement(spec), projectAgreement(seed));
    expect(pending).toEqual(["preset", "publish", "local-checks", "intent"]);
    const safe = parseSpec(applySpecEdits(spec, edits).yaml) as unknown as Doc;
    expect(authorityOf(safe)).toEqual({ preset: "observe" });
    expect(safe["intent"]).toBeUndefined();
  });

  test("a tool, a rule or a check changed from what the template has waits for the owner", () => {
    const rule = { type: "alwaysAllow", pattern: "Bash(curl *)" };
    const spec = applySpecEdits(base, [
      { path: ["agent", "tools"], value: ["Read", "Bash", "WebFetch"] },
      { path: ["permissions", "rules"], value: [rule] },
      {
        path: ["repositories", "project", "pull_requests"],
        value: { require: ["acceptance"] },
      },
    ]).yaml;
    const seed = projectAgreement(base);
    const { edits, pending } = safeOwnerEdits(projectAgreement(spec), seed);
    expect(pending).toEqual(["checks", "tools", "intent", "as-written:permissions.rules"]);
    const safe = projectAgreement(applySpecEdits(spec, edits).yaml);
    const of = (id: string) => safe.find((r) => r.id === id)?.value;
    expect(of("tools")).toEqual(seed.find((r) => r.id === "tools")?.value);
    expect(of("checks")).toEqual(seed.find((r) => r.id === "checks")?.value);
    expect(of("as-written:permissions.rules")).toBeUndefined();
  });
});
