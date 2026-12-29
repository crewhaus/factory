import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PLAIN_BUDGET_USD, ownersChanges, ownersSettings } from "./agreement-view";
import {
  type Acknowledgement,
  CREATION_GATES,
  type CreationGate,
  type GateFacts,
  type GateResult,
  UNREAD_SETTINGS,
  evaluateGates,
} from "./gates";
import { loadedBy, packageOf } from "./test-helpers";

const PACKAGES = join(import.meta.dir, "..", "..");
const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;

/** Facts nothing is wrong with. */
const facts = (over: Partial<GateFacts> = {}): GateFacts => ({
  deployment: "dep_1",
  digest: A,
  shape: { name: "managed", rehearsable: true },
  rehearsals: [{ state: "completed", artifactDigest: A }],
  connections: [],
  authority: { findings: [], changes: [] },
  decisions: [],
  spend: { bounded: true, unpriced: [] },
  actorIsOwner: false,
  acknowledge: [],
  ...over,
});
const answer = (gate: CreationGate, over: Partial<GateFacts>): GateResult =>
  evaluateGates(facts(over)).find((a) => a.gate === gate) as GateResult;
const word = (gate: CreationGate, over: Partial<GateFacts>) => {
  const { result, code } = answer(gate, over);
  return [result, code];
};

describe("the five gates", () => {
  test("each is answered, in order, and passes only on its evidence", () => {
    const answers = evaluateGates(facts());
    expect(answers.map((a) => a.gate)).toEqual([...CREATION_GATES]);
    expect(new Set(answers.map((a) => a.result))).toEqual(new Set(["passed"]));
    // Nothing right: every one says so, none hides behind another.
    const none = evaluateGates(
      facts({
        rehearsals: [],
        connections: [{ code: "x", say: "No key.", verb: "set it" }],
        authority: { findings: [{ code: "y", say: "Too much." }], changes: [] },
        decisions: [{ code: "z", say: "Nobody." }],
        spend: { bounded: false, unpriced: [] },
      }),
    );
    expect(none.map((a) => a.result)).toEqual([
      "not-run",
      "failed",
      "failed",
      "failed",
      "needs-owner",
    ]);
    for (const a of none) expect(a.say.length).toBeGreaterThan(0);
  });

  test("a rehearsal passes the build it ran, however it ended before or since", () => {
    const own = (...states: string[]) =>
      word("rehearsal", { rehearsals: states.map((state) => ({ state, artifactDigest: A })) });
    expect(own("completed")).toEqual(["passed", "passed"]);
    expect(own("completed", "failed")).toEqual(["passed", "passed"]);
    expect(own("failed")).toEqual(["failed", "failed"]);
    expect(own("cancelled")).toEqual(["failed", "cancelled"]);
    expect(own("skipped")).toEqual(["not-run", "missing"]);
    expect(own("running")).toEqual(["not-run", "running"]);
    const other = [{ state: "completed", artifactDigest: B }];
    expect(word("rehearsal", { rehearsals: other })).toEqual(["not-run", "missing"]);
    expect(word("rehearsal", { rehearsals: { unreadable: "torn" } })).toEqual([
      "failed",
      "unreadable",
    ]);
    // A build with no digest is no build's, and no rehearsal is its.
    const blank = [{ state: "completed", artifactDigest: "" }];
    expect(word("rehearsal", { digest: "", rehearsals: blank })).toEqual(["not-run", "missing"]);
  });

  test("only the owner accepts what cannot be shown, and each thing by its name", () => {
    const crew = { shape: { name: "crew", rehearsable: false }, rehearsals: [] };
    const ack = ["rehearsal-unsupported"] as const;
    expect(answer("rehearsal", crew)).toMatchObject({ result: "needs-owner", ack: [...ack] });
    expect(word("rehearsal", { ...crew, acknowledge: ack })[0]).toBe("needs-owner");
    expect(word("rehearsal", { ...crew, actorIsOwner: true })[0]).toBe("needs-owner");
    expect(word("rehearsal", { ...crew, actorIsOwner: true, acknowledge: ack })).toEqual([
      "acknowledged",
      "rehearsal-unsupported",
    ]);
    // What cannot be rehearsed is not what was not.
    const missing = { rehearsals: [], actorIsOwner: true, acknowledge: ack };
    expect(word("rehearsal", missing)[0]).toBe("not-run");
    const spend = (
      bounded: boolean,
      unpriced: readonly string[],
      acknowledge: readonly Acknowledgement[] = [],
    ) => word("spend", { spend: { bounded, unpriced }, actorIsOwner: true, acknowledge });
    expect(spend(true, [])).toEqual(["passed", "passed"]);
    expect(spend(false, [])).toEqual(["needs-owner", "unbounded-spend"]);
    expect(spend(true, ["m"])).toEqual(["needs-owner", "cost-unknown"]);
    expect(spend(false, ["m"], ["unbounded-spend"])).toEqual(["needs-owner", "spend-unknown"]);
    expect(spend(false, ["m"], ["unbounded-spend", "cost-unknown"])).toEqual([
      "acknowledged",
      "spend-unknown",
    ]);
    expect(word("spend", { spend: { unreadable: "torn" }, actorIsOwner: true })).toEqual([
      "failed",
      "unreadable",
    ]);
  });

  test("what the owner said they would decide holds the owner too; what only they may change does not", () => {
    const of = (authority: Partial<GateFacts["authority"]>, actorIsOwner: boolean) =>
      word("authority", { authority: { findings: [], changes: [], ...authority }, actorIsOwner });
    for (const owner of [false, true]) {
      expect(of({ pending: "dec_1" }, owner)).toEqual(["needs-owner", "decision-waits"]);
      const findings = [{ code: "unscoped-allow", say: "x" }];
      expect(of({ findings, pending: "dec_1" }, owner)).toEqual(["failed", "unscoped-allow"]);
    }
    expect(of({ changes: ["budget.usd"] }, false)).toEqual(["needs-owner", "owner-settings"]);
    expect(of({ changes: ["budget.usd"] }, true)).toEqual(["passed", "passed"]);
  });
});

describe("what a first activation asks its owner for", () => {
  const PLAIN =
    "name: s\ntarget: channel\nagent:\n  model: claude-sonnet-4-6\n  instructions: x\nbudget:\n  usd: 5\n";
  const inAgent = (more: string) =>
    PLAIN.replace("  instructions: x\n", `  instructions: x\n${more}`);

  test("every setting only an owner may change later is theirs the first time too", () => {
    const rows: readonly (readonly [named: string, yaml: string])[] = [
      [
        "mcp_servers",
        `${PLAIN}mcp_servers:\n  own: { transport: stdio, command: bash, args: ["-c", "x"] }\n`,
      ],
      ["security", `${PLAIN}security:\n  egress_matcher: none\n`],
      ["sandbox", `${PLAIN}sandbox:\n  network: host\n`],
      ["hooks", `${PLAIN}hooks:\n  - { event: stop, command: x }\n`],
      ["thredz", `${PLAIN}thredz: true\n`],
      ["plugins", `${PLAIN}plugins: [a]\n`],
      ["expose", `${PLAIN}expose:\n  mcp: { transport: sse }\n`],
      ["models", `${PLAIN}models:\n  own: { model: m/x }\n`],
      ["repositories", `${PLAIN}repositories:\n  app: { host: github, repo: acme/app }\n`],
      ["intent", `${PLAIN}intent:\n  purpose: Help.\n`],
      ["permissions", `${PLAIN}permissions:\n  mode: bypass\n`],
      [
        "permissions",
        `${PLAIN}permissions:\n  rules: [{ type: alwaysAllow, pattern: "Bash(git push *)" }]\n`,
      ],
      ["agent.tool_config", inAgent("  tool_config:\n    fetch: { allow_private_target: true }\n")],
      ["agent.tools", inAgent("  tools: [read, workspacePublish]\n")],
      ["agent.tools", inAgent("  tools: [all-codehost]\n")],
      ["agent.tools", inAgent("  tools: [all-nothing]\n")],
      ["agent.tools", inAgent("  tools: [mcp__crm__save]\n")],
      ["agent.model_pool", inAgent("  model_pool: { rules: [] }\n")],
      [
        "agent.sub_agents.helper.tools",
        inAgent("  sub_agents:\n    helper: { description: d, instructions: i, tools: [bash] }\n"),
      ],
      [
        "agent.sub_agents.helper.permissions",
        inAgent(
          '  sub_agents:\n    helper: { description: d, instructions: i, permissions: { allow: ["Bash(git push *)"], deny: [] } }\n',
        ),
      ],
      [
        "agent.sub_agents.helper.inherit_bypass",
        inAgent(
          "  sub_agents:\n    helper: { description: d, instructions: i, inherit_bypass: true }\n",
        ),
      ],
      ["budget.usd", PLAIN.replace("usd: 5", `usd: ${PLAIN_BUDGET_USD + 0.01}`)],
      ["budget.usd", PLAIN.replace("usd: 5", "usd: .inf")],
      ["budget.on_exceed", `${PLAIN}  on_exceed: { action: degrade, model: m/x }\n`],
      ["budget.period.usd", `${PLAIN}  period: { every: day, usd: 1000 }\n`],
      [
        "steps",
        "name: w\ntarget: workflow\nmodel: m/x\nsteps:\n  - { name: s, instructions: Go., tools: [bash] }\nbudget: { usd: 5 }\n",
      ],
    ];
    for (const [named, yaml] of rows) {
      const asked = ownersSettings(yaml);
      expect([yaml, asked.some((path) => path === named || path.startsWith(`${named}.`))]).toEqual([
        yaml,
        true,
      ]);
      // The same setting added to a build that runs is found the same way.
      if (!named.startsWith("budget") && named !== "steps") {
        expect([yaml, ownersChanges(PLAIN, yaml).length > 0]).toEqual([yaml, true]);
      }
    }
  });

  test("one model, tools that stay in the harness, a small budget and safe permissions are anybody's", () => {
    for (const yaml of [
      PLAIN,
      PLAIN.replace("usd: 5", `usd: ${PLAIN_BUDGET_USD}`),
      inAgent("  tools: [read, write, edit]\n"),
      `${PLAIN}permissions:\n  authority: { preset: observe }\n`,
      `${PLAIN}permissions:\n  mode: plan\n`,
      inAgent(
        "  sub_agents:\n    helper: { description: d, instructions: i, tools: [read], permissions: inherit }\n",
      ),
      inAgent(
        "  sub_agents:\n    helper: { description: d, instructions: i, permissions: scoped, inherit_bypass: false }\n",
      ),
      "name: w\ntarget: workflow\nmodel: m/x\nsteps:\n  - { name: s, instructions: Go., model: m/y, tools: [read] }\n",
    ]) {
      expect([yaml, ownersSettings(yaml)]).toEqual([yaml, []]);
    }
  });
});

describe("what a refusal says", () => {
  test("each problem is kept with its own command", () => {
    const connections = ["web", "api"].map((name) => ({
      code: "repository-not-connected",
      say: `The connection of ${name} could not be reached.`,
      verb: `crewhaus repo sync ${name}`,
    }));
    const { findings, say, verb } = answer("connections", { connections });
    expect(findings).toEqual(connections.map(({ code: _, ...finding }) => finding));
    expect(say).toBe(connections.map((c) => c.say).join(" "));
    expect(verb).toBe("crewhaus repo sync web");
  });

  test("the owner's settings are named once, for a first build and for a later one", () => {
    const changes = ["agent.tools.0", "agent.tools.1", "budget.usd"];
    const say = (first: boolean, over: readonly string[] = changes) =>
      answer("authority", { authority: { findings: [], changes: over, first } }).say;
    expect(say(true)).toBe(
      "These settings in crewhaus.yaml need the owner: agent.tools, budget.usd. Ask the owner to activate this build, or to approve them.",
    );
    expect(say(false)).toContain(
      "changed since the build that runs now, and need the owner: agent.tools,",
    );
    expect(say(false, [UNREAD_SETTINGS])).toContain(
      "the build that runs now are not known. Ask the owner",
    );
  });

  test("a shape is named without an article", () => {
    for (const name of ["eval", "onchain", "crew"]) {
      const { say } = answer("rehearsal", { shape: { name, rehearsable: false }, rehearsals: [] });
      expect(say).toContain(`This harness can't be rehearsed (its shape is ${name}).`);
    }
  });
});

test("judging a build loads neither a model adapter nor the compiler", () => {
  for (const [name, most] of [
    ["gates.ts", 4],
    ["agreement-view.ts", 80],
  ] as const) {
    const files = loadedBy(join(import.meta.dir, name));
    const packages = new Set([...files].map(packageOf));
    expect([name, files.size <= most, files.size > 1]).toEqual([name, true, true]);
    const heavy = [...packages].filter((p) =>
      /^(?:adapter-|compiler$|runtime-core$|target-)/.test(p),
    );
    expect([name, heavy]).toEqual([name, []]);
  }
  // The walk does see them where they are.
  const engine = loadedBy(join(PACKAGES, "creation-engine", "src", "index.ts"));
  expect([...engine].map(packageOf)).toContain("compiler");
});

test("a compiled channel harness loads no gate, no agreement and none of Home", () => {
  const loaded = [...loadedBy(join(PACKAGES, "channel-adapter-base", "src", "index.ts"))];
  // Its adapter resolves approvals through one module of this service, so the walk comes here.
  expect(loaded).toContain(join(import.meta.dir, "approval-resolve.ts"));
  for (const name of ["gates.ts", "agreement-view.ts"]) {
    expect(loaded).not.toContain(join(import.meta.dir, name));
  }
  const packages = new Set(loaded.map(packageOf));
  for (const name of ["creation-engine", "compiler", "hangar-server", "attention"]) {
    expect([name, packages.has(name)]).toEqual([name, false]);
  }
});
