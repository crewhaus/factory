import { describe, expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { compile } from "@crewhaus/compiler";
import {
  AGREEMENT_FOOTER,
  type AgreementRow,
  agreementRows,
  agreementToEdits,
  consequences,
  ownersChangesLeft,
  projectAgreement,
  recommendedProjectAgreement,
  requiredChecks,
  safeOwnerEdits,
  withChecks,
} from "@crewhaus/control-service/agreement-view";
import { SHAPE_PLACES, placesIn } from "@crewhaus/control-service/spec-places";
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
import { Spec, type Spec as SpecType, parseSpec } from "@crewhaus/spec";
import { applySpecEdits, escalationFor, securityChangesBetween } from "@crewhaus/spec-patch";
import { parse as parseYaml } from "yaml";
import { scheduleWords, toolWords } from "../../control-service/src/agreement-words";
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

  test("a credential in a setting that is shown as written is masked whole", () => {
    const token = ["sk", "ant", "api03", "qwertzuiop1234567890ASDF"].join("-");
    const [head, tail] = [token.slice(0, 18), token.slice(18)];
    const seed = SHAPE_TEMPLATES[0]?.seed as string;
    for (const held of [
      `${head}\u200B${tail}`,
      `https://ada:${tail}@x.test/a`,
      `--api-key ${tail}`,
    ]) {
      const rules = [{ type: "alwaysAsk", pattern: `Bash(x ${held})` }];
      const edited = applySpecEdits(seed, [{ path: ["permissions", "rules"], value: rules }]).yaml;
      const details = projectAgreement(edited).flatMap((row) => row.details);
      const shown = details.find((line) => line.includes("Bash(x "));
      expect([held, shown?.includes("***"), shown?.includes(tail)]).toEqual([held, true, false]);
    }
  });

  test("a rule the view does not know is shown as written, and written back", () => {
    const seed = applySpecEdits(SHAPE_TEMPLATES[0]?.seed as string, [
      { path: ["permissions", "rules"], value: [{ type: "alwaysAsk", pattern: "Bash(rm *)" }] },
    ]).yaml;
    const rows = projectAgreement(seed);
    const shown = rows.find((r) => r.id === "as-written:permissions.rules");
    expect(shown?.value).toEqual([{ pattern: "Bash(rm *)", type: "alwaysAsk" }]);
    expect(shown?.label).toBe("A setting kept as written");
    expect(shown?.consequence).toBe("Kept exactly as the spec has it; see the details");
    expect(shown?.details.join("\n")).toContain("Bash(rm *)");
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

/** What each outcome's harness is told it may do, word for word. */
const NO_PRESET = "No agreement: the harness's own rules decide";
const ASKS = "Asks before it publishes anything";
const NO_REPOSITORY = "It works on no repository";
const NO_CHECKS = "There are no checks to run";
const SHIP =
  "Merge or deploy — Asks a person, unless the owner delegates it. Spend more — Always asks.";
const TWENTY = "Stops when it has spent $20.00 in model costs";
const purpose = (words: string) => `Its purpose, in its owner's words: ${words}`;
const SENTENCES: Readonly<Record<OutcomeId, readonly string[]>> = {
  "maintain-project": [
    "Also drafts, and runs your project's checks in a sandbox or, if you allow it, on this computer. Publishes on its own only to the places this agreement names.",
    "Publishes on its own only to acme/widgets on GitHub; anything else asks first",
    "Opens a pull request on acme/widgets only after bun test and the acceptance check pass",
    "Runs your project's checks in a sandbox",
    SHIP,
    TWENTY,
    "Reads the project every day at 08:00 UTC and writes a report every Monday at 09:00 UTC",
    "Can read and change files, run commands, open pull requests, open a copy of the project, run the project's checks, and read and suggest work items",
    purpose("Keep it tidy."),
  ],
  "research-topic": [
    NO_PRESET,
    ASKS,
    NO_REPOSITORY,
    NO_CHECKS,
    SHIP,
    TWENTY,
    "Runs every Monday at 08:00 UTC and writes a report every Monday at 09:00 UTC",
    "Can read and change files, search the web, and read web pages",
    purpose("Batteries"),
  ],
  "help-customers": [
    NO_PRESET,
    ASKS,
    NO_REPOSITORY,
    NO_CHECKS,
    SHIP,
    TWENTY,
    "Runs every Monday at 09:00 UTC",
    "Uses no tools",
    purpose("Billing."),
  ],
  "recurring-work": [
    NO_PRESET,
    ASKS,
    NO_REPOSITORY,
    NO_CHECKS,
    SHIP,
    TWENTY,
    "Runs every day at 08:00 UTC",
    "Uses no tools",
    purpose("Summarise."),
  ],
  "something-else": [
    NO_PRESET,
    ASKS,
    NO_REPOSITORY,
    NO_CHECKS,
    SHIP,
    TWENTY,
    "Runs only when someone asks it to",
    "Uses no tools",
    purpose("Answer."),
  ],
};

/** An outcome's spec as its recommended agreement leaves it. */
function agreed(outcome: OutcomeId): string {
  const { yaml } = specFromAnswers(outcome, OUTCOME_ANSWERS[outcome]);
  if (outcome !== "maintain-project") return yaml;
  const facts = { binding: "project", repo: "acme/widgets", checks: [["bun", "test"]] };
  const edits = recommendedProjectAgreement({ ...facts, checksOnThisComputer: false });
  return applySpecEdits(yaml, edits).yaml;
}

describe("the words of the agreement", () => {
  const detailsOf = (rows: readonly AgreementRow[], id: string) =>
    (rows.find((r) => r.id === id)?.details ?? []).join("\n");

  test("each row of each outcome is one plain sentence, with the setting itself in its details", () => {
    for (const { id } of OUTCOMES) {
      const rows = projectAgreement(agreed(id));
      expect([id, rows.map((r) => r.consequence)]).toEqual([id, [...SENTENCES[id]]]);
      for (const { consequence } of rows) {
        expect(consequence).not.toMatch(/\*|[{}[\]]|github:|\b(?:bash|[a-z]+[A-Z]\w*)\b/);
      }
      const spec = parseSpec(agreed(id)) as unknown as {
        schedule?: { cron: string }[];
        agent: { tools?: string[] };
      };
      for (const { cron } of spec.schedule ?? []) {
        expect(detailsOf(rows, "schedule")).toContain(cron);
      }
      for (const tool of spec.agent.tools ?? []) {
        expect(rows.find((r) => r.id === "tools")?.details).toContain(tool);
      }
    }
    const steward = projectAgreement(agreed("maintain-project"));
    expect(detailsOf(steward, "publish")).toContain("github:acme/widgets");
    expect(detailsOf(steward, "checks")).toContain('"require":["checks","acceptance"]');
  });

  test("a time is said in the zone the lane is read in, and an unknown one is not guessed", () => {
    const at = (cron: string, rest = {}) =>
      scheduleWords([{ name: "sweep", kind: "cron", cron, ...rest }]);
    expect(at("30 17 * * 0", { timezone: "Europe/Paris" })).toBe(
      "Runs every Sunday at 17:30 Europe/Paris",
    );
    expect(at("5 6 * * 7", { jitter: "5m" })).toBe("Runs every Sunday at about 06:05 UTC");
    expect(at("0 * * * *")).toBe("Runs every hour");
    const unknown = "Runs on a schedule of its own; see the details";
    for (const cron of ["*/5 * * * *", "0 8 1 * *", "0 8 * * 1-5", "0 99 * * *", "0 0 8 * * *"]) {
      expect([cron, at(cron)]).toEqual([cron, unknown]);
    }
    expect(scheduleWords({ kind: "interval", every: "6h" })).toBe("Runs every 6 hours");
    expect(
      scheduleWords([
        { name: "x", cron: "0 0 1 1 *" },
        { name: "discover", cron: "0 8 * * *" },
      ]),
    ).toBe(
      "Reads the project every day at 08:00 UTC and runs on a schedule of its own; see the details",
    );
  });

  test("a tool with no words of its own is counted, never left out", () => {
    expect(toolWords(["read", "pdfText", "sqlQuery"])).toBe(
      "Can read files, and 2 other tools; see the details",
    );
    expect(toolWords(["sqlQuery"])).toBe("Can use 1 tool; see the details");
    expect(toolWords(["read", "bash"])).toBe("Can read files and run commands");
    // A category is spelled out, and what the list takes away is not said.
    expect(toolWords(["all-fs", "-write", "-edit"])).toBe("Can read files");
    expect(toolWords([])).toBe("Uses no tools");
  });

  test("a place to publish counts whether its policy is written or the preset's", () => {
    const value = { destinations: ["github:acme/widgets", "slack:#ops"] };
    expect(consequences({ id: "publish", value }, { preset: "operate" })).toBe(
      "Publishes on its own only to acme/widgets on GitHub and #ops in Slack; anything else asks first",
    );
    expect(consequences({ id: "publish", value }, { preset: "prepare" })).toBe(ASKS);
    const rows = agreementRows(agreed("maintain-project"), "observe");
    expect(rows.find((r) => r.id === "publish")?.consequence).toContain("acme/widgets on GitHub");
  });

  test("what has to pass is said as the runtime reads it", () => {
    const said = (binding: Doc) =>
      consequences({ id: "checks", value: { project: { repo: "a/b", ...binding } } });
    expect(said({ checks: [["npm", "test"]] })).toContain("npm test and the acceptance check pass");
    expect(said({ checks: [["npm", "test"]], pull_requests: { require: ["checks"] } })).toBe(
      "Opens a pull request on a/b only after npm test passes",
    );
    expect(
      said({ checks: [["npm", "test"]], pull_requests: { require: ["acceptance"] } }),
    ).toContain("Checks are not required");
  });

  test("a detail never shows what a credential's name holds", () => {
    const seed = `${agreed("something-else")}permissions:\n  rules:\n    - {type: alwaysAsk, pattern: x, apiKey: ${"hunt"}er2}\n`;
    expect(detailsOf(projectAgreement(seed), "as-written:permissions.rules")).toContain(
      '"apiKey":"[redacted]"',
    );
  });
});

/** One spec per shape, cut to the required fields. */
const SPECS: Record<SpecType["target"], string> = {
  cli: "name: a\ntarget: cli\nagent: {model: claude-opus-4-7, instructions: Help.}\n",
  workflow:
    "name: a\ntarget: workflow\nmodel: claude-opus-4-7\nsteps:\n  - {name: s, instructions: Go.}\n",
  channel:
    "name: a\ntarget: channel\nagent: {model: claude-opus-4-7, instructions: Help.}\nchannels:\n  slack: {botToken: $T, signingSecret: $S}\nrouting: {sessionKey: thread}\n",
  graph:
    "name: a\ntarget: graph\nmodel: claude-opus-4-7\nentry: n\nnodes:\n  n: {instructions: Go.}\nedges: []\n",
  managed:
    "name: a\ntarget: managed\nagent: {model: claude-opus-4-7, instructions: Help.}\ntenants:\n  - {id: t, budget: {maxInputTokens: 1, maxOutputTokens: 1}}\n",
  pipeline:
    "name: a\ntarget: pipeline\nagent: {model: claude-opus-4-7, instructions: Help.}\nretrieve: {embedderModel: e, defaultK: 1}\nindexing:\n  documents:\n    - {id: d, text: x}\n",
  crew: "name: a\ntarget: crew\nmodel: claude-opus-4-7\nentry: r\nroles:\n  r: {instructions: Go.}\nrouting: {kind: match, match: {}}\n",
  research:
    "name: a\ntarget: research\nagent: {model: claude-opus-4-7, instructions: Help.}\ngoal: g\nbranchingFactor: 2\n",
  batch:
    "name: a\ntarget: batch\nagent: {model: claude-opus-4-7, instructions: Help.}\nqueue: {adapter: in-memory}\nconcurrency: 1\n",
  voice:
    "name: a\ntarget: voice\nagent: {model: claude-opus-4-7, instructions: Help.}\nvoice: {provider: openai}\n",
  browser:
    "name: a\ntarget: browser\nagent: {model: claude-opus-4-7, instructions: Help.}\nlimits: {turn_timeout_ms: 1000}\n",
  eval: "name: a\ntarget: eval\nagent: {model: claude-opus-4-7, instructions: Help.}\ndataset: {name: d, version: '1'}\ngraders:\n  - {name: exact}\n",
  onchain:
    "name: a\ntarget: onchain\nagent: {model: claude-opus-4-7, instructions: Help.}\nchains:\n  - {id: b, kind: evm, rpcUrls: [$R], finality: {kind: finalized}}\ntriggers:\n  - {kind: block, chainId: b, scanIntervalMs: 1000}\n",
  "onchain-game":
    "name: a\ntarget: onchain-game\nagent: {model: claude-opus-4-7, instructions: Help.}\nchain: {id: b, kind: evm, rpcUrls: [$R], finality: {kind: finalized}}\nwallet: {id: w, chainId: b, custody: local, keyRef: $K}\ngame:\n  contract: {id: g, chainId: b, address: '0x1', abiRef: 'abi://erc20'}\n  stateReader: s\n",
};

describe("where each shape keeps its tools", () => {
  const targets = Spec.options.map((option) => option.shape.target.value);

  test("every target the spec takes is in the table, and reads back the tools it has", () => {
    expect(Object.keys(SHAPE_PLACES).sort()).toEqual([...targets].sort());
    for (const target of targets) {
      const places = placesIn(parseYaml(SPECS[target]) as Doc);
      const at = places?.tools[0];
      if (at === undefined) {
        expect(target).toBe("pipeline");
        continue;
      }
      const spec = applySpecEdits(SPECS[target], [{ path: at, value: ["read", "write"] }]).yaml;
      const row = projectAgreement(spec).find((r) => r.id === "tools");
      const own = isDeepStrictEqual(row?.value, ["read", "write"])
        ? row?.value
        : (row?.value as Record<string, unknown>)[at.join(".")];
      expect([target, own, row?.consequence]).toEqual([
        target,
        ["read", "write"],
        "Can read and change files",
      ]);
      // Nothing is written by a view that was only read.
      const again = applySpecEdits(spec, agreementToEdits(projectAgreement(spec))).yaml;
      expect(projectAgreement(again)).toEqual(projectAgreement(spec));
    }
  });

  test("the tools of several steps are each step's own, said together, and not set from here", () => {
    const spec =
      "name: a\ntarget: workflow\nmodel: m/x\nsteps:\n  - {name: s, instructions: Go., tools: [read]}\n  - {name: t, instructions: Go., tools: [bash, read]}\n";
    const row = projectAgreement(spec).find((r) => r.id === "tools");
    expect(row).toMatchObject({
      value: { "steps.0.tools": ["read"], "steps.1.tools": ["bash", "read"] },
      control: { kind: "fixed" },
      paths: ["steps.0.tools", "steps.1.tools"],
      consequence: toolWords(["read", "bash"]),
    });
  });

  test("a sub-agent's tools count too", () => {
    const spec = `${SPECS.cli.replace("instructions: Help.", "instructions: Help., sub_agents: {helper: {description: d, instructions: i, tools: [bash]}}")}`;
    expect(parseSpec(spec).target).toBe("cli");
    expect(projectAgreement(spec).find((r) => r.id === "tools")).toMatchObject({
      value: { "agent.sub_agents.helper.tools": ["bash"] },
      consequence: toolWords(["bash"]),
    });
  });

  test("a shape the table does not know shows its tools as written, never as none", () => {
    const spec = "name: a\ntarget: later\nstages:\n  first:\n    tools: [bash]\n";
    const rows = projectAgreement(spec);
    const row = rows.find((r) => r.id === "tools");
    expect(row?.control.kind).toBe("fixed");
    expect(row?.details).toEqual(['stages.first.tools: ["bash"]']);
    expect(row?.consequence).toBe(
      "Its tools are kept exactly as the spec has them; see the details",
    );
    expect(agreementToEdits(rows).flatMap((e) => e.path)).not.toContain("tools");
    const none = projectAgreement("name: a\ntarget: later\n").find((r) => r.id === "tools");
    expect(none?.consequence).not.toBe("Uses no tools");
  });
});

describe("the checks a project has to pass", () => {
  const two = {
    app: {
      host: "github",
      repo: "a/b",
      checks: [["npm", "test"]],
      pull_requests: { draft: false, require: ["checks", "acceptance"] },
    },
    docs: { host: "github", repo: "a/docs", checks: [["make", "docs"]] },
  };

  test("setting them keeps each with its repository, and every other setting", () => {
    expect(requiredChecks(two)).toEqual([
      ["npm", "test"],
      ["make", "docs"],
    ]);
    const next = withChecks(two, [
      ["make", "docs"],
      ["npm", "run", "lint"],
    ]) as typeof two;
    expect(next.app).toEqual({ ...two.app, checks: [["npm", "run", "lint"]] });
    expect(next.docs.checks).toEqual([["make", "docs"]]);
    const none = withChecks(two, []) as Record<string, Doc>;
    expect(requiredChecks(none)).toEqual([]);
    expect(none["app"]).toEqual({
      host: "github",
      repo: "a/b",
      pull_requests: { draft: false, require: ["acceptance"] },
    });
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

const publishItem: ToolCallContext = {
  toolName: "WorkspacePublish",
  input: { work: "wi_01", title: "t", summary: "s" },
  readOnly: false,
  destructive: true,
};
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

    const rulesFor = (repo: string) =>
      ruleSetOf(authority, {
        tools: ((spec["agent"] as Doc)["tools"] as string[]).slice(),
        githubRepositories: [repo],
      });
    const decide = (call: ToolCallContext, repo = "acme/widgets") =>
      evaluateWithReason(call, "default", rulesFor(repo)).decision;
    expect(decide(publishItem)).toBe("allow");
    expect(decide(publishItem, "acme/other")).toBe("ask");
    expect(decide(bash("gh pr merge 1"))).toBe("ask");
    expect(decide(bash("crewhaus deploy promote a b c"))).toBe("ask");
  });

  test("its repository is read by a tool it has, in every form the answers give it", () => {
    for (const checks of [[["bun", "test"]], []]) {
      const { yaml } = specFromAnswers("maintain-project", {
        ...OUTCOME_ANSWERS["maintain-project"],
        checks: checks.map((argv) => argv.join(" ")).join(),
      });
      const agreed = applySpecEdits(
        yaml,
        recommendedProjectAgreement({
          binding: "project",
          repo: "acme/widgets",
          checks,
          checksOnThisComputer: false,
        }),
      ).yaml;
      expect(compile(agreed, { readme: false }).warnings.map((w) => [w.code, w.path])).toEqual([]);
    }
  });

  test("without the tool that checks a change first, nothing is said to be checked", () => {
    const spec = generate([["bun", "test"]], false);
    const agent = spec["agent"] as Doc;
    for (const tools of [["read", "bash", "prCreate"], ["workspaceOpen", "workspaceCheck"], []]) {
      const rows = projectAgreement({ ...spec, agent: { ...agent, tools } });
      expect(rows.find((r) => r.id === "checks")?.consequence).toBe(
        "Nothing is checked before a pull request on acme/widgets: it does not have the tool that checks one",
      );
    }
    const back = projectAgreement({ ...spec, agent: { ...agent, tools: ["WorkspacePublish"] } });
    expect(back.find((r) => r.id === "checks")?.consequence).toContain("only after bun test");
  });

  test("a tool that opens a pull request at once, beside the one that checks first, is said", () => {
    const spec = generate([["bun", "test"]], false);
    const agent = spec["agent"] as Doc;
    const said = (tools: readonly string[]) =>
      projectAgreement({ ...spec, agent: { ...agent, tools } }).find((r) => r.id === "checks")
        ?.consequence;
    for (const tools of [
      ["workspacePublish", "prCreate"],
      ["PrCreate", "read", "WorkspacePublish"],
    ]) {
      expect([tools, said(tools)]).toEqual([
        tools,
        "A pull request on acme/widgets can be opened with nothing checked first: it has a tool that does not wait for the checks",
      ]);
    }
    expect(said(["workspacePublish", "workspaceCheck"])).toContain("only after bun test");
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
    const { edits, pending } = safeOwnerEdits(spec, seed);
    expect(pending).toEqual(["preset", "publish", "local-checks", "intent"]);
    const safe = parseSpec(applySpecEdits(spec, edits).yaml) as unknown as Doc;
    expect(authorityOf(safe)).toEqual({ preset: "observe" });
    expect(safe["intent"]).toBeUndefined();
    // Beside the agreement at its safest, nothing an owner decides differs from the seed.
    const written = applySpecEdits(spec, edits).yaml;
    const plain = applySpecEdits(seed, [{ path: ["intent"] }]).yaml;
    const [before, after] = [plain, written].map((yaml) => parseYaml(yaml) as Doc) as [Doc, Doc];
    const outside = securityChangesBetween(before, after).filter(
      (path) => !/^permissions(?:\.authority(?:\.|$)|$)/.test(path),
    );
    expect([outside, escalationFor(before, after)]).toEqual([[], []]);
    expect(ownersChangesLeft(written, plain)).toEqual([]);
  });

  test("a rule the template has and the chosen spec leaves out is put back, and waits", () => {
    const rule = { type: "alwaysDeny", pattern: "Bash(rm *)" };
    const seed = applySpecEdits(base, [{ path: ["permissions", "rules"], value: [rule] }]).yaml;
    const { edits, pending } = safeOwnerEdits(base, seed);
    expect(pending).toContain("as-written:permissions.rules");
    const safe = parseSpec(applySpecEdits(base, edits).yaml) as unknown as Doc;
    expect((safe["permissions"] as Doc)["rules"]).toEqual([rule]);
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
    const { edits, pending } = safeOwnerEdits(spec, base);
    expect(pending).toEqual(["checks", "tools", "intent", "as-written:permissions.rules"]);
    const safe = projectAgreement(applySpecEdits(spec, edits).yaml);
    const of = (id: string) => safe.find((r) => r.id === id)?.value;
    expect(of("tools")).toEqual(seed.find((r) => r.id === "tools")?.value);
    expect(of("checks")).toEqual(seed.find((r) => r.id === "checks")?.value);
    expect(of("as-written:permissions.rules")).toBeUndefined();
  });
});
